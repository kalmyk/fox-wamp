# Distributed Mode (Masterfree)

## Overview
The "Masterfree" mode provides a distributed, high-availability architecture for message routing. It eliminates single points of failure by synchronizing state across multiple nodes using a multi-stage consensus process.

## Architecture Components
- **Entry Nodes (`entry.ts`):** Handle client connections (WAMP/MQTT) and initiate the message lifecycle by generating temporary "advance-ids".
- **NDB Storage Nodes (`ndb.ts`):** Manage persistent storage in SQLite and participate in the segment termination and ID election process.
- **Sync Cluster (`synchronizer.ts`):** Responsible for transforming temporary advance-ids into monotonic, permanent IDs across the cluster via two-stage stateless voting.
- **KV-Nodes (`dbNodes` config):** Host persistent KV projections (`StorageRegistry`, `SchemaRepository`, generated projection tables) for realm+URI-pattern combinations declared in their own `dbNodes` cluster-config section — separate from the `eventNodes` section that configures NDB storage/shard ownership. Sit strictly downstream of segment commitment and take no part in the ID-election handshake below.

## Message Lifecycle & Flow
The system uses a unique ID generation and synchronization process to ensure consistency and ordering across distributed nodes.

### ID Structure
`DateTime + Segment + Offset + [ Shard * ProcessingStep ]`
- **advanceId {segment, offset}**:
    - `segment`: A numeric value (timestamp in msec).
    - `offset`: Offset inside the segment.

---

## Sequence Diagram

```text
  entry                    StageOne (sync)              StageTwo (db-node)
    │                            │                            │
    │  BEGIN_ADVANCE_SEGMENT ───>│                            │
    │                            │                            │
    │  ADVANCE_SEGMENT_OVER ────>│                            │
    │                            │                            │
    │      GENERATE_DRAFT ──────>│                            │
    │                            │  generate draft-id         │
    │                            │  (one per advanceId)       │
    │                            │                            │
    │                   PICK_CHALLENGER ──────────────────>   │
    │                     (to each peer StageOne)             │
    │                            │<── PICK_CHALLENGER ────────│
    │                            │  (peers send their draft   │
    │                            │   for this advanceId)      │
    │                            │                            │
    │                            │  [collect per advanceId]   │
    │                            │  min(draftIds) at quorum   │
    │                            │  → discard voting state    │
    │                            │                            │
    │                            │── ELECT_SEGMENT ──────────>│
    │                            │  (challenger = min draft)  │
    │                            │                            │
    │                            │<── ELECT_SEGMENT ──────────│
    │                            │  (each StageOne sends its  │
    │                            │   minimum to StageTwo)     │
    │                            │                            │
    │                            │    [collect per advanceId] │
    │                            │    max(challengers) at quorum
    │                            │    → discard voting state  │
    │                            │                            │
    │<──────────────────────────────── ADVANCE_SEGMENT_RESOLVED
    │  (segment = max of mins)   │                            │
    │                            │                            │
    │  [move advance → permanent]│                            │
    │  [send ACK to client]      │                            │
```

**Error path (quorum timeout):**

```text
  entry                                                      StageTwo
    │                                                           │
    │                                              [no quorum after 30s]
    │<──────────────────────────── ADVANCE_SEGMENT_FAILED ──────│
    │  (reason: timeout)                                        │
    │                                                           │
    │  [entry retries with new advance segment]                 │
```

---

## Detailed Flow

### 1. Entry Initialization
When a message arrives, a unique `advance-id` is created. Partitioning is handled via round-robin. The message and subsequent ones are signed with the `advance-id` and a sequence number.

### 2. Segment Announcement
`BEGIN_ADVANCE_SEGMENT` is sent to all sync hosts and NDB storages.

### 3. Data Replication
Message bodies are replicated to storage hosts via `KEEP_ADVANCE_HISTORY`.

### 4. Segment Termination
NDB nodes respond with `TRIM_ADVANCE_SEGMENT` to signal readiness to terminate the segment. Once elected, `ADVANCE_SEGMENT_OVER` is sent.

### 5. ID Election — StageOne (Draft Generation & Minimum Selection)

Each StageOne node (sync node) runs `StageOneTask`:

1. On `GENERATE_DRAFT`: generates a unique draft ID (timestamp + monotonic counter). Each `advanceId` generates at most one draft per node. Advances `recentAdvanceSegment` for this entry owner; any stale voting entry for the previous segment is deleted.
2. Broadcasts the draft as `PICK_CHALLENGER` to all peer StageOne nodes.
3. On `PICK_CHALLENGER` from a peer: checks that `advanceStamp >= recentAdvanceSegment[advanceOwner]`; if not, the segment is already resolved — skip. Otherwise records the peer's draft.
4. Once votes from `syncQuorum` nodes are collected for an `advanceId`:
   - Selects the **minimum** draft ID across all voters.
   - Publishes `ELECT_SEGMENT` with this minimum as `challenger`.
   - **Discards all voting state** for this `advanceId` immediately.

**Memory bound:** At most one in-flight voting entry per active `advanceId`. Completed entries are evicted immediately; stale (quorum-missed) entries are evicted when the entry owner advances to the next segment — guaranteed once the previous segment resolves.

### 6. ID Election — StageTwo (Maximum Selection)

Each StageTwo node (typically co-located on db-node) runs `StageTwoTask`:

1. On `ELECT_SEGMENT` from a StageOne node: records the challenger for this `advanceId`.
2. Monotonic guard: if `challenger < recentValue`, skip (prevents out-of-order ID regression).
3. Once votes from `syncQuorum` StageOne nodes are collected:
   - Selects the **maximum** challenger across all voters.
   - Publishes `ADVANCE_SEGMENT_RESOLVED` with `segment = max(challengers)`.
   - Updates `recentValue` to the resolved ID (monotonic invariant).
   - **Discards all voting state** for this `advanceId` immediately.
4. Lazy eviction: if the voting entry has waited beyond `timeoutMs` without quorum, it is discarded on the next incoming vote and `ADVANCE_SEGMENT_FAILED` is published so the entry node can retry.

### 7. Resolution
`ADVANCE_SEGMENT_RESOLVED` is sent back to entry and NDB nodes. Temporary advance storage is moved to permanent storage, and ACK is sent to the client.

### 8. KV-Node Ingestion (downstream, no voting)
Any KV-node whose `dbNodes.storage` patterns match a committed event's realm and URI observes it by subscribing to the `SEGMENT_COMMITTED` broadcast already delivered to attached entry nodes — after `ADVANCE_SEGMENT_RESOLVED`, using only already-committed, already-ordered event data. A KV-node never originates, forwards, or votes on `GENERATE_DRAFT`/`PICK_CHALLENGER`/`ELECT_SEGMENT`, and holds no StageOne or StageTwo voting state.

---

## Stateless Voting Invariants

| Property | Guarantee |
|----------|-----------|
| **No heap accumulation** | Each stage keeps at most one entry per active `advanceId`; evicted immediately on quorum |
| **Stale entry cleanup (StageOne)** | When entry advances to segment N+1, the voting entry for segment N is deleted — guaranteed once N resolves |
| **Stale entry cleanup (StageTwo)** | Voting entries are lazily evicted on the next incoming vote if `timeoutMs` has elapsed |
| **Late vote guard (StageOne)** | `recentAdvanceSegment[owner] > advanceStamp` → segment already resolved → skip |
| **Monotonic IDs** | `recentValue` in StageTwo ensures `finalId` is non-decreasing across segments |
| **Deduplication** | `voters: Set<nodeId>` — duplicate votes from the same node are ignored |

> Scope: these invariants apply to Entry, Sync (StageOne), and NDB Storage (StageTwo) nodes only. A KV-node participates in none of them; its per-realm projection state is bounded by the realms actually matched by its own `dbNodes.storage` patterns, not by advance-id or segment volume — see the "KV-Node Position in the Message Lifecycle" requirement below.

> Scope (sync session sets, `session-lifecycle-events`): besides its voting entries, a sync node holds one live-session set per entry (`SyncSessionTracker`). "No heap accumulation" still applies to the voting entries. The session sets are excluded from it and are bounded by the sessions currently joined: a set is empty once every session of the entry has a resolved `SESSION_LEAVE`. Session bodies waiting for their segment are dropped when the segment resolves, or when a newer stamp of the same entry resolves.

---

## Timeout Configuration

| Parameter | Stage | Default | Meaning |
|-----------|-------|---------|---------|
| `timeoutMs` | StageTwo | 30 000 ms | Max age of a voting entry before lazy eviction triggers `ADVANCE_SEGMENT_FAILED` |
| `sessionLeaveGraceMs` | Sync (lost-entry detection) | 0 (off) | How long a sync node's link to an entry stays down, without a reconnect and a successful session snapshot, before it declares the entry lost and proposes the entry's `SESSION_LEAVE` segment. Cluster-wide in the config root, overridable per `syncNodes.<id>`. The proposer re-sends after each further period while the entry stays lost. |

`StageTwoTask` accepts an optional `options.timeoutMs` constructor argument to override the default. `StageOneTask` has no timeout — stale entries are cleaned up by the monotonic `recentAdvanceSegment` advance.

---

## Synchronization Protocol & Communication
Uses internal `HyperNet` protocol for low-latency node-to-node communication and voting.

### Node Communication Architecture
- **Local Queue-Based Messaging:** All inter-node communication is abstracted through local queues. This allows the system to simulate complex network topologies on a single machine without requiring actual network overhead or external infrastructure.
- **Message Copying:** Instead of sharing memory or using pointers across node boundaries, messages are explicitly copied when moved from the source queue to the destination node's processing queue. This ensures total isolation between nodes and prevents race conditions.
- **Testability:** This architecture allows developers to wire up an entire distributed cluster locally by simply interconnecting these local queues in memory, enabling exhaustive testing of consensus and synchronization logic in a deterministic environment.

---

## Requirements

### Requirement: KV-Node as a Fourth Node Type
The masterfree architecture SHALL recognize a KV-node as a fourth process/node type, alongside Entry Nodes, the Sync Cluster, and NDB Storage Nodes, responsible for hosting persistent KV projections (`StorageRegistry`, `SchemaRepository`, generated projection tables) as declared by the `dbNodes` cluster config section.

#### Scenario: KV-node identified in architecture
- **WHEN** the masterfree architecture is described
- **THEN** the KV-node SHALL be listed as a distinct component from NDB Storage Nodes, driven by its own `dbNodes` cluster-config section (host/port/`storage` patterns), separate from the `eventNodes` section that configures NDB storage/shard ownership.

### Requirement: KV-Node Position in the Message Lifecycle
A KV-node SHALL sit strictly downstream of segment commitment in the message lifecycle and SHALL take no part in the ID-election (StageOne/StageTwo) handshake described in the Sequence Diagram.

#### Scenario: KV-node ingestion point
- **WHEN** a segment is committed by a storage node and `SEGMENT_COMMITTED` is emitted
- **THEN** any KV-node whose configured storage patterns match the committed events' realm and URI SHALL observe those events by subscribing to the existing `SEGMENT_COMMITTED` broadcast already delivered to attached entry nodes.
- **AND** this observation SHALL occur after `ADVANCE_SEGMENT_RESOLVED`, using only already-committed, already-ordered event data.

#### Scenario: KV-node excluded from stateless voting invariants table
- **WHEN** the stateless voting invariants (no heap accumulation, monotonic IDs, stale entry cleanup) are evaluated for cluster correctness
- **THEN** they SHALL apply only to Entry, Sync (StageOne), and NDB Storage (StageTwo) nodes.
- **AND** a KV-node's per-realm projection state SHALL be bounded by the realms actually matched by that node's own `dbNodes.storage` patterns, not by advance-id or segment volume.

### Requirement: Distributed retained event synchronization
In distributed mode, synchronization for `after` SHALL wait for the local Key-Value projection watermark to reach the requested event ID before retained state is fetched.

#### Scenario: Distributed sync wait
- **WHEN** a subscription is made on an entry node with `retained: true` and `after: "REMOTE_EVENT_999"`
- **AND** distributed retained synchronization is implemented
- **THEN** the node SHALL wait until its local Key-Value projection `storage_desc_${realmName}.current_position` has reached at least `"REMOTE_EVENT_999"`.
- **AND** the node SHALL fetch and send retained rows from that same local Key-Value projection.
- **AND** the subscription SHALL remain active and deliver matching live events during this wait.

#### Scenario: Distributed sync remains gated before projection support
- **WHEN** a subscription is made on an entry node with `retained: true` and `after: "REMOTE_EVENT_999"`
- **AND** the node cannot observe a local Key-Value projection watermark for retained lookup
- **THEN** the node SHALL reject the synchronized retained replay request as unsupported.

### Requirement: Sync session state exception to stateless voting
Sync nodes SHALL hold one live-session set per known entry in addition to their per-advance voting entries. The "no heap accumulation" invariant SHALL continue to apply to voting entries, and session-set size SHALL be bounded by the number of currently joined sessions, not by advance-id or segment volume.

#### Scenario: Invariants scope with session sets
- **WHEN** the stateless voting invariants are evaluated for a sync node
- **THEN** they SHALL apply to its StageOne voting entries as before
- **AND** its session sets SHALL be excluded from "no heap accumulation" and bounded by joined sessions

#### Scenario: Set released with sessions
- **WHEN** every session of an entry has a resolved `SESSION_LEAVE`
- **THEN** the sync node SHALL hold no session entries for that entry

### Requirement: Session events in the message lifecycle
The masterfree message lifecycle SHALL carry `SESSION_JOIN` and `SESSION_LEAVE` as advance events of the session's entry, sent to the shard storage like any event and also to every sync node, and resolved by the regular StageOne and StageTwo voting.

#### Scenario: Join travels the regular pipeline
- **WHEN** an entry emits `SESSION_JOIN`
- **THEN** it SHALL be assigned an advance id in the entry's current segment
- **AND** its body SHALL reach the shard storage and every sync node
- **AND** its final event id SHALL come from the same segment resolution as the segment's other events

### Requirement: Segments proposed on behalf of a lost entry
Sync nodes SHALL be able to propose and vote a segment whose advance owner is a lost entry. Proposals for the same lost entry SHALL be deduplicated by advance owner and stamp, using a stamp all proposers derive the same way, and the resolved segment SHALL be committed to history like an entry-proposed segment.

#### Scenario: Deterministic stamp
- **WHEN** two sync nodes propose a lost-entry segment for entry E
- **THEN** both SHALL use the same advance stamp for it, derived from E's last resolved stamp
- **AND** the existing advance-owner/stamp deduplication SHALL reduce them to one vote

#### Scenario: Lost-entry segment committed
- **WHEN** a lost-entry segment for E resolves
- **THEN** storage SHALL commit its events with event ids from that resolution, and emit `SEGMENT_COMMITTED` for it as for any segment
