import { BaseRealm, BaseEngine, IActorPush, makeDataSerializable, unSerializeData } from '../realm'
import { Session } from '../session'
import { REALM_CREATED, SESSION_JOIN as REALM_SESSION_JOIN, SESSION_LEAVE as REALM_SESSION_LEAVE } from '../messages'
import { Router } from '../router'
import { HyperClient } from '../hyper/client'
import { MemKeyValueStorage } from '../mono/memkv'
import { AdvanceOffsetId, Event, INTRA_REALM_NAME, TOTAL_SHARDS_COUNT, BODY_BEGIN_ADVANCE_SEGMENT, BODY_KEEP_ADVANCE_HISTORY, BODY_TRIM_ADVANCE_SEGMENT, BODY_ADVANCE_SEGMENT_OVER, BODY_ADVANCE_SEGMENT_FAILED, BODY_ADVANCE_SEGMENT_RESOLVED, BODY_INIT_ENTRY_ACCEPTED, BODY_SEGMENT_COMMITTED, BODY_SESSION_EVENT, BODY_STORAGE_NODE_CONNECTED, SessionSnapshotPendingItem, SESSION_JOIN_URI, SESSION_LEAVE_URI, SessionEventKind, SessionSnapshotResult, isSessionEvent } from './hyper.h'
import { keyId } from './makeid'
import { NetSubStatusFactory, SharedSegmentBuffer, SeenEventWindow } from './net_sub'
import EventEmitter from 'events'

export { TOTAL_SHARDS_COUNT }
export const INIT_ADVANCE_SEGMENTS_COMPLETED = 'init-advance-segments-completed'
export const INIT_HANDSHAKE_TIMEOUT_MS = 30000

// History record of a session joining or leaving a realm of this entry (session-lifecycle-events
// D1). It rides the entry's current segment like a client publish, so it gets an advance id and
// a voted event id, but it has no client to acknowledge.
export class SessionEventActor implements IActorPush {
  private eventId: string | null = null

  constructor (
    readonly kind: SessionEventKind,
    readonly entryId: string,
    readonly realm: string,
    readonly sid: string
  ) {}

  getUri (): string[] {
    return this.kind === 'join' ? SESSION_JOIN_URI : SESSION_LEAVE_URI
  }

  getOpt (): any {
    return { session: this.kind }
  }

  getSid (): string {
    return this.sid
  }

  getData (): any {
    return { entryId: this.entryId, realm: this.realm, sid: this.sid }
  }

  getEventId (): string | null {
    return this.eventId
  }

  setEventId (eventId: string | null): void {
    this.eventId = eventId
  }

  getEvent (): any {
    return { qid: this.eventId, uri: this.getUri(), data: this.getData(), opt: this.getOpt(), sid: this.sid }
  }

  confirm (): void { }

  rejectCmd (errorCode: string, text?: string): void {
    console.error('session event rejected:', this.kind, this.realm, this.sid, errorCode, text)
  }

  isActive (): boolean {
    return true
  }
}

const sessionKey = (realm: string, sid: string) => realm + '\u0000' + sid

export class HistorySegment {

  private content: Map<number,IActorPush> = new Map()
  // Bodies already sent to storage, kept to re-send them to a storage node that attaches while
  // the segment is still open (see NetEngineMill.resendOpenSegment), and under a new stamp when
  // the segment is retried (NetEngineMill.event_advance_segment_failed).
  private bodies: BODY_KEEP_ADVANCE_HISTORY[] = []
  private advanceStamp: number
  private offsetGenerator: number = 0
  private shardTag: number = 0

  constructor (advanceStamp: number, shardTag: number = 0) {
    this.advanceStamp = advanceStamp
    this.shardTag = shardTag
  }

  getShardTag(): number {
    return this.shardTag
  }

  size(): number {
    return this.content.size
  }

  getDestinationTopics(): Array<string> {
    return [Event.keepAdvanceHistoryTopic(this.shardTag)]
  }

  addActorPush (actor: IActorPush): AdvanceOffsetId {
    this.offsetGenerator++
    this.content.set(this.offsetGenerator, actor)
    return { segment: this.advanceStamp, offset: this.offsetGenerator }
  }

  fetchActor (advanceId: AdvanceOffsetId): IActorPush | undefined {
    if (advanceId.segment !== this.advanceStamp) {
      throw Error("advance is not identical " + advanceId.segment + " " + this.advanceStamp)
    }
    let actor = this.content.get(advanceId.offset)
    if (actor) {
      this.content.delete(advanceId.offset)
    }
    return actor
  }

  getAdvanceStamp(): number {
    return this.advanceStamp
  }

  getAllActors(): IActorPush[] {
    return Array.from(this.content.values())
  }

  addBody(body: BODY_KEEP_ADVANCE_HISTORY): void {
    this.bodies.push(body)
  }

  getBodies(): BODY_KEEP_ADVANCE_HISTORY[] {
    return this.bodies
  }

  // The segment is retried under a new stamp: its bodies are sent again under that stamp.
  restamp(advanceStamp: number): void {
    this.advanceStamp = advanceStamp
    this.bodies = this.bodies.map(body => ({ ...body, advanceId: { segment: advanceStamp, offset: body.advanceId.offset } }))
  }
}

export class NetEngine extends BaseEngine {
  private netEngineMill: NetEngineMill

  constructor (netEngineMill: NetEngineMill) {
    super()
    this.netEngineMill = netEngineMill
    this.supportsSnapshotSubscription = false
    // Derived from whether any storage node has ever announced itself — see NetSubStatusFactory.
    // Defined via defineProperty (rather than a class accessor) because BaseEngine declares
    // this as a plain field, and TS forbids overriding a field with an accessor (TS2611).
    Object.defineProperty(this, 'supportsRetainedEventSync', {
      configurable: true,
      enumerable: true,
      get: () => this.netEngineMill.getNetSubStatusFactory().hasStorageNodes()
    })
  }

  // @return promise
  doPush (actor: IActorPush) {
    return this.netEngineMill.saveHistory(actor, this.getRealmName())
  }

  getHistoryAfter (after: string, uri: string[], cbEmitRow: any): Promise<any> {
    const realm = this.getRealmName()
    const buffer = this.netEngineMill.getOrCreateBuffer(realm)
    buffer.ensureLoading(this.netEngineMill.getSysApi(), realm, after)
    return buffer.drainUntil(after, uri, cbEmitRow)
  }
}

export class NetEngineMill extends EventEmitter {

  private curSegment: HistorySegment | null = null
  private recentAdvanceStamp: number = 0
  private localSegments = new Map<number, HistorySegment>()
  private configQuorum: number
  private router: Router
  private sysRealm: BaseRealm
  private sysApi: HyperClient
  private lastShard: number = 0
  private initReceived: Map<string, number> = new Map() // sync node -> lastSeenAdvanceId
  private initReceivedDone: boolean = false
  // The stamp the entry continues from, once a quorum of sync nodes accepted it.
  private initCompletedStamp: number | undefined
  // The application realms each sync node reported in INIT_ENTRY_ACCEPTED (configured-realms).
  private reportedRealms: Map<string, string[]> = new Map()
  private netSubStatusFactory: NetSubStatusFactory
  private realmBuffers: Map<string, SharedSegmentBuffer> = new Map()
  private seenDispatchedEvents: SeenEventWindow = new SeenEventWindow()
  // Sessions whose JOIN segment has resolved and whose LEAVE has not (served by SESSION_SNAPSHOT).
  private resolvedSessions: Map<string, { realm: string, sid: string }> = new Map()
  // LEAVEs that resolved before their JOIN (segments of one entry may resolve out of order).
  private leftBeforeJoin: Set<string> = new Set()
  // Highest committed synthetic LEAVE stamp this entry has already fenced itself for (D7).
  private fencedSyntheticStamp: number = 0

  constructor (router: Router, configQuorum: number) {
    super()
    this.router = router
    this.configQuorum = configQuorum
    this.lastShard = Math.floor(Math.random() * TOTAL_SHARDS_COUNT)
    this.sysRealm = new BaseRealm(router, new BaseEngine())

    this.router.initRealm(INTRA_REALM_NAME, this.sysRealm)
    this.sysRealm.registerKeyValueEngine(['#'], new MemKeyValueStorage())
    this.sysApi = this.sysRealm.buildApi()
    this.netSubStatusFactory = new NetSubStatusFactory(this.sysApi)

    this.sysApi.subscribe(Event.INIT_ENTRY_ACCEPTED + '.' + this.router.getId(), this.event_init_entry_accepted.bind(this))
    this.sysApi.subscribe(Event.TRIM_ADVANCE_SEGMENT + '.*', this.event_trim_advance_segment.bind(this))

    this.sysApi.subscribe(Event.ADVANCE_SEGMENT_RESOLVED, (data: BODY_ADVANCE_SEGMENT_RESOLVED) => {
      if (data.advanceOwner === this.router.getId()) {
        this.advance_segment_resolved(data)
      }
    })

    this.sysApi.subscribe(Event.ADVANCE_SEGMENT_FAILED, (data: BODY_ADVANCE_SEGMENT_FAILED) => {
      this.event_advance_segment_failed(data)
    })

    this.sysApi.subscribe(Event.SEGMENT_COMMITTED, (body: BODY_SEGMENT_COMMITTED) => {
      this.dispatchLiveEvents(body)
    })

    this.sysApi.register(Event.SESSION_SNAPSHOT, async () => this.getSessionSnapshot())

    this.sysApi.subscribe(Event.STORAGE_NODE_CONNECTED, (body: BODY_STORAGE_NODE_CONNECTED) => this.resendOpenSegment(body))

    this.router.on(REALM_CREATED, (realm: BaseRealm, realmName: string) => {
      this.trackRealmSessions(realm, realmName)
    })
  }

  // Session events are emitted only for client sessions on client realms: never for the
  // intra (sys) realm, nor for internal API sessions, which live as long as the process and
  // which a committed LEAVE could not disconnect.
  trackRealmSessions (realm: BaseRealm, realmName: string) {
    if (realmName === INTRA_REALM_NAME) {
      return
    }
    realm.on(REALM_SESSION_JOIN, (session: Session) => {
      if (!session.isInternal()) {
        this.emitSessionEvent('join', realmName, session.getSid())
      }
    })
    realm.on(REALM_SESSION_LEAVE, (session: Session) => {
      if (!session.isInternal()) {
        this.emitSessionEvent('leave', realmName, session.getSid())
      }
    })
  }

  // A committed SESSION_LEAVE for one of this entry's sessions that is still connected locally
  // (a race at the end of the grace period, a false-positive detection): history wins.
  disconnectSession (realmName: string, sid: string): boolean {
    const session = this.router.findRealm(realmName)?.getSession(sid)
    if (!session || session.isInternal()) {
      return false
    }
    console.warn(`entry ${this.router.getId()}: committed SESSION_LEAVE for connected session ${realmName}/${sid}, disconnecting`)
    session.disconnect().catch(err => console.error('disconnect failed', sid, err))
    return true
  }

  disconnectAllClientSessions (): number {
    let count = 0
    for (const session of Array.from(this.router._sessions.values())) {
      if (session.realm && session.realm !== this.sysRealm && !session.isInternal()) {
        session.disconnect().catch(err => console.error('disconnect failed', session.getSid(), err))
        count++
      }
    }
    return count
  }

  // Saves the session event to the current segment (history) and sends its body to sync, which
  // applies it once that segment resolves (design D1/D2).
  emitSessionEvent (kind: SessionEventKind, realmName: string, sid: string) {
    const actor = new SessionEventActor(kind, this.router.getId(), realmName, sid)
    const saved = this.saveHistory(actor, realmName)
    this.publishSessionBody(actor, this.getSegment().getAdvanceStamp())
    return saved
  }

  private publishSessionBody (actor: SessionEventActor, advanceStamp: number) {
    const body: BODY_SESSION_EVENT = {
      entryId: actor.entryId,
      realm: actor.realm,
      sid: actor.sid,
      advanceStamp,
    }
    this.sysApi.publish(actor.kind === 'join' ? Event.SESSION_JOIN : Event.SESSION_LEAVE, body)
  }

  private applyResolvedSessionEvent (actor: SessionEventActor) {
    const key = sessionKey(actor.realm, actor.sid)
    if (actor.kind === 'join') {
      if (this.leftBeforeJoin.delete(key)) {
        return
      }
      this.resolvedSessions.set(key, { realm: actor.realm, sid: actor.sid })
    } else if (!this.resolvedSessions.delete(key)) {
      this.leftBeforeJoin.add(key)
    }
  }

  // Every segment of this entry with a stamp up to resolvedStamp has resolved, so sync can drop
  // pending session bodies of those stamps and keep newer ones (design D3).
  // The session events of unresolved segments go along, so a sync node that missed their bodies
  // still applies them when their segment resolves. A JOIN whose LEAVE already resolved (out of
  // order) is left out: it must not bring the session back on the sync node.
  getSessionSnapshot (): SessionSnapshotResult {
    let resolvedStamp = this.recentAdvanceStamp
    const pending: SessionSnapshotPendingItem[] = []
    const segments = Array.from(this.localSegments.values())
      .sort((a, b) => a.getAdvanceStamp() - b.getAdvanceStamp())
    for (const segment of segments) {
      const advanceStamp = segment.getAdvanceStamp()
      resolvedStamp = Math.min(resolvedStamp, advanceStamp - 1)
      for (const actor of segment.getAllActors()) {
        if (!(actor instanceof SessionEventActor)) {
          continue
        }
        if (actor.kind === 'join' && this.leftBeforeJoin.has(sessionKey(actor.realm, actor.sid))) {
          continue
        }
        pending.push({ kind: actor.kind, realm: actor.realm, sid: actor.sid, advanceStamp })
      }
    }
    return {
      entryId: this.router.getId(),
      resolvedStamp,
      sessions: Array.from(this.resolvedSessions.values()),
      pending,
    }
  }

  getSysApi (): HyperClient {
    return this.sysApi
  }

  getNetSubStatusFactory (): NetSubStatusFactory {
    return this.netSubStatusFactory
  }

  getOrCreateBuffer (realm: string): SharedSegmentBuffer {
    let buffer = this.realmBuffers.get(realm)
    if (!buffer) {
      buffer = new SharedSegmentBuffer()
      this.realmBuffers.set(realm, buffer)
    }
    return buffer
  }

  nextShardTag(): number {
    this.lastShard = (this.lastShard + 1) % TOTAL_SHARDS_COUNT
    return this.lastShard
  }

  computeMaxId(initReceived: Map<string, number>): number {
    let maxId = 0
    for (let [key, value] of initReceived) {
      if (value > maxId) {
        maxId = value
      }
    }
    return maxId
  }

  event_init_entry_accepted(data: BODY_INIT_ENTRY_ACCEPTED, opt: any) {
    // D7: a segment was voted on this entry's behalf, so every session it holds is closed in
    // history (or will be, through a follow-up), and sessions that joined meanwhile could not
    // commit their JOIN. Disconnect them all; clients reconnect and JOIN again. One sync node's
    // report is enough: a committed segment is a fact, not a vote.
    const syntheticStamp = data.syntheticResolvedStamp ?? 0
    if (syntheticStamp > this.fencedSyntheticStamp) {
      this.fencedSyntheticStamp = syntheticStamp
      // D8: this entry's next stamps stay above the synthetic one.
      this.recentAdvanceStamp = Math.max(this.recentAdvanceStamp, syntheticStamp)
      this.discardDeadSegments(syntheticStamp)
      const closed = this.disconnectAllClientSessions()
      console.warn(`entry ${this.router.getId()} was declared lost (synthetic segment ${syntheticStamp}, reported by ${data.syncNodeId}): disconnected ${closed} sessions`)
    }
    if (data.realms) {
      this.applyReportedRealms(data.syncNodeId, data.realms)
    }
    this.initReceived.set(data.syncNodeId, data.lastSeenAdvanceId)
    if (!this.initReceivedDone && this.initReceived.size >= this.configQuorum) {
      this.initReceivedDone = true
      const maxReceivedId = this.computeMaxId(this.initReceived)
      this.recentAdvanceStamp = Math.max(this.recentAdvanceStamp, maxReceivedId)
      this.initCompletedStamp = this.recentAdvanceStamp
      this.emit(INIT_ADVANCE_SEGMENTS_COMPLETED, this.recentAdvanceStamp)
    }
  }

  // The entry has no config of its own and serves the union of the realm lists its sync nodes
  // report, each node's latest list counting. A realm added to the cluster config is served as
  // soon as one sync node with the new config reconnects; one removed stops being opened once
  // every sync node dropped it (a realm already open stays served). Lists that differ point at
  // sync nodes with different configs, so that is logged.
  private applyReportedRealms (syncNodeId: string, realms: string[]) {
    this.reportedRealms.set(syncNodeId, [...realms].sort())
    const lists = Array.from(this.reportedRealms.values())
    const union = Array.from(new Set(lists.flat())).sort()
    if (lists.some(list => list.join(',') !== union.join(','))) {
      const bySync = Array.from(this.reportedRealms.entries()).map(([id, list]) => `${id}: [${list.join(', ')}]`).join('; ')
      console.warn(`entry ${this.router.getId()}: sync nodes report different realm lists (${bySync}), serving their union`)
    }
    this.router.setAllowedRealms([...union, INTRA_REALM_NAME])
  }

  getServedRealms (): string[] {
    return Array.from(new Set(Array.from(this.reportedRealms.values()).flat())).sort()
  }

  isInitialized (): boolean {
    return this.initReceivedDone
  }

  // Resolves with the stamp the entry continues from once a quorum of sync nodes sent
  // INIT_ENTRY_ACCEPTED (at once if that already happened). Rejects when the quorum is not
  // reached within timeoutMs; the entry keeps listening, so a quorum reached later still emits
  // INIT_ADVANCE_SEGMENTS_COMPLETED, and the caller decides whether to keep waiting or abort.
  initHandshake (timeoutMs: number = INIT_HANDSHAKE_TIMEOUT_MS): Promise<number> {
    if (this.initCompletedStamp !== undefined) {
      return Promise.resolve(this.initCompletedStamp)
    }
    return new Promise<number>((resolve, reject) => {
      const onCompleted = (stamp: number) => {
        clearTimeout(timer)
        resolve(stamp)
      }
      const timer = setTimeout(() => {
        this.off(INIT_ADVANCE_SEGMENTS_COMPLETED, onCompleted)
        const heard = Array.from(this.initReceived.keys())
        const message = `entry ${this.router.getId()}: init handshake reached ${heard.length} of ${this.configQuorum} sync nodes in ${timeoutMs} ms` +
          (heard.length > 0 ? ` (heard from ${heard.join(', ')})` : '')
        console.error(message)
        reject(new Error(message))
      }, timeoutMs)
      this.once(INIT_ADVANCE_SEGMENTS_COMPLETED, onCompleted)
    })
  }

  // A segment of this entry whose stamp is not above the committed synthetic one can never
  // resolve: the sync nodes that voted the synthetic segment no longer draft this entry's older
  // stamps. That holds for the open segment and for trimmed ones still waiting for their vote.
  // Their publishes are rejected, as sent by sessions history has already closed. Its LEAVEs are
  // recorded again in a new segment, in case the synthetic segment missed one of them; its
  // JOINs never committed, and those sessions are disconnected by the fencing.
  //
  // A trimmed segment may also have committed while its resolution could not reach this entry
  // (the entry was cut off): its publishes are rejected all the same, with a reason that says
  // the outcome is unknown, rather than waiting for a resolution that will not come.
  private discardDeadSegments (syntheticStamp: number) {
    for (const segment of Array.from(this.localSegments.values())) {
      const stamp = segment.getAdvanceStamp()
      if (stamp > syntheticStamp) {
        continue
      }
      const open = segment === this.curSegment
      console.warn(`entry ${this.router.getId()}: ${open ? 'open' : 'trimmed'} segment ${stamp} is behind synthetic segment ${syntheticStamp}, discarded`)
      if (open) {
        this.curSegment = null
      }
      this.localSegments.delete(stamp)
      const reason = open
        ? 'segment superseded by a synthetic leave segment'
        : 'segment outcome unknown: the entry was declared lost before its resolution arrived'
      for (const actor of segment.getAllActors()) {
        if (actor instanceof SessionEventActor) {
          if (actor.kind === 'leave') {
            this.emitSessionEvent('leave', actor.realm, actor.sid)
          }
        } else {
          actor.rejectCmd('wamp.error.canceled', reason)
        }
      }
    }
  }

  // A storage node attached: the BEGIN and bodies of the open segment may have reached no
  // storage node at all (opened while none was attached), and then nothing would ever trim it.
  // Storage ignores a repeated body; the entry ignores a TRIM for a segment no longer open. A
  // node that does not store the segment's shard gets nothing.
  resendOpenSegment (connected?: BODY_STORAGE_NODE_CONNECTED) {
    const segment = this.curSegment
    if (!segment) {
      return
    }
    if (connected && connected.shards && !connected.shards.includes(segment.getShardTag())) {
      return
    }
    const begin: BODY_BEGIN_ADVANCE_SEGMENT = {
      advanceStamp: segment.getAdvanceStamp(),
      advanceOwner: this.router.getId(),
      shardTag: segment.getShardTag()
    }
    this.sysApi.publish(Event.beginAdvanceSegmentTopic(begin.shardTag), begin)
    for (const body of segment.getBodies()) {
      for (const topic of segment.getDestinationTopics()) {
        this.sysApi.publish(topic, body)
      }
    }
  }

  event_trim_advance_segment(data: BODY_TRIM_ADVANCE_SEGMENT) {
    if (!data.advanceStamp) {
      console.error('ERROR: no advanceStamp in package')
      return
    }
    // to do voute for complete
    if (this.curSegment) {
      if (data.advanceStamp === this.curSegment.getAdvanceStamp()) {
        // it will be required to create new segment at the next inbound message
        console.log('Event.ADVANCE_SEGMENT_OVER =>', data.advanceStamp)
        const body: BODY_ADVANCE_SEGMENT_OVER = {
          advanceStamp: data.advanceStamp,
          advanceOwner: this.router.getId(),
          shardTag: this.curSegment.getShardTag(),
          totalEvents: this.curSegment.size()
        }
        this.curSegment = null
        this.sysApi.publish(Event.ADVANCE_SEGMENT_OVER, body, {exclude_me: false})
      } else {
        console.warn('warn: new segment is not accepted, cur:', this.curSegment.getAdvanceStamp(), 'inbound:', data.advanceStamp)
      }
    }
  }

  getSegment () : HistorySegment {
    if (this.curSegment) {
      return this.curSegment
    }
    let curAdvanceStamp = Math.max(this.recentAdvanceStamp + 1, Date.now())
    this.recentAdvanceStamp = curAdvanceStamp
    this.curSegment = new HistorySegment(curAdvanceStamp, this.nextShardTag())
    this.localSegments.set(curAdvanceStamp, this.curSegment)
    // todo: sent all open advance segments, in case of sharding that keeps order
    const body: BODY_BEGIN_ADVANCE_SEGMENT = {
      advanceStamp: curAdvanceStamp,
      advanceOwner: this.router.getId(),
      shardTag: this.curSegment.getShardTag()
    }
    this.sysApi.publish(Event.beginAdvanceSegmentTopic(body.shardTag), body)
    return this.curSegment
  }

  findSegment (advanceStamp: number) : HistorySegment | undefined {
    return this.localSegments.get(advanceStamp)
  }

  deleteSegment (advanceStamp: number) {
    return this.localSegments.delete(advanceStamp)
  }

  advance_segment_resolved (body: BODY_ADVANCE_SEGMENT_RESOLVED) {
    const segment = this.findSegment(body.advanceStamp)
    if (!segment) {
      return
    }
    console.log('advance-segment-resolved', body.advanceStamp, body.segment)
    const actors = segment.getAllActors()
    actors.forEach((actor, i) => {
      actor.setEventId(body.segment + keyId(i + 1))
      actor.confirm({})
      if (actor instanceof SessionEventActor) {
        this.applyResolvedSessionEvent(actor)
      }
    })
    this.deleteSegment(body.advanceStamp)
  }

  // @return promise
  saveHistory (actor: IActorPush, realmName: string) {
    let segment = this.getSegment()
    let advanceId = segment.addActorPush(actor)

    const event: BODY_KEEP_ADVANCE_HISTORY = {
      advanceOwner: this.router.getId(),
      advanceId: advanceId,
      shard: segment.getShardTag(),
      realm: realmName,
      data: makeDataSerializable(actor.getData()),
      uri: actor.getUri(),
      opt: actor.getOpt(),
      sid: actor.getSid()
    }
    segment.addBody(event)
    const all = []
    for (let topic of segment.getDestinationTopics()) {
      all.push(this.sysApi.publish(topic, event))
    }
    return Promise.all(all)
  }

  // Live-tail delivery (see openspec/changes/net-subscription D7/D8): storage re-broadcasts
  // Event.SEGMENT_COMMITTED to every connected entry right after a segment is durably
  // committed (the same event it already emits in-process for its own ProjectionListener). A
  // single commit isn't necessarily scoped to one realm, so resolve the realm per event. A
  // shard replicated across N storage nodes each broadcast independently, so de-dup by eventId
  // before dispersing — disperseToSubs has no dedup of its own, it would deliver every call as-is.
  dispatchLiveEvents (body: BODY_SEGMENT_COMMITTED) {
    for (const event of body.events) {
      if (!this.seenDispatchedEvents.addIfNew(event.eventId)) {
        continue
      }
      // Session events are history-only records, never delivered to client subscribers.
      if (isSessionEvent(event.opt)) {
        if (event.opt.session === 'leave' && event.data && event.data.entryId === this.router.getId()) {
          this.disconnectSession(event.realm, event.sid)
        }
        continue
      }
      const realm = this.router.findRealm(event.realm)
      if (!realm) {
        continue
      }
      realm.getEngine().disperseToSubs({
        qid: event.eventId,
        uri: event.uri,
        data: unSerializeData(event.data),
        opt: event.opt,
        sid: event.sid
      })
    }
  }

  event_advance_segment_failed(body: BODY_ADVANCE_SEGMENT_FAILED) {
    if (body.advanceOwner !== this.router.getId()) {
      return
    }
    const failedSegment = this.localSegments.get(body.advanceStamp)
    if (!failedSegment) {
      console.warn(`advance_segment_failed: segment ${body.advanceStamp} not found, already resolved?`)
      return
    }
    console.warn(`advance_segment_failed: segment ${body.advanceStamp} (${body.reason}), retrying`)

    // Assign a new segment number — StageOne's recentAdvanceStamp guard requires it to be
    // strictly greater than the failed one, so a fresh timestamp is sufficient.
    const newAdvanceStamp = Math.max(this.recentAdvanceStamp + 1, Date.now())
    this.recentAdvanceStamp = newAdvanceStamp

    this.localSegments.delete(body.advanceStamp)
    this.localSegments.set(newAdvanceStamp, failedSegment)
    failedSegment.restamp(newAdvanceStamp)

    // Storage buffers bodies by stamp, so it gets them again under the new one; the buffer of
    // the failed stamp is never committed.
    for (const historyBody of failedSegment.getBodies()) {
      for (const topic of failedSegment.getDestinationTopics()) {
        this.sysApi.publish(topic, historyBody)
      }
    }

    // Sync holds session bodies pending by stamp, so re-send them under the new one.
    for (const actor of failedSegment.getAllActors()) {
      if (actor instanceof SessionEventActor) {
        this.publishSessionBody(actor, newAdvanceStamp)
      }
    }

    // Re-trigger consensus directly: no BEGIN, as the segment is already trimmed; a new
    // ADVANCE_SEGMENT_OVER starts a fresh vote.
    const overBody: BODY_ADVANCE_SEGMENT_OVER = {
      advanceStamp: newAdvanceStamp,
      advanceOwner: this.router.getId(),
      shardTag: failedSegment.getShardTag(),
      totalEvents: failedSegment.size()
    }
    this.sysApi.publish(Event.ADVANCE_SEGMENT_OVER, overBody, {exclude_me: false})
  }

  getRecentAdvanceSegment(): number {
    return this.recentAdvanceStamp
  }
}
