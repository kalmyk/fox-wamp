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

// Live-session sets a sync node keeps per entry (session-lifecycle-events D2/D3).
//
// Session bodies arrive from the entry before their segment is voted, so they wait as pending
// under (owner, advanceStamp) until that segment resolves. A body whose segment never resolves
// never reaches the set: it is dropped once a newer stamp of the same owner resolves, because
// StageOne stops voting an owner's older stamps once a newer one is drafted. The entry re-sends
// the bodies of a segment it retries under its new stamp.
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
      const event = { kind, realm: body.realm, sid: body.sid }
      this.apply(body.entryId, event)
      this.snapshotLog.get(body.entryId)?.push({ ...event, advanceStamp: body.advanceStamp })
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
    for (const [stamp, events] of byStamp) {
      if (stamp > advanceStamp) {
        continue
      }
      byStamp.delete(stamp)
      if (stamp === advanceStamp) {
        for (const event of events) {
          this.apply(advanceOwner, event)
          this.snapshotLog.get(advanceOwner)?.push({ ...event, advanceStamp })
        }
      }
    }
    if (byStamp.size === 0) {
      this.pending.delete(advanceOwner)
    }
  }

  // Call before requesting a snapshot from the entry.
  beginSnapshot (entryId: string): void {
    this.snapshotLog.set(entryId, [])
  }

  // The entry is the source of truth while it is alive: its snapshot replaces the set. Pending
  // bodies of stamps the snapshot covers are dropped; newer ones are kept.
  applySnapshot (snapshot: SessionSnapshotResult): void {
    const entryId = snapshot.entryId
    const realms: Map<string, Set<string>> = new Map()
    this.sessions.set(entryId, realms)
    for (const item of snapshot.sessions) {
      this.apply(entryId, { kind: 'join', realm: item.realm, sid: item.sid })
    }

    for (const event of this.snapshotLog.get(entryId) ?? []) {
      if (event.advanceStamp > snapshot.resolvedStamp) {
        this.apply(entryId, event)
      }
    }
    this.snapshotLog.delete(entryId)
    if (realms.size === 0) {
      this.sessions.delete(entryId)
    }

    const byStamp = this.pending.get(entryId)
    if (byStamp) {
      for (const stamp of byStamp.keys()) {
        if (stamp <= snapshot.resolvedStamp) {
          byStamp.delete(stamp)
        }
      }
      if (byStamp.size === 0) {
        this.pending.delete(entryId)
      }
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
