# Design

## Context

See `proposal.md` (Why) and `specs/session-lifecycle/spec.md` for the required behavior. The current masterfree topology determines where each message can travel:

```
 ENTRY (server)  <-- sync connects (mkGate -> StageOneTask.listenEntry, INIT_ENTRY_ACCEPTED)
                 <-- ndb connects  (EventStorageTask.listenEntry: pipes BEGIN/KEEP_ADVANCE_HISTORY.<shard>/
                                    ADVANCE_SEGMENT_OVER in; ADVANCE_SEGMENT_RESOLVED/TRIM out)
 SYNC (server)   <-- peer sync connects (PICK_CHALLENGER)
                 <-- ndb connects  (listenStageOne: GENERATE_DRAFT ndb->sync, ELECT_SEGMENT sync->ndb)
 KV node         --> connects to entries (SEGMENT_COMMITTED)

 regular segment: entry --OVER--> ndb --GENERATE_DRAFT--> sync --PICK_CHALLENGER--> peers
                  sync --ELECT_SEGMENT--> ndb StageTwo --ADVANCE_SEGMENT_RESOLVED--> entry
```

Three facts follow from this:
- Sync never sees `ADVANCE_SEGMENT_RESOLVED`. It infers that the previous segment resolved only when the owner's next draft arrives.
- Sync never sees event bodies.
- Once an entry is dead, its sys realm is gone. Every path that runs through it (bodies to storage, `ADVANCE_SEGMENT_OVER`) is unavailable, and the only surviving path from sync to storage is the ndb→sync connection.

## Goals / Non-Goals

**Goals:**
- Session JOIN and LEAVE travel the existing segment pipeline unchanged where possible.
- A lost entry's sessions are closed by sync, using only links that don't go through that entry.
- An entry that was declared lost is fenced without having to replay history first.

**Non-Goals:**
- Session events for node-to-node sessions on the intra (sys) realm.
- Session migration or resumption across entries.
- Applying session events in KV. That belongs to `kv-when-replicated-waiters`.
- Cross-shard ordering of LEAVE against other events. That comes from `live-dispatch-eventid-ordering`.

## Decisions

### D1. Session events are regular advance events on a reserved URI
`SESSION_JOIN` and `SESSION_LEAVE` are `ActorPush`-like records in the entry's current segment, on reserved URIs (`$fox.session.join` / `$fox.session.leave`) with `opt.session: 'join' | 'leave'`, `sid` and `realm`. They are emitted when a session joins or leaves a non-intra realm, and never for `INTRA_REALM_NAME` sessions. Because they go through `saveHistory`, they get an advance id, reach the owning shard's storage, and get their final id from the same resolution as their segment. A session's JOIN comes before all its publishes, and its LEAVE after them, because one entry's advance offsets and segment stamps only increase. `disperseToSubs` callers and `ProjectionListener` skip records that carry `opt.session`.
- *Alternative:* a separate event type outside segments. Rejected: it would need its own id voting, and the spec requires a voted id in the same history.

### D2. Bodies and resolutions reach sync over existing links
- **JOIN/LEAVE bodies:** `StageOneTask.listenEntry` also pipes `SESSION_JOIN` / `SESSION_LEAVE` from the entry. The entry publishes the body there next to the `KEEP_ADVANCE_HISTORY` copy. The sync node holds it as *pending* under `(owner, advanceStamp)`.
- **Resolutions:** ndb's `listenStageOne` gains one more export, `ADVANCE_SEGMENT_RESOLVED`. On resolution, sync applies the pending JOINs and LEAVEs of that `(owner, stamp)` to `sessions[owner]` and discards them. Pending entries for an owner are also discarded when a newer stamp of that owner resolves, which cleans up segments that never resolved.
- The set is `sessions[entryId]: Map<realm, Set<sid>>`, held in memory only.
- *Alternative:* sync infers resolution from the next draft, as StageOne does today. Rejected: the last segment before an entry dies never has a "next draft", so its JOINs would be lost.

### D3. The entry snapshot replaces sync state on every connect
In `mkGate`'s `onopen`, after `listenEntry`, sync calls a `SESSION_SNAPSHOT` RPC on the entry. The entry returns `{realm, sid}` for every session whose JOIN segment has resolved, meaning the entry has received `ADVANCE_SEGMENT_RESOLVED` for it. Sync replaces `sessions[entryId]` with the result. Pending items for stamps the snapshot already covers are dropped. Pending items for newer stamps are kept, so a JOIN racing the snapshot still lands on resolution.
- *Alternative:* rebuild from history or from peers. Rejected (user decision): the entry is the source of truth while it is alive.

### D4. Losing an entry: grace period, then a synthetic segment
- **Grace period:** when sync's client socket to entry E closes, sync starts a timer (`sessionLeaveGraceMs`, default 10 000 ms, set in sync config). A reconnect followed by a successful snapshot cancels it.
- **Proposal:** when the timer fires, sync builds the batch `LEAVE(E, realm, sid)` for every session in `sessions[E]`, sorted by `(realm, sid)`, and proposes a segment with:
  - `advanceOwner = E`;
  - `advanceStamp = recentAdvanceStamp[E] + 1`;
  - `shardTag = stableHash(E) % TOTAL_SHARDS_COUNT`.
- **Bodies to storage:** the batch is published on sync's own realm as `KEEP_ADVANCE_HISTORY.<shardTag>` records, marked `opt.synthetic: true` and the proposer's node id. ndb nodes owning the shard receive them through `listenStageOne`, which gains a subscription to their owned shard topics on sync links.
- **Draft:** sync then raises `GENERATE_DRAFT` for `(E, stamp, shardTag)` itself (it doesn't wait for storage's `ADVANCE_SEGMENT_OVER`, which only E could send). StageOne and StageTwo then run unchanged.
- *Alternative:* route synthetic bodies through another live entry. Rejected: it adds a dependency on any entry being up, and sync→storage already exists.

### D5. Refusing to vote while the entry is still visible
In `event_generate_draft` and `event_pick_challenger`, a sync node ignores any draft whose owner is E with `opt.synthetic` while its own link to E is open and the grace timer isn't running. Without a quorum of nodes that have lost E, the synthetic segment never resolves. StageTwo's existing `timeoutMs` eviction then fires `ADVANCE_SEGMENT_FAILED`, which sync proposers treat as "E is still alive somewhere". They keep their timers and retry only if their link is still down after another grace period.

Implementation notes (group 5):
- No StageOne quorum means no ELECT, so a refused segment never reaches StageTwo's timeout. The proposer re-sends the same draft and bodies after each further grace period while the entry stays lost.
- StageOne counts only drafting nodes as voters. So a node that has also declared E lost *joins* a peer's synthetic draft by drafting the same stamp when it is newer than its own. A node that receives a peer's synthetic draft for a stamp it proposed itself re-sends its own draft to that peer once. Without these, proposers whose timers fire at different times converge only at the next retry, and follow-ups never reach quorum.

### D6. Storage takes the union of synthetic bodies, with convergence by re-proposal
For a synthetic buffer, storage keys bodies by `(realm, sid)` and ignores duplicates. It does not apply the `count == offset` check. At commit, it orders events by `(realm, sid)` and assigns offsets. Bodies from proposers that arrive after commit are dropped. Every proposer compares its batch with the committed segment for `(E, stamp)`, which storage sends to sync as `SYNTHETIC_SEGMENT_COMMITTED` (only for synthetic commits, so sync still never receives regular bodies). Every sync node removes the committed sids from its set. A proposer missing sids proposes a follow-up synthetic segment at `stamp + 1` holding only those sids. A LEAVE for an already-left sid is a no-op everywhere, so duplicate or extra segments are harmless and the process converges.
- *Alternative:* agree on the batch contents inside the vote. Rejected: StageOne votes ids, not contents, and making it content-aware changes the core protocol.

### D7. Fencing on re-init: a stamp jump means "declared lost"

> Implementation (group 6): the signal is `BODY_INIT_ENTRY_ACCEPTED.syntheticResolvedStamp`, the highest synthetic stamp the sync node saw committed for E, not `lastSeenAdvanceId`. A proposer raises `recentAdvanceStamp[E]` for a synthetic draft that may never resolve (for example, when only it lost E), so a stamp jump alone would fence a healthy entry. E fences once per new value, on any INIT, on one sync node's report. Internal API sessions emit no session events and are never disconnected.

`BODY_INIT_ENTRY_ACCEPTED.lastSeenAdvanceId` is the sync node's `recentAdvanceStamp[E]`. If E receives a value greater than its own last resolved stamp, a segment was voted on its behalf. That can only be the synthetic LEAVE segment. E then disconnects **all** its current client sessions before accepting new work:
- every pre-partition session is in the union batch, or will be through D6's follow-up;
- any session that joined during the partition could not commit its JOIN without quorum, so in history terms it doesn't exist.

> Implementation (group 7, found by the end-to-end tests):
> - Sync pipes E's `SESSION_JOIN`/`SESSION_LEAVE` before it publishes `INIT_ENTRY_ACCEPTED`. E fences on that INIT and emits LEAVEs for the sessions it drops; the snapshot that follows still lists them until those LEAVEs resolve, so a sync node that missed their bodies kept the sessions forever.
> - StageTwo remembers the last 256 resolved `(owner, stamp)` keys and ignores later votes for them. A synthetic draft can reach a StageOne node more than once (join rule plus one-time reply), so the node reaches quorum and votes again; without the guard StageTwo started a second round and committed the segment twice (a UNIQUE failure on `msg_id`).

Clients reconnect and JOIN again. Independently, E disconnects any local session for which it sees a committed `SESSION_LEAVE` in `SEGMENT_COMMITTED` (the general rule in the spec). This covers a LEAVE committed while E was connected, such as a race at the end of the grace period.
- *Alternative:* E replays history for its own LEAVEs before serving. Rejected: the stamp signal is enough, and it needs no history fetch.
- Conditional publishes need no separate hold-back. Before re-init, E has no quorum, so nothing it accepts can commit.

### D8. Monotonic stamps after a synthetic segment
E's next real segment uses `max(recentAdvanceStamp + 1, Date.now())`, where `recentAdvanceStamp` comes from `INIT_ENTRY_ACCEPTED`. This is already the existing rule, so E's stamps stay greater than the synthetic one, and StageOne's late-vote guard keeps working unchanged.

### Review fixes (after archiving, 2026-12-05)
- **D5:** a link counts as seeing E only once a session snapshot over it has succeeded. Before, an open link whose snapshot failed or hung started refusing synthetic votes as soon as the grace timer expired. Sync retries a failed snapshot while the link stays open. An entry without `SESSION_SNAPSHOT` (an older version) counts as confirmed.
- **D2/D3:** an entry's segments can resolve out of order, because each storage node resolves on its own. So a resolution no longer drops the pending bodies of older stamps. Those bodies are dropped once 32 newer stamps of the owner have resolved, or once a snapshot covers them. A LEAVE that resolves before the older segment holding its JOIN cancels that pending JOIN.
- **D2:** sync also takes `ADVANCE_SEGMENT_RESOLVED` over its link to E, which receives the resolutions for its own segments. Before, a resolution sent while a storage node's link to that sync node was down was lost. Its bodies then stayed pending forever, and the sync node's set drifted. The restart test 7.5 shows this. On the entry link, the bodies of a segment always arrive before its resolution.
- **D7:** on fencing, an open segment whose stamp is not above the synthetic stamp is discarded. Under load E's next stamp is often `last + 1`, the very stamp sync gives the synthetic segment, and follow-ups go higher. StageOne would never draft such a segment, so it could neither resolve nor fail. Its publishes are rejected. Its LEAVEs are recorded again in a new segment.
- **Storage attach:** when a storage node announces itself (`STORAGE_NODE_CONNECTED`), E re-sends the `BEGIN_ADVANCE_SEGMENT` and the bodies of its open segment. Storage ignores a body offset it already holds, and drops entry bodies addressed to a synthetic segment's key.
- **StageOne:** a peer's draft that is not above the value this node last elected is ignored. A restarted sync node drafts from a fresh id generator. Before, its first draft could be the minimum in a peer's vote, and `setRecentValue` threw in the event handler, so that segment was never elected.

Second review, same day:
- **D7:** fencing discards every segment of E whose stamp is not above the synthetic stamp, including trimmed ones still waiting for their vote, not just the open segment. Their publishes are rejected; for a trimmed segment the reason says the outcome is unknown, since it may have committed while its resolution could not reach E. Before, such a segment kept its publishes waiting forever and held the snapshot's `resolvedStamp` back.
- **D3:** the snapshot also lists the session events of E's unresolved segments (`pending`). A JOIN sent while a sync node's link to E was down, whose segment resolves after the next snapshot, used to be missed by that node. Sync merges each listed segment with the bodies it holds for that stamp: a body E sent after building the snapshot can still arrive before the reply. A listed segment that already resolved on sync is applied on top of the snapshot, in stamp order. E leaves out a JOIN whose LEAVE already resolved.
- **D3:** a snapshot request fails after `snapshotTimeoutMs` (10 s). A snapshot request still in flight when its link closes, or when the node stops, no longer schedules a retry.
- **StageOne:** a voting entry keeps each voter's latest draft, and only drafts above the last elected value can be elected. On each retry of an uncommitted synthetic proposal, the proposer sends a fresh draft id. A restarted proposer's first draft is below what its peers elected, so before this its proposal could never reach quorum.
- **Storage attach:** E re-sends its open segment only to a storage node that stores the segment's shard (`STORAGE_NODE_CONNECTED` now carries `shards`; when that is absent, as from an older storage node, E re-sends as before).
- **Failed segment retry (older than this change):** `event_advance_segment_failed` re-sends the segment's bodies under the new stamp, as storage buffers by stamp. Before, the retried segment committed nothing.

## Risks / Trade-offs

- **[A partition shorter than the grace period on one sync, longer on another]** Votes split, the segment fails, and it is retried later. → It converges once a quorum agrees. D5 prevents a minority from closing sessions.
- **[Replicated shards can commit different unions — accepted gap]** When the synthetic segment's shard is held by more than one storage node, each copy commits the union of the bodies it received before resolution. If one proposer's bodies reach copy A in time but copy B too late, A and B commit different lists, and the same event id names a different `(realm, sid)` on each copy (for example A: `…a2` = S2, B: `…a2` = S3). Consumers de-duplicate by event id, so one may apply S2's LEAVE and never see S3's. D6's follow-up segment eventually commits every missing sid, but it does not repair the event ids that already differ. → Accepted for now (user decision, 2026-12-03); it only affects replicated shards and proposers whose bodies race the resolution. Candidate fixes for later: a single proposer per lost entry plus a record count that storage waits for before resolving, or detecting differing copies by the CRC already stored in the segment registry (overlaps `segment-completeness-validation`).
- **[Grace period too short]** A GC pause or slow network closes every session on a healthy entry. → The default is 10 s and configurable. D7 makes the outcome consistent (clients reconnect), never divergent.
- **[Sync memory]** `sessions[E]` grows with connected clients. → Bounded by live sessions (the spec's invariant exception). Pending items are cleared on resolution.
- **[A synthetic segment lands on a shard E never used]** → Harmless. Storage treats it like any segment, and consumers order globally by event id.
- **[Ordering against E's in-flight events]** E's last real segment might resolve after the synthetic one if storage was slow. → A synthetic stamp is always greater than any stamp sync has drafted for E, so StageOne's late-vote guard rejects an older real segment once the synthetic one is drafted. Its events are lost, which is the same as an unacknowledged publish on a crash today.
- **[E reconnects to sync before any storage node]** Fencing on INIT emits LEAVEs, which open a segment. If no storage node is attached to E yet, its `BEGIN_ADVANCE_SEGMENT` reaches nobody, so the segment is never trimmed and never resolves. This is the existing behavior of an entry that opens a segment without storage, not specific to this change. → Fixed after archiving: E re-sends its open segment when a storage node attaches (see "Review fixes"). Test 7.3 heals sync first.
- **[More wire traffic]** Every JOIN/LEAVE body is also sent to every sync node, and every resolution goes to sync. → Session events are rare compared to publishes. Resolutions are small.
- **[Mixed versions]** Old sync nodes don't refuse votes, and old storage nodes don't accept synthetic buffers. → Upgrade sync and ndb before enabling detection. Entries can emit JOIN/LEAVE earlier, and old consumers ignore the reserved URIs.

## Migration Plan

1. Deploy ndb with the synthetic-buffer support and the `ADVANCE_SEGMENT_RESOLVED` export to sync.
2. Deploy sync with session sets, snapshots and vote refusal, with detection disabled (`sessionLeaveGraceMs: 0` means off).
3. Deploy entries that emit JOIN/LEAVE and serve `SESSION_SNAPSHOT`.
4. Enable detection by setting `sessionLeaveGraceMs`.
5. Rollback runs in reverse. With detection off, the system behaves as it does today, plus inert JOIN/LEAVE history rows.

## Open Questions

- The exact reserved URI prefix for session events (`$fox.session.*` is a placeholder). This is naming only.
- The default `sessionLeaveGraceMs`. 10 s is a starting point to tune once tests exist.
