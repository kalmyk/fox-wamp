## Context

See `proposal.md` - Why for motivation. This section records the confirmed root cause and the exact failure scenario in detail, since that is the primary deliverable of this planning pass.

### Confirmed call chain (live-tail path)

1. A storage node commits a segment and, per `net-subscription`'s D7 (`openspec/changes/net-subscription/design.md`), publishes `Event.SEGMENT_COMMITTED` with body `BODY_SEGMENT_COMMITTED = { ..., events: CommittedSegmentRecord[] }` (`lib/masterfree/hyper.h.ts`). This happens independently per shard, immediately after that shard's own segment durably commits — there is no cross-shard coordination on commit or broadcast timing.
2. `EventStorageTask.listenEntry` pipes `Event.SEGMENT_COMMITTED` to every connected entry (`lib/masterfree/storage.ts`).
3. On the entry, `NetEngineMill`'s constructor subscribes: `this.sysApi.subscribe(Event.SEGMENT_COMMITTED, (body) => { this.dispatchLiveEvents(body) })` (`lib/masterfree/netengine.ts:134`).
4. `NetEngineMill.dispatchLiveEvents(body)` (`lib/masterfree/netengine.ts:273`) iterates `body.events` in the order they arrive in that call, and for each:
   - Calls `SeenEventWindow.addIfNew(event.eventId)` (`lib/masterfree/net_sub.ts`) — a `Set<string>` plus an insertion-order eviction array, capped at a fixed capacity. This is **exact-match de-duplication only**: it answers "have I seen this exact `eventId` before?", never "have I already delivered something past this position?".
   - If new, immediately resolves `this.router.findRealm(event.realm)` and calls `realm.getEngine().disperseToSubs({ qid: event.eventId, ... })` — no buffering, holding, or reordering.
5. `BaseRealm.disperseToSubs` (`lib/realm.ts:868`) iterates matching subscriptions and, per subscription, calls `subD.sendEvent(event)` immediately if `traceStarted`, or `subD.delayEvent(event)` otherwise.
6. `delayEvent`/`flushDelayStack` (`lib/realm.ts:268-283`) is a plain array push, flushed in push order via a `for` loop — not sorted or re-checked against `eventId` at flush time.

**Conclusion**: at no point between a storage node's independent per-shard commit and a subscriber's delivery callback does anything compare an incoming event's `eventId` against what has already been delivered to that subscription. `dispatchLiveEvents` delivers strictly in *broadcast-arrival order*, which is not the same as *`eventId` order* once more than one shard is in play.

### Why this is reachable, not just theoretical

A single realm's subscribers commonly span multiple shards — `net-subscription`'s own design.md (D1/D2) states "a realm's history can span shards owned by disjoint node groups," which is exactly why the historical-fetch RPC (`fox.storage.history.fetch.<shardTag>`) is called once per shard tag rather than once per realm. The same fan-out applies to live dispatch: shard tags are assigned round-robin per advance (`NetEngineMill.nextShardTag`), so a moderately active realm will have events committing across many shards concurrently, each on its own storage node(s), each broadcasting independently the moment its own commit resolves. There is no bound on how far two shards' commit/broadcast timings can drift apart (GC pause, transient network delay, disk I/O stall, differing queue depth, etc.) — this is not restricted to near-simultaneous ties.

This sharpens a claim in `net-subscription/design.md`'s Non-Goals section: *"Cross-shard merge ordering guarantees beyond best-effort (events from different shards at the same timestamp are unordered relative to each other — this is a deliberate design choice), for both historical replay and live dispatch."* That phrasing frames the gap as a same-timestamp tie-break question. The actual reachable violation is broader: any two shards, with any gap between their commits, can produce out-of-order delivery on the live path — this was accepted as a Non-Goal without the live path's version of the problem being fully worked through (the historical path at least merge-sorts by `eventId` before delivery; the live path does not merge at all). This change does not silently re-litigate that Non-Goal decision — it makes the gap explicit as a spec requirement so a future change can deliberately choose to close it (or deliberately re-affirm the Non-Goal with full knowledge of its scope).

### Exact failure scenario

1. Shard A commits a segment whose events include `eventId "E100"`. Shard A's storage node publishes `Event.SEGMENT_COMMITTED({ events: [{ eventId: "E100", realm: "myapp", ... }] })`. This reaches the entry and `dispatchLiveEvents` processes it: `SeenEventWindow.addIfNew("E100")` → `true`, `disperseToSubs({ qid: "E100", ... })` is called. A live subscriber on `myapp` with `traceStarted === true` receives `"E100"` immediately via `sendEvent`.
2. Shard B, independently, was already mid-commit when shard A's broadcast went out — say shard B's storage node was momentarily slower (GC pause, disk stall, a busier segment). Shard B now commits a segment containing `eventId "E050"` — an `eventId` that sorts *before* `"E100"` (it was logically/temporally the earlier event; shard B's storage node was just slower to durably commit and broadcast it). Shard B's storage node publishes `Event.SEGMENT_COMMITTED({ events: [{ eventId: "E050", realm: "myapp", ... }] })`.
3. This reaches the entry after step 1. `dispatchLiveEvents` processes it exactly the same way: `SeenEventWindow.addIfNew("E050")` → `true` (distinct `eventId`, not a duplicate of `"E100"`), `disperseToSubs({ qid: "E050", ... })` is called. The same subscriber receives `"E050"` next.
4. The subscriber's delivery callback sequence is `["E100", "E050"]` — a smaller `eventId` delivered after a larger one. This is the invariant violation.

Nothing in steps 1-3 is anomalous or a failure condition on the storage side — StageTwo's quorum election and `commit_segment` both behaved correctly for each shard independently (see `openspec/specs/distributed-mode.md`'s Stateless Voting Invariants, "Monotonic IDs" row: `recentValue` in StageTwo only guarantees `finalId` is non-decreasing *within* a stream of segments the synchronizer is aware of — it says nothing about interleaving two independent shards' streams on the entry's receiving end). The bug is purely in the entry's live-dispatch fan-in: it has no merge/ordering step at all.

### Scoping: cross-shard vs. same-shard

- **Cross-shard (confirmed, primary scenario)**: as above. Different shards are fully independent timelines; nothing synchronizes their commit or broadcast order relative to each other.
- **Same shard, replicated storage nodes**: `SeenEventWindow` dedups by exact `eventId` match, so it provides no ordering protection either way — but replicas of the *same* shard each run their own `StageTwoTask`, and all of them vote to quorum over the *same* logical segment sequence for that shard (the shard's segments are the unit of StageTwo consensus). Because of this, replicas of one shard are expected to commit (and therefore broadcast) their segments in the same relative order as each other — the "Monotonic IDs" invariant holds *within* a shard's own segment stream across all its replicas. The clearly-reachable violation in this change is cross-shard, not same-shard.
- **Residual, lower-confidence risk**: even with consistent *logical* commit order across a shard's replicas, nothing formally guarantees message-level ordering is preserved end-to-end through independent `pipe()` sessions and the transport layer for two broadcasts from the *same* originating node. This is called out in Risks below as a residual concern, not a confirmed second root cause — the primary, well-understood failure mode this change targets is cross-shard.

## Goals / Non-Goals

**Goals:**
- State the missing per-subscription ordering invariant as an explicit, testable spec requirement (done in `specs/net-live-dispatch-ordering/spec.md`).
- Record the root cause and failure scenario precisely enough that a future implementation pass does not need to re-derive them.
- Record a concrete fix mechanism (sorted `SEGMENT_COMMITTED` sync markers sent by every storage node for every resolved segment, a stable point W, and a fetch-and-merge of `(lastDelivered, W]`) with enough detail to be actionable, including the wire additions (`untilEventId`, `origin`, `shardTag` on the resolution).
- Make the mechanism a reusable component that every `SEGMENT_COMMITTED` consumer shares (entry live dispatch and KV-nodes), not a fix private to `NetEngineMill`.

**Non-Goals (for this planning pass):**
- Implementing any fix. No production code changes in this change.
- Writing the regression test. Scoped as a pending task only (see `tasks.md`).
- Resolving the two related-but-separate issues noted in "Related/Adjacent Risks" below (`SharedSegmentBuffer.drainUntil`'s silent-skip behavior, and same-shard transport-level reordering) — flagged as follow-up, out of scope here.
- Deciding whether `net-live-dispatch-ordering` stays a standalone capability or is folded into `net-live-dispatch` once `net-subscription` archives — noted as a follow-up in `proposal.md`.

## Decisions

A concrete design has now emerged from this planning pass and is recorded below. It is still not implemented (see Non-Goals) — this section supersedes the earlier abstract two-candidate framing with the specific mechanism the discussion converged on, plus the exact code-level gaps that mechanism needs to close.

**Revision (marker-then-fetch):** the first version of this design merged the *pushed bodies* of `SEGMENT_COMMITTED` per shard (a k-way merge inside `NetEngineMill`). Discussion refined this: `SEGMENT_COMMITTED` is treated as a **sync marker** whose `segment` id is sorted per source, and the subscriber does not order pushed bodies — it waits until markers have arrived from every source, then **fetches** the data up to that point in sorted order. The sections below are written for that model; the per-shard-sorted precondition still applies, and revision 2 below replaces the idle-source ack with ordered markers from every storage node.

### Precondition confirmed: each shard's own commit stream is already sorted

Before weighing candidates, one fact narrows the problem considerably and is worth stating precisely, since it turns this from "reorder arbitrary events" into "merge streams that are each already in order":

- `NetEngineMill.recentAdvanceStamp` (`lib/masterfree/netengine.ts:96`) is a single strictly-increasing counter per entry process. `getSegment()` assigns each new segment `Math.max(this.recentAdvanceStamp + 1, Date.now())` and advances the counter; `nextShardTag()` then round-robins which shard tag that segment belongs to. So the subsequence of segment numbers assigned to any *one* shard is a strictly-increasing subsequence of that global counter — a given shard never receives a smaller segment number than one it was already assigned.
- Within one committed segment, `dbSaveSegment` (`lib/masterfree/storage.ts:222`) assigns `eventId = segment + keyId(++offset)` in increasing-offset order as it iterates the segment's buffered events, and `commit_segment`'s returned `events` array preserves that order — the same order `SEGMENT_COMMITTED`'s `body.events` is broadcast in.
- Put together: **for a single shard, the sequence of `SEGMENT_COMMITTED` broadcasts (and the events within each) is already monotonically increasing in `eventId`.** This is not a new assumption — it's the same guarantee `openspec/specs/distributed-mode.md`'s "Monotonic IDs" invariant already relies on ("`finalId` is non-decreasing within a stream of segments the synchronizer is aware of"), just confirmed here at the code level for this specific stream.

This means the live-dispatch gap is not a general out-of-order-delivery problem needing a generic sort — it is specifically **a merge of `TOTAL_SHARDS_COUNT` already-individually-sorted streams**, one stream per shard, exactly analogous to the merge step of an external/k-way merge sort. That framing subsumes and sharpens Candidate A below: the "buffering" it describes is really the classic k-way-merge structure (a per-shard queue of pending, already-ordered events, with the globally smallest available head safe to release once you're not missing a still-pending smaller one from some other shard) — not an open-ended general reordering buffer.

### The mechanism: sorted sync markers drive a fetch-and-merge

`Event.SEGMENT_COMMITTED` is treated as a **sync marker**: its `segment` id is sorted per source (the per-shard precondition above), and the eventIds of every event inside a segment start with that `segment` string, so a marker for segment S means "everything committed by this source up to and including S is durably in `event_history_<realm>` and fetchable" (`commit_segment` saves before it broadcasts). The subscriber (an entry's live dispatch, a KV-node, any future consumer) does not order the pushed bodies. It keeps one loop:

```
latest[origin]   = highest marker segment seen from each expected origin
W                = stable point: highest id every shard's coverage has reached
                   (per shard: max over that shard's owning origins; overall: min over shards)
lastDelivered    = cursor: everything <= it has been delivered

on marker:  update latest[origin]; recompute W
if W > lastDelivered:
    fetch (lastDelivered, W] from every shard via the per-shard history RPC
    merge the results by eventId (each shard's result is already sorted)
    deliver in order; lastDelivered = W
```

Consequences worth naming:
- **One mechanism serves catch-up and live tail.** Catch-up is a fetch from `after` to W; live tail is W moving forward. There is a single cursor (`lastDelivered`), so a consumer with a separate catch-up path (the KV-node's `WireHistoryFetchSource`) has no second high-water mark to seed at the moment it goes live.
- **One shared component, not a fix private to `NetEngineMill`.** `NetEngineMill.dispatchLiveEvents` (feeding `disperseToSubs` for WAMP clients) and an external subscriber such as a KV-node's `WireSegmentCommittedSource` are independent subscribers to the *same raw* sys-realm broadcast. A reordering buffer buried inside `NetEngineMill` would never reach the second consumer. The marker-then-fetch loop must therefore live in a reusable module (`net_sub.ts`-level, alongside `SharedSegmentBuffer`) that each consumer instantiates.
- **Pushed bodies become an optimization.** A marker's inline `events` may be used to skip the fetch when the received segments are contiguous up to W; correctness never depends on them.
- **Cost is latency.** Delivery of anything above W waits for the slowest source's marker. Every storage node marks every resolved segment (next section), so an idle shard does not hold W back; a slow or unreachable node does, up to the fallback window.

This resolves what the first version left open: the "nothing smaller is coming" signal is simply "every source's marker has reached W", instead of a separate watermark or hold-back window (a timeout remains only as the dead-source fallback described under Release scope).

### Every storage node marks every segment, in resolution order (revision 2, 2026-12-06)

The first versions of this design needed an idle-shard ping, because a storage node broadcast `SEGMENT_COMMITTED` only for segments it held data for. A shard with no traffic then sent no markers, and W could not move past it. That design is superseded by the rule below (user decision, 2026-12-06); the ping timer, its threshold and the "intentional empty commit" special case are dropped.

**Rule.** Every storage node broadcasts `SEGMENT_COMMITTED` for *every* segment its StageTwo resolves, whether or not it stores that segment's shard, and it broadcasts them in the order it resolved them:

- A segment this node holds a page for is saved, then broadcast with its `events`.
- A segment this node holds no page for (another node's shard) saves nothing and is broadcast with `events: []`. It is not sent at once: it waits until every segment this node resolved before it has been saved and broadcast. If the node is still saving `E050` when `E051` (no page here) resolves, `E051`'s marker is held and goes out right after `E050`'s.
- Resolutions are chained per node in resolution order (a promise chain that each `ADVANCE_SEGMENT_RESOLVED` appends to), not by commit completion. `withWriteLock` alone does not give this: it orders the writes, but a segment with no page takes no lock and would overtake one that does.

**Why this is enough.** Every storage node runs its own StageTwo, and every StageTwo receives every `ELECT_SEGMENT` in the cluster, for every shard. StageTwo never resolves a segment id below the last one it elected (the `challenger < recentValue` skip in `StageTwoTask.event_elect_segment`), and the node commits only what its own StageTwo resolves. So each storage node's marker stream is complete and increasing: a marker for segment S from origin O means "O has saved every page it will ever save with a segment id up to S". Any traffic anywhere in the cluster advances every node's marker, so an idle shard no longer holds W back, and when nothing at all is happening there is nothing to deliver.

**Order check on the storage node.** The increasing order is a property the code above should guarantee, not something the node enforces by dropping data. Each storage node remembers the segment id of the last marker it broadcast. Before broadcasting the next one it checks that the new segment id is strictly greater. If it is not, it logs an error naming its own id, both segment ids and the segment's `advanceOwner:advanceStamp`, and still broadcasts: the page is already saved, and consumers ignore a marker that does not move their `latest[origin]` forward. Events of such a segment can then miss live delivery (they are below what consumers already delivered), and the error log is how that is noticed. The last id is kept in memory only; after a restart the first marker is not checked.

**Missing pages become visible.** `BODY_ADVANCE_SEGMENT_RESOLVED` gains an additive `shardTag` (StageTwo already has it from `ELECT_SEGMENT`). With it, `commit_segment` tells the two no-page cases apart: a segment of a shard this node does not store is the normal, silent case; a segment of a shard it does store but holds no page for is a real loss and stays an error log (today both log `advanceStamp not found`).

**Cost.** One marker per storage node per resolved segment, to every connected entry. A no-page marker carries no events, so it is small. Consumers must accept `events: []`: `dispatchLiveEvents` and `ProjectionListener` already loop over `events`, and `WireSegmentCommittedSource` is checked in the tasks.

### Wire contract additions

Two small, additive changes to existing wire types make the marker-then-fetch loop possible:

1. **`untilEventId` on the history fetch.** `HistoryFetchRequest` (`lib/masterfree/hyper.h.ts`) is `{ realm, afterEventId }` today — no upper bound, so a consumer cannot ask for exactly `(lastDelivered, W]` and would receive (and have to discard or hold) everything committed after W. Add an optional `untilEventId: string | null` (absent/`null` keeps today's unbounded behavior, so `SharedSegmentBuffer` and every existing caller are unaffected). `EventStorageTask.handleHistoryFetch` (`lib/masterfree/storage.ts`) applies it as an inclusive upper bound on the events it streams; the cut belongs on the storage side so the excess is never sent.
   **Bound semantics (found while implementing task 3.1).** The bound compares full `eventId`s (`msg_id <= untilEventId`, via the existing `toId` range). An `eventId` is `segment + keyId(offset)`, so it sorts *after* its own bare segment id: `"seg1a1" > "seg1"`. Passing a marker's `segment` as `untilEventId` therefore excludes that segment's own events. A consumer that computes W from marker segment ids must convert it into an eventId-level bound that covers the whole segment (for example the marker's last `eventId`, or `segment` followed by the largest possible suffix) — the fetch itself will not do this for it. Task 5.2 must pick one and test it against a segment's final event.
2. **`origin` on `SEGMENT_COMMITTED`.** `BODY_SEGMENT_COMMITTED` (`= BODY_ADVANCE_SEGMENT_RESOLVED & { events }`) carries `advanceOwner` (the *entry* that originated the segment), but nothing identifying which node *emitted the marker*. Add `origin: string` — the id of the emitting node (a storage node id today; a KV-node id if KV-nodes relay markers) — set by the emitter, so a consumer can track `latest[origin]` and knows *which host it is still waiting for*. A shard tag was considered and rejected: markers also pass through KV-nodes, which have no shard, so a shard-keyed marker would not be uniform across emitters. `origin` is the uniform key.

Consequence of choosing `origin` over a shard tag: the marker no longer says which shard it covers, so the consumer maps origins to shard coverage from config. **Decided (2.1):** the expected origins are the `eventNodes` of the cluster config, and each covers the shards listed for it (`eventNodes.<id>.shards`). Since every origin marks every segment, `latest[O]` covers all of O's shards at once. A shard's coverage is the highest `latest[O]` among its owners, so a replicated shard advances on whichever owner reports first, and W is the lowest coverage across all shards. An origin never heard from counts as unreachable and is handled by the dead-source fallback below. KV nodes neither emit nor relay markers: they are consumers only, so `origin` is always a storage node id.

### Release scope: per realm (decided, 2.1)

Once W is computed, `lastDelivered` is kept **per realm**, not per subscription. Per subscription matches the spec's unit of guarantee but costs bookkeeping per live subscription; per realm holds back every subscriber of a realm for the slowest source, which W does anyway, and `disperseToSubs` already fans out per realm. The ordering requirement is still met per subscription, since each subscription receives a subsequence of the realm's ordered output.

**Rejected**: dropping instead of holding a late/out-of-order event. Simplest, but a silent data-loss risk the subscriber never sees — only defensible given WAMP pub/sub's existing no-exactly-once contract (`net-subscription/design.md`'s own accepted trade-off), and even then trades one correctness bug for a different one.

**Dead-source fallback (decided, 2.1)**: when every owner of a shard has been silent (no marker) for longer than a configurable window, default 10 s, W stops waiting for that shard and a warning names the shard and its owners. Events of that shard committed meanwhile are then fetched by the next fetch that covers their range, if any; ones below `lastDelivered` miss live delivery, the same trade-off as an unreachable node today. The shard counts again from its next marker. This is the same idea `net-subscription/design.md`'s Risks section proposed for historical merge but never implemented.

## Related / Adjacent Risks

Found during this review; explicitly out of scope for this change's tasks, recorded here so they are not lost.

- **[Risk] `SharedSegmentBuffer.drainUntil` can silently skip, not just delay, an out-of-order historical event.** `appendEvents` inserts an out-of-order arrival at its correct sorted position and logs `console.error('out-of-order history event delivery', ...)`, but `drainUntil`'s cursor-based delivery loop (`idx = this.events.findIndex(event => event.eventId > cursor)`) only ever looks *forward* of the cursor it has already advanced past. If a lagging shard's smaller-`eventId` event is inserted into the array *after* `drainUntil`'s cursor has already advanced beyond that position, the next iteration's `findIndex` will never find it — the event is not merely delivered late, it is never delivered to that catch-up call at all. This is a real, separate bug from the live-dispatch issue this change targets, narrower in scope (catch-up only, and only when a shard's contribution arrives unusually late relative to others). Flagged as a follow-up open question, not added to this change's tasks.
- **[Risk] Same-shard replica transport-level reordering.** As discussed in Context, logical commit order should be consistent across replicas of one shard, but nothing formally guarantees message-level delivery order survives independent `pipe()` sessions end-to-end. Lower confidence than the cross-shard scenario; worth a look if a future implementation's regression test suite ever wants to cover it, but not the primary target here.
- **[Risk] Historical replay and live dispatch have no cross-source dedup with each other** — already known and explicitly accepted in `net-subscription/design.md`'s Risks section (a live event committed during an in-flight catch-up fetch can be delivered via both paths). Restated here only because it is adjacent territory; not something this change touches.

## Migration Plan

The wire additions are backward compatible: `untilEventId` is optional, and `origin` and `shardTag` are additive fields older consumers ignore.

1. Deploy storage nodes that send ordered markers for every resolved segment (with the order check). Existing consumers keep working: they receive more broadcasts, the extra ones with `events: []`.
2. Deploy consumers (entries, then KV nodes) that use the shared component. A consumer must not switch on while some storage node still sends only data markers, or W would wait for that node until the fallback window. So upgrade every storage node first.

Rollback runs in reverse. Behavior changes worth calling out: more `SEGMENT_COMMITTED` traffic (one per storage node per segment), and live delivery waits for the slowest storage node instead of being immediate.

## Open Questions

Resolved on 2026-12-06 (task 2.1): origin-to-shard mapping and expected origins (from `eventNodes`), KV nodes (consumers only), the idle-shard ping (dropped: every storage node marks every segment, in order), the empty-commit distinction (`shardTag` on the resolution), release scope (per realm), and the dead-source fallback (configurable, default 10 s).

Still open, none blocking:
- Should the fetch be skipped when the inline `events` of contiguous markers already cover `(lastDelivered, W]`? Optimization only; correctness must not depend on it.
- Should `net-live-dispatch-ordering` be merged into `net-live-dispatch` once `net-subscription` archives? Revisit then, per `proposal.md`.
- Should the `SharedSegmentBuffer.drainUntil` silent-skip issue (Related/Adjacent Risks) become its own change, or be folded into this one's implementation, since both want the same merge machinery?
- StageTwo's `challenger < recentValue` skip drops a segment elected below the node's last value: that is what keeps the marker stream increasing, but it means that storage node never saves that segment. Whether that is a data-loss risk worth its own change is outside this one.
