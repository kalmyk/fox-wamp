import { BaseRealm } from '../realm'
import { HyperClient } from '../hyper/client'
import { keyDate, ProduceId, keyComplexId } from './makeid'
import { ComplexId } from './makeid'
import {
  Event,
  BODY_PICK_CHALLENGER,
  BODY_GENERATE_DRAFT,
  BODY_ELECT_SEGMENT,
  BODY_ADVANCE_SEGMENT_RESOLVED,
  BODY_ADVANCE_SEGMENT_FAILED,
  BODY_INIT_ENTRY_ACCEPTED,
  BODY_SESSION_EVENT,
  BODY_KEEP_ADVANCE_HISTORY,
  BODY_SEGMENT_COMMITTED,
  SessionSnapshotResult,
  SESSION_LEAVE_URI,
  TOTAL_SHARDS_COUNT,
} from './hyper.h'
import { crc32 } from 'zlib'
import { LostEntryDetector, DetectorTimers } from './lost_entry'
import { SESSION_JOIN, SESSION_LEAVE } from '../messages'
import { SyncSessionTracker } from './session_tracker'
import { errorCodes } from '../realm_error'

const STAGE_TWO_TIMEOUT_MS = 30000
// How many resolved (advanceOwner, advanceStamp) keys StageTwo remembers, to ignore votes that
// arrive after their segment resolved.
const STAGE_TWO_RESOLVED_LIMIT = 256

type AdvanceOwnerStateNode = {
  recentAdvanceStamp: number
}

// Per-advanceId voting state — deleted immediately on quorum.
// Stale entries (quorum never reached) are pruned when the same entry owner
// advances to the next segment, which is guaranteed to happen once the
// previous segment resolves.
export type StageOneOptions = {
  // 0 or absent: lost-entry detection off (session-lifecycle-events, migration step 2).
  sessionLeaveGraceMs?: number
  timers?: DetectorTimers
  // How long a session snapshot request to an entry may take before it counts as failed.
  snapshotTimeoutMs?: number
  // The cluster's application realms, sent to every entry in INIT_ENTRY_ACCEPTED.
  realms?: string[]
}

const SNAPSHOT_TIMEOUT_MS = 10000

// A segment this node proposed or joined on behalf of a lost entry.
type SyntheticProposal = {
  draft: BODY_PICK_CHALLENGER
  committed: boolean
  // Peers this node re-sent its draft to (see event_pick_challenger), at most once each.
  repliedTo: Set<string>
}

// Shard of the synthetic segments of an entry: every sync node computes the same one (D4).
export function syntheticShardTag(entryId: string): number {
  return crc32(entryId) % TOTAL_SHARDS_COUNT
}

// The latest draft of each voter: a voter's newer draft replaces its older one.
type StageOneVotingEntry = {
  drafts: Map<string, string>
}

type StageTwoVotingEntry = {
  maxChallenger: string
  voters: Set<string>
  createdAt: number
}

export class StageOneTask {
  private realm: BaseRealm
  private syncQuorum: number
  private myId: string
  private advanceOwnerState: Map<string, AdvanceOwnerStateNode> = new Map()
  private makeId: ProduceId
  private recentValue: string = ''
  private votingEntries: Map<string, StageOneVotingEntry> = new Map()
  private api: HyperClient
  private syncNodeIds: string[]
  private sessionTracker: SyncSessionTracker = new SyncSessionTracker()
  private lostEntryDetector: LostEntryDetector
  private syntheticProposals: Map<string, SyntheticProposal> = new Map()
  private syntheticResolved: Map<string, number> = new Map()
  private snapshotTimeoutMs: number
  private realms: string[] | undefined

  constructor(sysRealm: BaseRealm, myId: string, syncQuorum: number, syncNodeIds: string[], options: StageOneOptions = {}) {
    this.realm = sysRealm
    this.syncQuorum = syncQuorum
    this.myId = myId
    this.syncNodeIds = syncNodeIds.filter((nodeId) => nodeId !== myId)
    this.makeId = new ProduceId((date: any) => keyDate(date))
    this.snapshotTimeoutMs = options.snapshotTimeoutMs ?? SNAPSHOT_TIMEOUT_MS
    this.realms = options.realms
    this.lostEntryDetector = new LostEntryDetector(
      options.sessionLeaveGraceMs ?? 0,
      (entryId) => this.onEntryLost(entryId),
      options.timers
    )

    // build api before new session handler to not to be caught
    this.api = sysRealm.buildApi()

    sysRealm.on(SESSION_JOIN, (session: any) => {})
    sysRealm.on(SESSION_LEAVE, (session: any) => {})

    this.api.subscribe(Event.GENERATE_DRAFT, this.event_generate_draft.bind(this))
    this.api.subscribe(Event.PICK_CHALLENGER + '.' + myId, this.event_pick_challenger.bind(this))

    // Session bodies are piped in from each entry (listenEntry), resolutions from ndb
    // (EventStorageTask.listenStageOne).
    this.api.subscribe(Event.SESSION_JOIN, (body: BODY_SESSION_EVENT) => {
      this.sessionTracker.onSessionEvent('join', body)
    })
    this.api.subscribe(Event.SESSION_LEAVE, (body: BODY_SESSION_EVENT) => {
      this.sessionTracker.onSessionEvent('leave', body)
    })
    this.api.subscribe(Event.ADVANCE_SEGMENT_RESOLVED, (body: BODY_ADVANCE_SEGMENT_RESOLVED) => {
      this.sessionTracker.onSegmentResolved(body.advanceOwner, body.advanceStamp)
    })
    this.api.subscribe(Event.SYNTHETIC_SEGMENT_COMMITTED, (body: BODY_SEGMENT_COMMITTED) => {
      this.onSyntheticCommitted(body)
    })
  }

  getSessionTracker(): SyncSessionTracker {
    return this.sessionTracker
  }

  getLostEntryDetector(): LostEntryDetector {
    return this.lostEntryDetector
  }

  getSyntheticProposal(entryId: string): SyntheticProposal | undefined {
    return this.syntheticProposals.get(entryId)
  }

  // The socket to the entry closed (bin/masterfree/sync.ts).
  entryLinkClosed(entryId: string) {
    this.lostEntryDetector.linkClosed(entryId)
  }

  // Grace period over: propose the LEAVEs of the entry's sessions, or retry the open proposal.
  private onEntryLost(entryId: string) {
    const proposal = this.syntheticProposals.get(entryId)
    if (proposal && !proposal.committed) {
      // Same stamp, so peers that lost the entry since can still join it (D5). The draft id is
      // fresh: the first one may be stale (this node restarted and drafted before any peer draft
      // moved its id generator on), and peers do not count a draft that is not above the value
      // they last elected. Voters keep their latest draft, so a peer that counted the old one
      // just replaces it.
      proposal.draft = { ...proposal.draft, draftId: this.makeId.generateIdRec() }
      console.warn(`StageOneTask: synthetic leave segment ${entryId}:${proposal.draft.advanceStamp} not committed yet, re-sending`)
      this.publishSyntheticLeaves(entryId, proposal.draft.advanceStamp, proposal.draft.shardTag)
      this.broadcastDraft(proposal.draft)
      this.event_pick_challenger(proposal.draft)
    } else if (this.sessionTracker.getSessionCount(entryId) > 0) {
      console.warn(`StageOneTask: entry ${entryId} lost, proposing LEAVE for ${this.sessionTracker.getSessionCount(entryId)} sessions`)
      this.proposeSynthetic(entryId)
    }
    if (this.syntheticProposals.get(entryId)?.committed === false) {
      this.lostEntryDetector.rearm(entryId)
    }
  }

  // Publishes this node's LEAVE batch for the entry as synthetic history bodies (storage takes
  // the union of every proposer's batch), then drafts the segment itself, since only the lost
  // entry could have sent ADVANCE_SEGMENT_OVER (D4).
  proposeSynthetic(entryId: string, advanceStamp?: number): BODY_PICK_CHALLENGER | undefined {
    const stamp = advanceStamp ?? this.getRecentAdvanceSegment(entryId) + 1
    const shardTag = syntheticShardTag(entryId)
    this.publishSyntheticLeaves(entryId, stamp, shardTag)
    const draft = this.event_generate_draft({ advanceOwner: entryId, advanceStamp: stamp, shardTag, synthetic: true })
    if (draft) {
      this.syntheticProposals.set(entryId, { draft, committed: false, repliedTo: new Set() })
    }
    return draft
  }

  private publishSyntheticLeaves(entryId: string, advanceStamp: number, shardTag: number) {
    const sessions = this.sessionTracker.getSessions(entryId)
    sessions.forEach((session, i) => {
      const body: BODY_KEEP_ADVANCE_HISTORY = {
        advanceOwner: entryId,
        advanceId: { segment: advanceStamp, offset: i + 1 },
        shard: shardTag,
        realm: session.realm,
        data: { entryId, realm: session.realm, sid: session.sid } as any,
        uri: SESSION_LEAVE_URI,
        opt: { session: 'leave', synthetic: true, proposer: this.myId },
        sid: session.sid,
      }
      this.api.publish(Event.keepAdvanceHistoryTopic(shardTag), body, { exclude_me: false })
    })
  }

  private broadcastDraft(draft: BODY_PICK_CHALLENGER) {
    for (const syncNodeId of this.syncNodeIds) {
      this.api.publish(Event.PICK_CHALLENGER + '.' + syncNodeId, draft, {exclude_me: false, headers: {owner: this.myId}})
    }
  }

  // D6: drop the committed sessions; a proposer that still holds sessions of the lost entry
  // proposes a follow-up segment for them. Each storage copy sends its own commit, so only the
  // first one for the open proposal triggers the follow-up.
  private onSyntheticCommitted(body: BODY_SEGMENT_COMMITTED) {
    const entryId = body.advanceOwner
    if (body.advanceStamp > (this.syntheticResolved.get(entryId) ?? 0)) {
      this.syntheticResolved.set(entryId, body.advanceStamp)
    }
    for (const event of body.events) {
      if (event.opt && event.opt.session === 'leave') {
        this.sessionTracker.removeSession(entryId, event.realm, event.sid)
      }
    }
    const proposal = this.syntheticProposals.get(entryId)
    if (!proposal || proposal.committed || proposal.draft.advanceStamp !== body.advanceStamp) {
      return
    }
    proposal.committed = true
    if (this.lostEntryDetector.isLost(entryId) && this.sessionTracker.getSessionCount(entryId) > 0) {
      console.warn(`StageOneTask: ${this.sessionTracker.getSessionCount(entryId)} sessions of ${entryId} missing from ${body.segment}, proposing a follow-up`)
      this.proposeSynthetic(entryId)
      this.lostEntryDetector.rearm(entryId)
    }
  }

  getAdvanceOwnerState(owner: string): AdvanceOwnerStateNode {
    if (!this.advanceOwnerState.has(owner)) {
      this.advanceOwnerState.set(owner, {recentAdvanceStamp: 0})
    }
    return this.advanceOwnerState.get(owner)!
  }

  getRecentAdvanceSegment(owner: string): number {
    if (!this.advanceOwnerState.has(owner)) {
      return 0
    }
    return this.advanceOwnerState.get(owner)!.recentAdvanceStamp
  }

  async listenEntry(entry: HyperClient, entryId: string) {
    const acceptBody: BODY_INIT_ENTRY_ACCEPTED = {
      syncNodeId: this.myId,
      advanceOwner: entryId,
      lastSeenAdvanceId: this.getRecentAdvanceSegment(entryId)
    }
    const syntheticResolvedStamp = this.syntheticResolved.get(entryId)
    if (syntheticResolvedStamp !== undefined) {
      acceptBody.syntheticResolvedStamp = syntheticResolvedStamp
    }
    if (this.realms !== undefined) {
      acceptBody.realms = this.realms
    }
    // Pipe the session bodies before INIT: an entry that fences itself on INIT (D7) emits
    // LEAVEs for the sessions it drops, and the snapshot that follows still lists them until
    // those LEAVEs resolve, so their bodies must reach this node.
    // A client on this node's own realm (single-router tests) already delivers the entry's
    // session bodies to this.api; piping the realm into itself would loop.
    // Resolutions come from every storage node, and from the entry too, which receives them for
    // its own segments: one that a storage node sent while its link to this node was down still
    // arrives, and on the entry link always after the session bodies of its segment. The tracker
    // applies a resolution once.
    if ((entry as any).realm !== this.realm) {
      await entry.pipe(this.api, Event.SESSION_JOIN, { exclude_me: false })
      await entry.pipe(this.api, Event.SESSION_LEAVE, { exclude_me: false })
      await entry.pipe(this.api, Event.ADVANCE_SEGMENT_RESOLVED, { exclude_me: false })
    }
    await entry.publish(Event.INIT_ENTRY_ACCEPTED + '.' + entryId, acceptBody, { exclude_me: false })
    this.lostEntryDetector.linkOpened(entryId)
  }

  // Replaces this node's session set for the entry with the entry's own snapshot (design D3).
  // Call on every connect, after listenEntry, so bodies racing the snapshot are already piped.
  // Returns whether the link is confirmed; the caller retries while the link stays open.
  async refreshSessions(entry: HyperClient, entryId: string): Promise<boolean> {
    this.sessionTracker.beginSnapshot(entryId)
    try {
      // A link that stays open but no longer answers would hold the request, and its retry,
      // forever.
      let timer: ReturnType<typeof setTimeout> | undefined
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(Error(`no answer in ${this.snapshotTimeoutMs} ms`)), this.snapshotTimeoutMs)
      })
      let snapshot: SessionSnapshotResult
      try {
        snapshot = await Promise.race([entry.callrpc(Event.SESSION_SNAPSHOT, {}), timeout])
      } finally {
        clearTimeout(timer)
      }
      if (snapshot.entryId !== entryId) {
        throw Error(`snapshot of ${snapshot.entryId} received on the link to ${entryId}`)
      }
      this.sessionTracker.applySnapshot(snapshot)
      this.lostEntryDetector.linkConfirmed(entryId)
      this.syntheticProposals.delete(entryId)
      return true
    } catch (err: any) {
      this.sessionTracker.abortSnapshot(entryId)
      if (err && err.code === errorCodes.ERROR_NO_SUCH_PROCEDURE) {
        // An entry of an older version: it answers, so it is seen, but has no sessions to report.
        console.warn(`StageOneTask: entry ${entryId} does not serve ${Event.SESSION_SNAPSHOT}, keeping the session set`)
        this.lostEntryDetector.linkConfirmed(entryId)
        return true
      } else {
        console.error(`StageOneTask: session snapshot of ${entryId} failed:`, err)
      }
      return false
    }
  }

  async listenPeerStageOne(client: HyperClient) {
    await client.pipe(this.api, Event.PICK_CHALLENGER + '.' + this.myId, {exclude_me: false})
  }

  // generate new segment id for each advanceId
  // if advanceId is duplicated new segment is not generated
  event_generate_draft(body: BODY_GENERATE_DRAFT): BODY_PICK_CHALLENGER | undefined {
    if (body.synthetic && this.lostEntryDetector.refusesSynthetic(body.advanceOwner)) {
      return
    }
    const ownerState = this.getAdvanceOwnerState(body.advanceOwner)
    const prevSegment = ownerState.recentAdvanceStamp
    if (prevSegment >= body.advanceStamp) {
      return
    }
    // The previous segment is now resolved (entry only advances after receiving ADVANCE_SEGMENT_RESOLVED).
    // Clean up any leftover voting state for it.
    if (prevSegment > 0) {
      this.votingEntries.delete(body.advanceOwner + ':' + prevSegment)
    }
    ownerState.recentAdvanceStamp = body.advanceStamp

    const draftId: ComplexId = this.makeId.generateIdRec()
    const draftOwner: string = this.myId
    const draftSegment: BODY_PICK_CHALLENGER = {
      advanceOwner: body.advanceOwner,
      advanceStamp: body.advanceStamp,
      shardTag: body.shardTag,
      draftOwner,
      draftId
    }
    if (body.synthetic) {
      draftSegment.synthetic = true
    }
    console.log('Event.GENERATE_DRAFT: draftSegment:', draftSegment)
    this.broadcastDraft(draftSegment)
    // TODO: make as event
    this.event_pick_challenger(draftSegment)
    return draftSegment
  }

  // Collect draft IDs from all sync nodes, select minimum when quorum reached.
  // Late votes for segments below recentAdvanceStamp are discarded — the entry
  // has already moved on, proving that segment is fully resolved.
  event_pick_challenger(body: BODY_PICK_CHALLENGER) {
    if (body.synthetic) {
      // D5: a node that still sees the entry gives no vote, so the segment needs a quorum of
      // nodes that have lost it.
      if (this.lostEntryDetector.refusesSynthetic(body.advanceOwner)) {
        return
      }
      // A node that has also declared the entry lost joins the peer's draft at the peer's
      // stamp: StageOne counts only drafting nodes as voters, so this is how proposers whose
      // timers fire at different times, and follow-ups, reach quorum.
      if (body.draftOwner !== this.myId && this.lostEntryDetector.isLost(body.advanceOwner) &&
          this.getRecentAdvanceSegment(body.advanceOwner) < body.advanceStamp) {
        this.proposeSynthetic(body.advanceOwner, body.advanceStamp)
      }
      // A peer that refused this node's draft while it still saw the entry has lost it since
      // and drafted the same stamp: send it this node's vote now rather than at the next retry.
      const own = this.syntheticProposals.get(body.advanceOwner)
      if (body.draftOwner !== this.myId && own && !own.committed &&
          own.draft.advanceStamp === body.advanceStamp && !own.repliedTo.has(body.draftOwner)) {
        own.repliedTo.add(body.draftOwner)
        this.api.publish(Event.PICK_CHALLENGER + '.' + body.draftOwner, own.draft, {exclude_me: false, headers: {owner: this.myId}})
      }
    }
    this.makeId.reconcilePos(body.draftId.dt, body.draftId.id)

    const draftOwner = body.draftOwner
    const advanceOwner = body.advanceOwner
    const advanceStamp = body.advanceStamp
    const advanceId = advanceOwner + ':' + advanceStamp
    const draftId = keyComplexId(body.draftId)

    // Skip segments already surpassed: entry advances segment only after resolution,
    // so recentAdvanceStamp > advanceStamp proves this segment is done.
    const ownerState = this.advanceOwnerState.get(advanceOwner)
    if (ownerState && ownerState.recentAdvanceStamp > advanceStamp) {
      return
    }

    // A draft not above the last elected value comes from a node whose id generator lags, such
    // as one that just restarted (reconcilePos above has moved it on). Electing it would put a
    // segment id below one already elected, so it is not counted; the other drafts still are.
    if (this.recentValue !== '' && draftId <= this.recentValue) {
      console.warn(`StageOneTask: draft ${draftId} of ${draftOwner} for ${advanceId} is not above the last elected ${this.recentValue}, ignored`)
      return
    }

    let entry = this.votingEntries.get(advanceId)
    if (!entry) {
      entry = { drafts: new Map() }
      this.votingEntries.set(advanceId, entry)
    }
    entry.drafts.set(draftOwner, draftId)

    // The last elected value may have moved past drafts counted earlier.
    const eligible = Array.from(entry.drafts.values()).filter(id => this.recentValue === '' || id > this.recentValue)
    if (eligible.length >= this.syncQuorum) {
      const minDraftId = eligible.reduce((a, b) => a < b ? a : b)
      this.votingEntries.delete(advanceId)
      this.setRecentValue(minDraftId)

      const challengerBody: BODY_ELECT_SEGMENT = {
        advanceOwner,
        advanceStamp,
        shardTag: body.shardTag,
        voter: this.myId,
        challenger: minDraftId
      }
      this.api.publish(Event.ELECT_SEGMENT, challengerBody, {exclude_me: false})
    }
  }

  reconcilePos(segment: string, offset: number): boolean {
    return this.makeId.reconcilePos(segment, offset)
  }

  startActualizePrefixTimer(): ReturnType<typeof setInterval> {
    this.makeId.actualizePrefix()
    return setInterval(() => {
      this.makeId.actualizePrefix()
    }, 7000)
  }

  getRecentValue() {
    return this.recentValue
  }

  setRecentValue(newRecentValue: string) {
    if (this.recentValue > newRecentValue) {
      throw Error('failed to set recentValue: "' + this.recentValue + '">"' + newRecentValue + '"')
    }
    this.recentValue = newRecentValue
  }
}

export class StageTwoTask {
  private realm: BaseRealm
  private syncQuorum: number
  private api: HyperClient
  private votingEntries: Map<string, StageTwoVotingEntry> = new Map()
  private resolvedKeys: Set<string> = new Set()
  private recentValue: string = ''
  private timeoutMs: number

  constructor(sysRealm: BaseRealm, syncQuorum: number, options?: { timeoutMs?: number }) {
    this.realm = sysRealm
    this.syncQuorum = syncQuorum
    this.timeoutMs = options?.timeoutMs ?? STAGE_TWO_TIMEOUT_MS
    this.api = sysRealm.buildApi()

    this.api.subscribe(Event.ELECT_SEGMENT, this.event_elect_segment.bind(this))
  }

  listenStageOne(client: HyperClient) {
    client.pipe(this.api, Event.ELECT_SEGMENT, {exclude_me: false})
  }

  // Collect challenger IDs from all StageOne nodes, select maximum when quorum reached.
  // recentValue guards against out-of-order resolution.
  // Stale entries (quorum never reached) are evicted lazily on the next incoming vote.
  event_elect_segment(body: BODY_ELECT_SEGMENT) {
    const advanceOwner = body.advanceOwner
    const advanceStamp = body.advanceStamp
    const key = advanceOwner + ':' + advanceStamp

    // A vote arriving after its segment resolved: StageOne voters that reach quorum later, or
    // again (a synthetic draft may reach a node more than once), would otherwise start a new
    // round and commit the segment a second time.
    if (this.resolvedKeys.has(key)) {
      return
    }

    if (body.challenger < this.recentValue) {
      console.log('=> Event.ELECT_SEGMENT skipped as applied:', body.challenger, '<', this.recentValue)
      return
    }

    console.log('=> Event.ELECT_SEGMENT', body)

    let entry = this.votingEntries.get(key)
    if (!entry) {
      entry = { maxChallenger: body.challenger, voters: new Set(), createdAt: Date.now() }
      this.votingEntries.set(key, entry)
    }

    // Lazy eviction: if a stale entry has been waiting too long without quorum,
    // discard it and notify the entry node so it can retry.
    if (Date.now() - entry.createdAt > this.timeoutMs) {
      this.votingEntries.delete(key)
      console.error(`StageTwoTask: Timeout for ${key} after ${entry.voters.size}/${this.syncQuorum} votes`)
      const failedMsg: BODY_ADVANCE_SEGMENT_FAILED = {
        advanceOwner,
        advanceStamp,
        reason: `StageTwoTask quorum timeout after ${entry.voters.size} votes`
      }
      this.api.publish(Event.ADVANCE_SEGMENT_FAILED, failedMsg, {})
      return
    }

    if (body.challenger > entry.maxChallenger) {
      entry.maxChallenger = body.challenger
    }
    entry.voters.add(body.voter)

    if (entry.voters.size >= this.syncQuorum) {
      const maxChallenger = entry.maxChallenger
      this.votingEntries.delete(key)
      this.resolvedKeys.add(key)
      if (this.resolvedKeys.size > STAGE_TWO_RESOLVED_LIMIT) {
        this.resolvedKeys.delete(this.resolvedKeys.values().next().value as string)
      }

      // Advance recentValue for monotonic ordering
      if (maxChallenger > this.recentValue) {
        this.recentValue = maxChallenger
      }

      const msg: BODY_ADVANCE_SEGMENT_RESOLVED = {
        advanceStamp,
        advanceOwner: body.advanceOwner,
        segment: maxChallenger
      }
      this.api.publish(Event.ADVANCE_SEGMENT_RESOLVED, msg, {})
    }
  }
}
