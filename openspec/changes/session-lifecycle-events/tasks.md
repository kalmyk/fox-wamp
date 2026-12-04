# Tasks

Detection stays off (`sessionLeaveGraceMs: 0`) until group 6, so groups 1–5 can merge one by one without changing behavior for existing clusters.

## 1. Wire contract

- [ ] 1.1 Add the session-event definitions to `lib/masterfree/hyper.h.ts`: the reserved URIs (`$fox.session.join` / `$fox.session.leave`), the `opt.session` and `opt.synthetic` markers, the `SESSION_JOIN` / `SESSION_LEAVE` body type `{entryId, realm, sid}`, and the `SESSION_SNAPSHOT` RPC topic with its result type. Add a shared `isSessionEvent(opt)` helper. Verify `npm run compile` succeeds.
- [ ] 1.2 Add `sessionLeaveGraceMs` to the sync node config in `lib/masterfree/config.ts` (0 or absent means detection is off). Verify with a config test that reads the default and an explicit value.

## 2. Entry emits session events

- [ ] 2.1 In `NetEngineMill` / `NetEngine` (`lib/masterfree/netengine.ts`), emit `SESSION_JOIN` through `saveHistory` when a session joins a non-intra realm, and `SESSION_LEAVE` when it leaves. Publish the same body on the entry's sys realm for sync to pipe (design D1/D2). Verify with a test in `test/61.net_entry.ts`: JOIN/LEAVE reach `KEEP_ADVANCE_HISTORY` with advance ids before and after the session's publishes, and intra-realm sessions emit nothing.
- [ ] 2.2 Skip records carrying `opt.session` in `dispatchLiveEvents`, in history replay to subscribers, and in `ProjectionListener.applyEvent`. Verify with a test that a `#` subscriber receives neither live nor replayed session events, and that a projection on `#` stays unchanged.
- [ ] 2.3 Serve the `SESSION_SNAPSHOT` RPC on the entry's sys realm. It returns `{realm, sid}` for sessions whose JOIN segment has resolved (`advance_segment_resolved` seen). Verify with a test that a session whose JOIN is still unresolved is absent from the snapshot and appears after resolution.

## 3. Sync tracks sessions

- [ ] 3.1 In ndb's `listenStageOne` (`lib/masterfree/storage.ts`), also export `ADVANCE_SEGMENT_RESOLVED` to sync links (design D2). Verify with a test that a sync-side subscriber receives resolutions for every owner.
- [ ] 3.2 In `StageOneTask` (`lib/masterfree/synchronizer.ts`), pipe `SESSION_JOIN` / `SESSION_LEAVE` from each entry in `listenEntry`, hold them pending by `(owner, advanceStamp)`, apply them to `sessions[owner]` on resolution, and drop pending items of older stamps when a newer stamp of the owner resolves. Verify with unit tests in `test/62.synchronizer.ts`: added on resolution, removed on leave, never added for a segment that never resolves, and pending items are cleared.
- [ ] 3.3 In `bin/masterfree/sync.ts` `mkGate`'s `onopen`, call `SESSION_SNAPSHOT` after `listenEntry` and replace `sessions[entryId]`, keeping pending items of stamps newer than the snapshot (design D3). Verify with a test where a sync node restarts with an empty set and rebuilds {S1, S2} from the snapshot, and a JOIN racing the snapshot still lands.
- [ ] 3.4 Update the "Stateless Voting Invariants" scope note in `openspec/specs/distributed-mode.md` docs, and extend `test/64.synchronizer_stateless.ts` to assert that session sets are bounded by joined sessions and empty once all sessions have left. Verify the test passes.

## 4. Storage accepts synthetic segments

- [ ] 4.1 In `lib/masterfree/storage.ts`, subscribe on sync links to the owned `KEEP_ADVANCE_HISTORY.<shard>` topics for records with `opt.synthetic`. Buffer them keyed by `(realm, sid)` with duplicates ignored and no `count == offset` check, and at commit order them by `(realm, sid)` and assign offsets (design D6). Verify with `test/63.storage.ts` cases: bodies from two proposers with overlapping sets commit as their union in sorted order, and a body arriving after commit is dropped.
- [ ] 4.2 Make sure a resolved synthetic segment emits `SEGMENT_COMMITTED` with `origin` like any segment, and that its events get ids from that resolution. Verify with a test that consumes the broadcast.

## 5. Sync detects a lost entry

- [ ] 5.1 Track link state per entry in `bin/masterfree/sync.ts`. On socket close, start the `sessionLeaveGraceMs` timer. Cancel it on reconnect plus a successful snapshot. Verify with a fake-clock test: a reconnect inside the grace period produces no proposal, and staying disconnected past it triggers one.
- [ ] 5.2 On timer expiry, build the sorted LEAVE batch from `sessions[E]`, publish it as synthetic `KEEP_ADVANCE_HISTORY.<stableHash(E) % TOTAL_SHARDS_COUNT>` records, and raise `GENERATE_DRAFT` for `(E, recentAdvanceStamp[E] + 1, shardTag)` (design D4). Verify with a test that two sync nodes compute the same stamp and shard, and their drafts deduplicate into one vote.
- [ ] 5.3 Refuse synthetic drafts for E in `event_generate_draft` / `event_pick_challenger` while this node's link to E is open and its timer isn't running (design D5). Verify with a test where only one of three sync nodes loses E: no `SESSION_LEAVE` is committed, and the segment fails through StageTwo's timeout.
- [ ] 5.4 After a synthetic segment commits, compare its sids with this proposer's batch and propose a follow-up synthetic segment at `stamp + 1` for any missing sids (design D6). Verify with a test where the proposers' sets differ and one proposer's bodies arrive late: the final history holds a LEAVE for every sid.

## 6. Entry obeys committed leaves

- [ ] 6.1 In `event_init_entry_accepted`, if `lastSeenAdvanceId` is greater than the entry's own last resolved stamp, disconnect all current client sessions before opening the client ports (design D7). Verify with a test that simulates a synthetic segment for E and checks that all of E's sessions are closed on re-init, and that E's next stamp is greater than the synthetic one (design D8).
- [ ] 6.2 In `dispatchLiveEvents`, disconnect any local session that has a committed `SESSION_LEAVE` for this entry, and ignore LEAVEs for unknown sids. Verify with a test that a still-connected session is disconnected once its committed LEAVE is observed.
- [ ] 6.3 Document `sessionLeaveGraceMs` and the session-event behavior in the masterfree section of `README.md` (or the existing masterfree docs) and in `openspec/specs/distributed-mode.md`'s Timeout Configuration table. Verify that the documented config example parses in a config test.

## 7. Integration

- [ ] 7.1 Add an end-to-end masterfree test with one entry, three sync nodes and one ndb. Two clients join, one leaves normally, then the entry is killed. Assert that history holds JOIN for both, LEAVE for the normal leave, and a voted LEAVE for the other client after the grace period. Then restart the entry with the same `NODE_ID` and assert it closes nothing stale and accepts new sessions.
- [ ] 7.2 Add a partition test: cut the entry off from all sync nodes, but not from its clients, past the grace period, then heal the partition. Assert the entry disconnects its sessions on re-init and that clients can reconnect and JOIN again. Then run `npm test` and confirm the full suite passes.

## Workflow follow-up

- `kv-when-replicated-waiters` groups 4–7 depend on this change. Start them after this change is archived.
- When archiving, the `distributed-mode` delta must be merged by hand into the flat `openspec/specs/distributed-mode.md`, as with `add-kv-node-topology`.
