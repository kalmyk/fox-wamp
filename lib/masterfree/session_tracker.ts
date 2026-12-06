import { BODY_SESSION_EVENT, SessionEventKind, SessionSnapshotResult, SessionSnapshotItem } from './hyper.h'

type PendingSessionEvent = {
  kind: SessionEventKind
  realm: string
  sid: string
}

// How many recently resolved stamps per entry are remembered, so a body that arrives after
// its own resolution (bodies and resolutions travel over different links) still applies.
const RECENT_RESOLVED_LIMIT = 32

type AppliedSessionEvent = PendingSessionEvent & { advanceStamp: number }

// The events of one segment: the snapshot's list, then the bodies it lacks.
function mergeSegmentEvents (listed: PendingSessionEvent[], received: PendingSessionEvent[] = []): PendingSessionEvent[] {
  const key = (e: PendingSessionEvent) => e.kind + '\u0000' + e.realm + '\u0000' + e.sid
  const known = new Set(listed.map(key))
  return listed.concat(received.filter(e => !known.has(key(e))))
}

// Live-session sets a sync node keeps per entry (session-lifecycle-events D2/D3).
//
// Session bodies arrive from the entry before their segment is voted, so they wait as pending
// under (owner, advanceStamp) until that segment resolves. Segments of one entry may resolve out
// of order (each storage node resolves on its own and its resolutions reach sync on their own
// link), so a resolution leaves the pending bodies of older stamps in place. A body whose
// segment never resolves never reaches the set: it is dropped once RECENT_RESOLVED_LIMIT newer
// stamps of the owner have resolved, or once a snapshot covers its stamp. The entry re-sends the
// bodies of a segment it retries under its new stamp.
//
// A LEAVE that resolves before the older segment holding the session's JOIN cancels that pending
// JOIN, so the late JOIN does not bring back a closed session.
//
// While a snapshot request to an entry is in flight, the events applied for that entry are also
// recorded, so a resolution that lands between the entry building the snapshot and sync
// receiving it is replayed on top of the snapshot rather than lost.
export class SyncSessionTracker {
  private sessions: Map<string, Map<string, Set<string>>> = new Map()
  private pending: Map<string, Map<number, PendingSessionEvent[]>> = new Map()
  private snapshotLog: Map<string, AppliedSessionEvent[]> = new Map()
  private recentResolved: Map<string, number[]> = new Map()

  onSessionEvent (kind: SessionEventKind, body: BODY_SESSION_EVENT): void {
    if (this.recentResolved.get(body.entryId)?.includes(body.advanceStamp)) {
      this.applyResolved(body.entryId, body.advanceStamp, { kind, realm: body.realm, sid: body.sid })
      return
    }
    let byStamp = this.pending.get(body.entryId)
    if (!byStamp) {
      byStamp = new Map()
      this.pending.set(body.entryId, byStamp)
    }
    let events = byStamp.get(body.advanceStamp)
    if (!events) {
      events = []
      byStamp.set(body.advanceStamp, events)
    }
    events.push({ kind, realm: body.realm, sid: body.sid })
  }

  onSegmentResolved (advanceOwner: string, advanceStamp: number): void {
    let recent = this.recentResolved.get(advanceOwner)
    if (!recent) {
      recent = []
      this.recentResolved.set(advanceOwner, recent)
    }
    if (recent.includes(advanceStamp)) {
      return // a repeat from another storage node
    }
    recent.push(advanceStamp)
    if (recent.length > RECENT_RESOLVED_LIMIT) {
      recent.shift()
    }

    const byStamp = this.pending.get(advanceOwner)
    if (!byStamp) {
      return
    }
    const events = byStamp.get(advanceStamp)
    byStamp.delete(advanceStamp)
    for (const event of events ?? []) {
      this.applyResolved(advanceOwner, advanceStamp, event)
    }
    // Abandoned: older than every stamp in a full window of recent resolutions.
    if (recent.length === RECENT_RESOLVED_LIMIT) {
      const oldest = Math.min(...recent)
      for (const stamp of byStamp.keys()) {
        if (stamp < oldest) {
          byStamp.delete(stamp)
        }
      }
    }
    if (byStamp.size === 0) {
      this.pending.delete(advanceOwner)
    }
  }

  private applyResolved (entryId: string, advanceStamp: number, event: PendingSessionEvent): void {
    if (event.kind === 'leave') {
      this.cancelOlderPendingJoin(entryId, advanceStamp, event)
    }
    this.apply(entryId, event)
    this.snapshotLog.get(entryId)?.push({ ...event, advanceStamp })
  }

  private cancelOlderPendingJoin (entryId: string, advanceStamp: number, leave: PendingSessionEvent): void {
    const byStamp = this.pending.get(entryId)
    if (!byStamp) {
      return
    }
    for (const [stamp, events] of byStamp) {
      if (stamp >= advanceStamp) {
        continue
      }
      const rest = events.filter(e => !(e.kind === 'join' && e.realm === leave.realm && e.sid === leave.sid))
      if (rest.length === 0) {
        byStamp.delete(stamp)
      } else if (rest.length !== events.length) {
        byStamp.set(stamp, rest)
      }
    }
  }

  // Call before requesting a snapshot from the entry.
  beginSnapshot (entryId: string): void {
    this.snapshotLog.set(entryId, [])
  }

  // The entry is the source of truth while it is alive: its snapshot replaces the set. Pending
  // bodies of stamps the snapshot covers are dropped; newer ones are kept.
  //
  // The snapshot also lists the session events of the entry's unresolved segments (absent from
  // older entries). A listed segment that has already resolved here (its resolution reached
  // this node before the entry's) is applied on top of the snapshot; the others are merged into
  // the pending bodies of their stamp. Events applied since beginSnapshot are replayed too.
  // A body the entry sent after building the snapshot may still arrive before it, so the
  // snapshot's list of a segment comes first and bodies it lacks follow; within one segment a
  // session has at most one JOIN and one LEAVE, so an event is known by (kind, realm, sid).
  // Everything replayed is applied in stamp order.
  applySnapshot (snapshot: SessionSnapshotResult): void {
    const entryId = snapshot.entryId
    const recent = this.recentResolved.get(entryId) ?? []

    const listed: Map<number, PendingSessionEvent[]> = new Map()
    for (const item of snapshot.pending ?? []) {
      let events = listed.get(item.advanceStamp)
      if (!events) {
        events = []
        listed.set(item.advanceStamp, events)
      }
      events.push({ kind: item.kind, realm: item.realm, sid: item.sid })
    }

    const replay: Map<number, PendingSessionEvent[]> = new Map()
    for (const event of this.snapshotLog.get(entryId) ?? []) {
      if (event.advanceStamp > snapshot.resolvedStamp) {
        const events = replay.get(event.advanceStamp) ?? []
        events.push({ kind: event.kind, realm: event.realm, sid: event.sid })
        replay.set(event.advanceStamp, events)
      }
    }
    this.snapshotLog.delete(entryId)

    let byStamp = this.pending.get(entryId)
    if (!byStamp) {
      byStamp = new Map()
      this.pending.set(entryId, byStamp)
    }
    for (const stamp of byStamp.keys()) {
      if (stamp <= snapshot.resolvedStamp) {
        byStamp.delete(stamp)
      }
    }
    for (const [stamp, events] of listed) {
      if (stamp <= snapshot.resolvedStamp) {
        continue
      }
      if (recent.includes(stamp)) {
        byStamp.delete(stamp)
        replay.set(stamp, mergeSegmentEvents(events, replay.get(stamp)))
      } else {
        byStamp.set(stamp, mergeSegmentEvents(events, byStamp.get(stamp)))
      }
    }

    this.sessions.set(entryId, new Map())
    for (const item of snapshot.sessions) {
      this.apply(entryId, { kind: 'join', realm: item.realm, sid: item.sid })
    }
    for (const stamp of Array.from(replay.keys()).sort((x, y) => x - y)) {
      for (const event of replay.get(stamp)!) {
        this.applyResolved(entryId, stamp, event)
      }
    }

    if (byStamp.size === 0) {
      this.pending.delete(entryId)
    }
    if (this.sessions.get(entryId)?.size === 0) {
      this.sessions.delete(entryId)
    }
  }

  // A LEAVE committed outside the entry's own segments (a synthetic segment, design D6).
  removeSession (entryId: string, realm: string, sid: string): void {
    this.apply(entryId, { kind: 'leave', realm, sid })
  }

  abortSnapshot (entryId: string): void {
    this.snapshotLog.delete(entryId)
  }

  // Sessions of the entry, sorted by (realm, sid).
  getSessions (entryId: string): SessionSnapshotItem[] {
    const result: SessionSnapshotItem[] = []
    const realms = this.sessions.get(entryId)
    if (!realms) {
      return result
    }
    for (const realm of Array.from(realms.keys()).sort()) {
      for (const sid of Array.from(realms.get(realm)!).sort()) {
        result.push({ realm, sid })
      }
    }
    return result
  }

  getSessionCount (entryId?: string): number {
    let count = 0
    for (const [owner, realms] of this.sessions) {
      if (entryId !== undefined && owner !== entryId) continue
      for (const sids of realms.values()) {
        count += sids.size
      }
    }
    return count
  }

  getPendingCount (entryId?: string): number {
    let count = 0
    for (const [owner, byStamp] of this.pending) {
      if (entryId !== undefined && owner !== entryId) continue
      for (const events of byStamp.values()) {
        count += events.length
      }
    }
    return count
  }

  private apply (entryId: string, event: PendingSessionEvent): void {
    let realms = this.sessions.get(entryId)
    if (event.kind === 'join') {
      if (!realms) {
        realms = new Map()
        this.sessions.set(entryId, realms)
      }
      let sids = realms.get(event.realm)
      if (!sids) {
        sids = new Set()
        realms.set(event.realm, sids)
      }
      sids.add(event.sid)
      return
    }
    // A LEAVE for an unknown sid is a no-op.
    const sids = realms?.get(event.realm)
    if (!sids) {
      return
    }
    sids.delete(event.sid)
    if (sids.size === 0) {
      realms!.delete(event.realm)
    }
    if (realms!.size === 0) {
      this.sessions.delete(entryId)
    }
  }
}
