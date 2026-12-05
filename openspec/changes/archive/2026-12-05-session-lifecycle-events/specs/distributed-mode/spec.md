# Spec Delta

## ADDED Requirements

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
