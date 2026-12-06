import * as chai from 'chai'; const { expect } = chai

import sqlite3 from 'sqlite3'
import * as sqlite from 'sqlite'

import { Config } from '../lib/masterfree/config'
import { KvProjection } from '../lib/sqlite/projection_listener'
import { StorageStatus, StorageRecord } from '../lib/types'
import { Router } from '../lib/router'
import { BaseRealm } from '../lib/realm'
import { HyperClient } from '../lib/hyper/client'
import { DbFactory } from '../lib/sqlite/dbfactory'
import { EventStorageTask } from '../lib/masterfree/storage'
import { NetEngine, NetEngineMill, SessionEventActor } from '../lib/masterfree/netengine'
import { StageOneTask, StageTwoTask, syntheticShardTag } from '../lib/masterfree/synchronizer'
import { LostEntryDetector } from '../lib/masterfree/lost_entry'
import { joinClient } from './helpers/client_session'
import { once } from 'node:events'
import { readFileSync } from 'fs'
import { join } from 'path'
import * as net from 'net'
import { FoxGate } from '../lib/hyper/gate'
import { HyperNetClient, listenHyperNetServer } from '../lib/hyper/net_transport'
import { SyncSessionTracker } from '../lib/masterfree/session_tracker'
import { setConfigInstance } from '../lib/masterfree/config'
import {
  Event, isSessionEvent, isSyntheticEvent, SESSION_JOIN_URI, SESSION_LEAVE_URI,
} from '../lib/masterfree/hyper.h'

describe('78.session_lifecycle', function () {
  const settle = () => new Promise(resolve => setTimeout(resolve, 10))

  describe('session event markers', () => {
    it('isSessionEvent() recognizes join and leave records', () => {
      expect(isSessionEvent({ session: 'join' })).to.equal(true)
      expect(isSessionEvent({ session: 'leave', synthetic: true })).to.equal(true)
    })

    it('isSessionEvent() rejects ordinary records', () => {
      expect(isSessionEvent(undefined)).to.equal(false)
      expect(isSessionEvent(null)).to.equal(false)
      expect(isSessionEvent({})).to.equal(false)
      expect(isSessionEvent({ session: 'other' })).to.equal(false)
      expect(isSessionEvent({ trace: true })).to.equal(false)
    })

    it('isSyntheticEvent() requires an explicit true', () => {
      expect(isSyntheticEvent({ session: 'leave', synthetic: true })).to.equal(true)
      expect(isSyntheticEvent({ session: 'leave' })).to.equal(false)
      expect(isSyntheticEvent({ synthetic: 'yes' })).to.equal(false)
      expect(isSyntheticEvent(undefined)).to.equal(false)
    })

    it('reserved URIs are distinct and under $fox.session', () => {
      expect(SESSION_JOIN_URI).to.deep.equal(['$fox', 'session', 'join'])
      expect(SESSION_LEAVE_URI).to.deep.equal(['$fox', 'session', 'leave'])
    })
  })

  describe('Config.getSessionLeaveGraceMs()', () => {
    let config: Config

    beforeEach(() => {
      config = new Config()
    })

    it('defaults to 0 (detection off) when absent', () => {
      ;(config as any).config = { syncNodes: { SYNC1: { host: 'localhost', port: '1761' } } }
      expect(config.getSessionLeaveGraceMs()).to.equal(0)
      expect(config.getSessionLeaveGraceMs('SYNC1')).to.equal(0)
    })

    it('reads the cluster-wide value', () => {
      ;(config as any).config = { sessionLeaveGraceMs: 10000, syncNodes: { SYNC1: {} } }
      expect(config.getSessionLeaveGraceMs()).to.equal(10000)
      expect(config.getSessionLeaveGraceMs('SYNC1')).to.equal(10000)
    })

    it('a sync node value overrides the cluster-wide one', () => {
      ;(config as any).config = {
        sessionLeaveGraceMs: 10000,
        syncNodes: { SYNC1: { sessionLeaveGraceMs: 2500 }, SYNC2: {} },
      }
      expect(config.getSessionLeaveGraceMs('SYNC1')).to.equal(2500)
      expect(config.getSessionLeaveGraceMs('SYNC2')).to.equal(10000)
    })

    it('an explicit 0 on a node turns detection off for that node', () => {
      ;(config as any).config = { sessionLeaveGraceMs: 10000, syncNodes: { SYNC1: { sessionLeaveGraceMs: 0 } } }
      expect(config.getSessionLeaveGraceMs('SYNC1')).to.equal(0)
    })

    it('6.3 the documented config example in supervisor/README.md parses', () => {
      const readme = readFileSync(join(__dirname, '..', 'supervisor', 'README.md'), 'utf8')
      const blocks = Array.from(readme.matchAll(/```json\n([\s\S]*?)```/g)).map(m => m[1])
      const example = blocks.find(block => block.includes('sessionLeaveGraceMs'))
      expect(example, 'json example with sessionLeaveGraceMs').to.be.a('string')
      ;(config as any).config = JSON.parse(example!)
      expect(config.getSessionLeaveGraceMs('S1')).to.equal(10000)
      expect(config.getSessionLeaveGraceMs('S2')).to.equal(15000)
      expect(Object.keys(config.getSyncNodes())).to.deep.equal(['S1', 'S2', 'S3'])
    })

    it('rejects a negative or non-numeric value', () => {
      ;(config as any).config = { sessionLeaveGraceMs: -1 }
      expect(() => config.getSessionLeaveGraceMs()).to.throw('non-negative')
      ;(config as any).config = { sessionLeaveGraceMs: '10s' }
      expect(() => config.getSessionLeaveGraceMs()).to.throw('non-negative')
    })
  })

  describe('KvProjection.applyEvent() (2.2)', () => {
    it('a session event leaves a projection on # unchanged, even when marked retain', async () => {
      const db = await sqlite.open({ filename: ':memory:', driver: sqlite3.Database })
      await db.run('CREATE TABLE "data_all" ("sid" TEXT PRIMARY KEY, "realm" TEXT)')
      const record: StorageRecord = {
        name: 'all', realmName: 'app', uriPattern: '#', schemaId: 'sch1',
        status: StorageStatus.Online, currentPosition: null, lastError: null,
        skippedCount: 0, lastWarning: null, startedAt: Date.now(),
      }
      const schemaJson = { properties: { sid: 'string', realm: 'string' }, primary_key: ['sid'] }
      const projection = new KvProjection(db, record, schemaJson, 'data_all')

      for (const kind of ['join', 'leave']) {
        const applied = await projection.applyEvent({
          eventId: 'seg1a1', realm: 'app', uri: ['$fox', 'session', kind],
          data: { kv: { sid: 's1', realm: 'app' } }, opt: { session: kind, retain: true }, sid: 's1', shard: 0,
        })
        expect(applied).to.equal(null)
      }
      expect(await db.all('SELECT * FROM "data_all"')).to.deep.equal([])
      await db.close()
    })
  })

  describe('ndb exports resolutions to sync (3.1)', () => {
    it('a sync-side subscriber receives ADVANCE_SEGMENT_RESOLVED for every owner', async () => {
      const ndbRouter = new Router()
      ndbRouter.setId('NDB1')
      const ndbSys = await ndbRouter.getRealm('sys')
      const dbFactory = new DbFactory('/tmp/fox-test-dbs/')
      dbFactory.setMainDb(await sqlite.open({ filename: ':memory:', driver: sqlite3.Database }))
      const storage = new EventStorageTask(ndbSys, dbFactory, { shards: [0] }, 'NDB1')

      const syncRouter = new Router()
      const syncSys = await syncRouter.getRealm('sys')
      const received: any[] = []
      await syncSys.buildApi().subscribe(Event.ADVANCE_SEGMENT_RESOLVED, (body: any) => received.push(body))

      await storage.listenStageOne(syncSys.buildApi())
      const ndbApi = ndbSys.buildApi()
      await ndbApi.publish(Event.ADVANCE_SEGMENT_RESOLVED, { advanceOwner: 'E1', advanceStamp: 1, segment: 'seg1' })
      await ndbApi.publish(Event.ADVANCE_SEGMENT_RESOLVED, { advanceOwner: 'E2', advanceStamp: 7, segment: 'seg2' })
      await settle()

      expect(received.map(b => b.advanceOwner + ':' + b.advanceStamp)).to.deep.equal(['E1:1', 'E2:7'])
    })
  })

  describe('sync rebuilds its session set from the entry snapshot (3.3)', () => {
    let entryRouter: Router
    let mill: NetEngineMill
    let appRealm: BaseRealm
    let entryClient: HyperClient
    let syncSys: BaseRealm
    let stageOne: StageOneTask

    beforeEach(async () => {
      setConfigInstance(new Config())
      entryRouter = new Router()
      entryRouter.setId('E1')
      mill = new NetEngineMill(entryRouter, 2)
      entryRouter.createRealm = (): BaseRealm => new BaseRealm(entryRouter, new NetEngine(mill))
      appRealm = await entryRouter.getRealm('app')
      entryClient = entryRouter.findRealm('sys')!.buildApi()

      const syncRouter = new Router()
      syncRouter.setId('SYNC1')
      syncSys = await syncRouter.getRealm('sys')
      stageOne = new StageOneTask(syncSys, 'SYNC1', 2, ['SYNC1', 'SYNC2'])
    })

    // stands in for ADVANCE_SEGMENT_RESOLVED reaching the entry (from ndb) and sync (via 3.1)
    async function resolveOpenSegment (segment: string) {
      const advanceStamp = mill.getRecentAdvanceSegment()
      mill.advance_segment_resolved({ advanceOwner: 'E1', advanceStamp, segment })
      ;(mill as any).curSegment = null
      await syncSys.buildApi().publish(Event.ADVANCE_SEGMENT_RESOLVED, { advanceOwner: 'E1', advanceStamp, segment })
      await new Promise(resolve => setTimeout(resolve, 2)) // the next segment gets a newer stamp
    }

    it('a restarted sync node rebuilds {S1, S2}, and a JOIN racing the snapshot still lands', async () => {
      const s1 = joinClient(appRealm).session().getSid()
      const s2 = joinClient(appRealm).session().getSid()
      await resolveOpenSegment('seg1') // resolved before this sync node was connected
      expect(stageOne.getSessionTracker().getSessionCount()).to.equal(0)

      await stageOne.listenEntry(entryClient, 'E1')
      const s3 = joinClient(appRealm).session().getSid() // JOIN body reaches sync before the snapshot
      await settle()
      expect(await stageOne.refreshSessions(entryClient, 'E1')).to.equal(true)

      const sorted = (sids: string[]) => sids.map(sid => ({ realm: 'app', sid })).sort((a, b) => a.sid < b.sid ? -1 : 1)
      expect(stageOne.getSessionTracker().getSessions('E1')).to.deep.equal(sorted([s1, s2]))
      expect(stageOne.getSessionTracker().getPendingCount('E1')).to.equal(1)

      await resolveOpenSegment('seg2')
      expect(stageOne.getSessionTracker().getSessions('E1')).to.deep.equal(sorted([s1, s2, s3]))
      expect(stageOne.getSessionTracker().getPendingCount()).to.equal(0)
    })

    it('the snapshot replaces a stale set', async () => {
      const tracker = stageOne.getSessionTracker()
      tracker.onSessionEvent('join', { entryId: 'E1', realm: 'app', sid: 'stale', advanceStamp: 1 })
      tracker.onSegmentResolved('E1', 1)
      const s1 = joinClient(appRealm).session().getSid()
      await resolveOpenSegment('seg1')

      await stageOne.listenEntry(entryClient, 'E1')
      await stageOne.refreshSessions(entryClient, 'E1')
      expect(tracker.getSessions('E1')).to.deep.equal([{ realm: 'app', sid: s1 }])
    })

    it('an entry without SESSION_SNAPSHOT keeps the current set, and its link counts as confirmed', async () => {
      const oldEntry = await new Router().getRealm('sys')
      const tracker = stageOne.getSessionTracker()
      tracker.onSessionEvent('join', { entryId: 'E1', realm: 'app', sid: 's1', advanceStamp: 1 })
      tracker.onSegmentResolved('E1', 1)

      stageOne.getLostEntryDetector().linkOpened('E1')
      expect(await stageOne.refreshSessions(oldEntry.buildApi(), 'E1')).to.equal(true)
      expect(tracker.getSessions('E1')).to.deep.equal([{ realm: 'app', sid: 's1' }])
      expect(stageOne.getLostEntryDetector().refusesSynthetic('E1')).to.equal(true)
    })

    it('a resolution landing while the snapshot is in flight is replayed on top of it', () => {
      const tracker = new SyncSessionTracker()
      tracker.beginSnapshot('E1')
      // the entry built its snapshot at resolvedStamp 5; then segment 10 resolved on sync first
      tracker.onSessionEvent('join', { entryId: 'E1', realm: 'app', sid: 'late', advanceStamp: 10 })
      tracker.onSegmentResolved('E1', 10)
      tracker.applySnapshot({ entryId: 'E1', resolvedStamp: 5, sessions: [{ realm: 'app', sid: 'early' }] })
      expect(tracker.getSessions('E1')).to.deep.equal([{ realm: 'app', sid: 'early' }, { realm: 'app', sid: 'late' }])

      // once applied, the log stops: later events are not replayed by an older snapshot
      tracker.applySnapshot({ entryId: 'E1', resolvedStamp: 5, sessions: [] })
      expect(tracker.getSessions('E1')).to.deep.equal([])
    })

    it('a JOIN sent while the link was down, resolving after the snapshot, comes from the snapshot', async () => {
      const s1 = joinClient(appRealm).session().getSid() // body never reaches this sync node
      await settle()
      await stageOne.listenEntry(entryClient, 'E1')
      expect(await stageOne.refreshSessions(entryClient, 'E1')).to.equal(true)
      expect(stageOne.getSessionTracker().getPendingCount('E1')).to.equal(1)

      await resolveOpenSegment('seg1')
      expect(stageOne.getSessionTracker().getSessions('E1')).to.deep.equal([{ realm: 'app', sid: s1 }])
    })

    it('listed events of a segment that already resolved here are applied on top of the snapshot, in stamp order', () => {
      const tracker = new SyncSessionTracker()
      // resolutions of 10 and 11 reached sync before the entry; their bodies never did
      tracker.onSegmentResolved('E1', 10)
      tracker.onSegmentResolved('E1', 11)
      tracker.onSessionEvent('leave', { entryId: 'E1', realm: 'app', sid: 'a', advanceStamp: 11 }) // a late body
      tracker.beginSnapshot('E1')
      tracker.applySnapshot({
        entryId: 'E1', resolvedStamp: 9, sessions: [],
        pending: [
          { kind: 'join', realm: 'app', sid: 'b', advanceStamp: 12 },
          { kind: 'join', realm: 'app', sid: 'a', advanceStamp: 10 },
          { kind: 'join', realm: 'app', sid: 'c', advanceStamp: 10 },
          { kind: 'leave', realm: 'app', sid: 'a', advanceStamp: 11 },
        ],
      })
      expect(tracker.getSessions('E1')).to.deep.equal([{ realm: 'app', sid: 'c' }])
      expect(tracker.getPendingCount('E1')).to.equal(1)
      tracker.onSegmentResolved('E1', 12)
      expect(tracker.getSessions('E1')).to.deep.equal([{ realm: 'app', sid: 'b' }, { realm: 'app', sid: 'c' }])
    })

    it('a listed segment replaces the pending bodies of its stamp, so a body is not counted twice', () => {
      const tracker = new SyncSessionTracker()
      tracker.onSessionEvent('join', { entryId: 'E1', realm: 'app', sid: 'a', advanceStamp: 10 })
      tracker.beginSnapshot('E1')
      tracker.applySnapshot({
        entryId: 'E1', resolvedStamp: 9, sessions: [],
        pending: [{ kind: 'join', realm: 'app', sid: 'a', advanceStamp: 10 }, { kind: 'leave', realm: 'app', sid: 'a', advanceStamp: 10 }],
      })
      expect(tracker.getPendingCount('E1')).to.equal(2)
      tracker.onSegmentResolved('E1', 10)
      expect(tracker.getSessionCount('E1')).to.equal(0)
    })

    it('a body the entry sent after building the snapshot but that arrived first is kept', () => {
      const tracker = new SyncSessionTracker()
      tracker.beginSnapshot('E1')
      // the entry fenced itself after building the snapshot: the LEAVE body overtook the reply
      tracker.onSessionEvent('leave', { entryId: 'E1', realm: 'app', sid: 'c', advanceStamp: 10 })
      tracker.applySnapshot({
        entryId: 'E1', resolvedStamp: 9, sessions: [],
        pending: [{ kind: 'join', realm: 'app', sid: 'c', advanceStamp: 10 }],
      })
      tracker.onSegmentResolved('E1', 10)
      expect(tracker.getSessionCount('E1')).to.equal(0)
    })

    it('a snapshot request that gets no answer fails after the timeout', async () => {
      const silent = await new Router().getRealm('sys')
      await silent.buildApi().register(Event.SESSION_SNAPSHOT, () => new Promise(() => {}))
      const node = new StageOneTask(syncSys, 'SYNC2', 2, ['SYNC1', 'SYNC2'], { snapshotTimeoutMs: 20 })
      node.getLostEntryDetector().linkOpened('E1')
      expect(await node.refreshSessions(silent.buildApi(), 'E1')).to.equal(false)
      expect(node.getLostEntryDetector().refusesSynthetic('E1')).to.equal(false, 'the link is not confirmed')
    })

    it('drops pending bodies of stamps the snapshot covers and keeps newer ones', () => {
      const tracker = new SyncSessionTracker()
      tracker.onSessionEvent('join', { entryId: 'E1', realm: 'app', sid: 'covered', advanceStamp: 4 })
      tracker.onSessionEvent('join', { entryId: 'E1', realm: 'app', sid: 'newer', advanceStamp: 9 })
      tracker.beginSnapshot('E1')
      tracker.applySnapshot({ entryId: 'E1', resolvedStamp: 5, sessions: [] })
      expect(tracker.getPendingCount('E1')).to.equal(1)
      tracker.onSegmentResolved('E1', 9)
      expect(tracker.getSessions('E1')).to.deep.equal([{ realm: 'app', sid: 'newer' }])
    })
  })

  // ─── group 5: sync detects a lost entry ──────────────────────────────────

  class FakeTimers {
    private pending: Map<number, () => void> = new Map()
    private nextId = 1
    set = (callback: () => void, _ms: number) => {
      const id = this.nextId++
      this.pending.set(id, callback)
      return id
    }
    clear = (id: number) => { this.pending.delete(id) }
    count () { return this.pending.size }
    fireAll () {
      const due = Array.from(this.pending.values())
      this.pending.clear()
      due.forEach(callback => callback())
    }
  }

  describe('LostEntryDetector (5.1)', () => {
    let timers: FakeTimers
    let expired: string[]
    let detector: LostEntryDetector

    beforeEach(() => {
      timers = new FakeTimers()
      expired = []
      detector = new LostEntryDetector(1000, entryId => expired.push(entryId), timers)
      detector.linkConfirmed('E1')
    })

    it('a reconnect plus a successful snapshot inside the grace period produces no proposal', () => {
      detector.linkClosed('E1')
      expect(timers.count()).to.equal(1)
      detector.linkOpened('E1')
      expect(timers.count()).to.equal(1, 'the timer runs until the snapshot succeeds')
      detector.linkConfirmed('E1')
      expect(timers.count()).to.equal(0)
      timers.fireAll()
      expect(expired).to.deep.equal([])
      expect(detector.isLost('E1')).to.equal(false)
    })

    it('staying disconnected past the grace period declares the entry lost', () => {
      detector.linkClosed('E1')
      detector.linkClosed('E1') // failed reconnect attempts do not restart the timer
      expect(timers.count()).to.equal(1)
      timers.fireAll()
      expect(expired).to.deep.equal(['E1'])
      expect(detector.isLost('E1')).to.equal(true)

      detector.linkClosed('E1') // already lost: no new timer until rearm
      expect(timers.count()).to.equal(0)
      detector.rearm('E1')
      timers.fireAll()
      expect(expired).to.deep.equal(['E1', 'E1'])
    })

    it('a reconnect without a snapshot yet is not declared lost when the timer fires', () => {
      detector.linkClosed('E1')
      detector.linkOpened('E1')
      timers.fireAll()
      expect(expired).to.deep.equal([])
    })

    it('refuses synthetic votes only while the link is open, confirmed and not lost', () => {
      expect(detector.refusesSynthetic('E1')).to.equal(true)
      expect(detector.refusesSynthetic('E9')).to.equal(false, 'an entry never seen')
      detector.linkClosed('E1')
      expect(detector.refusesSynthetic('E1')).to.equal(false)
      detector.linkOpened('E1')
      expect(detector.refusesSynthetic('E1')).to.equal(false, 'timer still running')
      // the grace period ends while the snapshot is still pending or failed: the link is open
      // but sync does not know the entry's sessions, so it still does not count as seeing it
      timers.fireAll()
      expect(detector.isLost('E1')).to.equal(false)
      expect(detector.refusesSynthetic('E1')).to.equal(false, 'open but never confirmed')
      detector.linkConfirmed('E1')
      expect(detector.refusesSynthetic('E1')).to.equal(true)
    })

    it('grace 0 turns detection off', () => {
      const off = new LostEntryDetector(0, entryId => expired.push(entryId), timers)
      off.linkConfirmed('E1')
      off.linkClosed('E1')
      expect(timers.count()).to.equal(0)
      expect(off.isEnabled()).to.equal(false)
    })
  })

  describe('lost entry: synthetic LEAVE segments across three sync nodes (5.2-5.4)', () => {
    const SYNC_IDS = ['SYNC1', 'SYNC2', 'SYNC3']
    type SyncNode = { id: string, sys: BaseRealm, stage: StageOneTask, timers: FakeTimers }
    let nodes: Record<string, SyncNode>
    let db: sqlite.Database
    let ndbApi: HyperClient
    let resolved: any[]
    let elected: any[]

    beforeEach(async () => {
      setConfigInstance(new Config())
      const ndbRouter = new Router()
      ndbRouter.setId('NDB1')
      const ndbSys = await ndbRouter.getRealm('sys')
      db = await sqlite.open({ filename: ':memory:', driver: sqlite3.Database })
      const dbFactory = new DbFactory('/tmp/fox-test-dbs/')
      dbFactory.setMainDb(db)
      const storage = new EventStorageTask(ndbSys, dbFactory, { shards: [0, 1, 2, 3, 4, 5, 6, 7] }, 'NDB1')
      const stageTwo = new StageTwoTask(ndbSys, 2)
      ndbApi = ndbSys.buildApi()
      resolved = []
      elected = []
      await ndbApi.subscribe(Event.ADVANCE_SEGMENT_RESOLVED, (body: any) => resolved.push(body))
      await ndbApi.subscribe(Event.ELECT_SEGMENT, (body: any) => elected.push(body))

      nodes = {}
      for (const id of SYNC_IDS) {
        const router = new Router()
        router.setId(id)
        const sys = await router.getRealm('sys')
        const timers = new FakeTimers()
        const stage = new StageOneTask(sys, id, 2, SYNC_IDS, { sessionLeaveGraceMs: 1000, timers })
        stage.reconcilePos('PREFIX1:', 0)
        stage.getAdvanceOwnerState('E1').recentAdvanceStamp = 100
        stage.getLostEntryDetector().linkConfirmed('E1')
        nodes[id] = { id, sys, stage, timers }
        stageTwo.listenStageOne(sys.buildApi())
        await storage.listenStageOne(sys.buildApi())
      }
      for (const a of SYNC_IDS) {
        for (const b of SYNC_IDS) {
          if (a !== b) await nodes[a].stage.listenPeerStageOne(nodes[b].sys.buildApi())
        }
      }
    })

    function seedSessions (id: string, sids: string[]) {
      const tracker = nodes[id].stage.getSessionTracker()
      sids.forEach(sid => tracker.onSessionEvent('join', { entryId: 'E1', realm: 'app', sid, advanceStamp: 50 }))
      tracker.onSegmentResolved('E1', 50)
    }

    async function loseEntry (...ids: string[]) {
      for (const id of ids) {
        nodes[id].stage.entryLinkClosed('E1')
        nodes[id].timers.fireAll()
      }
      await settle()
    }

    async function committedSids (): Promise<string[]> {
      const exists = await db.get("SELECT name FROM sqlite_master WHERE name = 'event_history_app'")
      if (!exists) return []
      const rows = await db.all("SELECT msg_body FROM event_history_app WHERE msg_uri = '$fox.session.leave' ORDER BY msg_id")
      return rows.map(r => JSON.parse(r.msg_body).sid)
    }

    it('5.2 two sync nodes compute the same stamp and shard, and their drafts resolve as one segment', async () => {
      SYNC_IDS.forEach(id => seedSessions(id, ['S1', 'S2']))
      await loseEntry('SYNC1', 'SYNC2')

      const p1 = nodes.SYNC1.stage.getSyntheticProposal('E1')!.draft
      const p2 = nodes.SYNC2.stage.getSyntheticProposal('E1')!.draft
      expect([p1.advanceStamp, p1.shardTag]).to.deep.equal([101, syntheticShardTag('E1')])
      expect([p2.advanceStamp, p2.shardTag]).to.deep.equal([101, syntheticShardTag('E1')])

      expect(resolved.filter(r => r.advanceOwner === 'E1')).to.have.lengthOf(1)
      expect(resolved[0].advanceStamp).to.equal(101)
      expect(await committedSids()).to.deep.equal(['S1', 'S2'])
      expect(nodes.SYNC1.stage.getSyntheticProposal('E1')!.committed).to.equal(true)
      // committed LEAVEs leave the session sets on every node, the one still connected included
      SYNC_IDS.forEach(id => expect(nodes[id].stage.getSessionTracker().getSessionCount('E1')).to.equal(0))
      // the connected node refused, so it never drafted the synthetic stamp
      expect(nodes.SYNC3.stage.getRecentAdvanceSegment('E1')).to.equal(100)
      // ...and never counted the lost nodes' votes into an ELECT of its own (D5)
      expect(elected.map(e => e.voter).sort()).to.deep.equal(['SYNC1', 'SYNC2'])
    })

    it('5.3 when only one of three sync nodes loses the entry, no SESSION_LEAVE is committed', async () => {
      SYNC_IDS.forEach(id => seedSessions(id, ['S1']))
      await loseEntry('SYNC1')

      expect(nodes.SYNC1.stage.getSyntheticProposal('E1')!.committed).to.equal(false)
      expect(elected.filter(e => e.advanceOwner === 'E1')).to.deep.equal([], 'no StageOne quorum, so nothing reaches StageTwo')
      expect(resolved).to.deep.equal([])
      expect(await committedSids()).to.deep.equal([])

      // the proposer retries after another grace period, still without a quorum
      expect(nodes.SYNC1.timers.count()).to.equal(1)
      nodes.SYNC1.timers.fireAll()
      await settle()
      expect(await committedSids()).to.deep.equal([])

      // once a second node loses the entry too, the retried proposal commits
      await loseEntry('SYNC2')
      expect(await committedSids()).to.deep.equal(['S1'])
    })

    it('5.3 a node that lost the entry joins a peer proposal at the peer\'s stamp', async () => {
      SYNC_IDS.forEach(id => seedSessions(id, ['S1']))
      nodes.SYNC2.stage.getAdvanceOwnerState('E1').recentAdvanceStamp = 105 // saw a later segment of E1
      await loseEntry('SYNC1')
      expect(nodes.SYNC1.stage.getSyntheticProposal('E1')!.draft.advanceStamp).to.equal(101)

      await loseEntry('SYNC2') // proposes 106; SYNC1 is lost too, so it joins 106
      expect(nodes.SYNC1.stage.getSyntheticProposal('E1')!.draft.advanceStamp).to.equal(106)
      expect(resolved.map(r => r.advanceStamp)).to.deep.equal([106])
      expect(await committedSids()).to.deep.equal(['S1'])
    })

    it('5.3 a restarted proposer whose first draft is stale reaches quorum when it retries with a fresh draft id', async () => {
      // SYNC2 and SYNC3 elected up to PREFIX1:a9 before SYNC1 restarted with a fresh id generator
      for (const id of ['SYNC2', 'SYNC3']) {
        nodes[id].stage.reconcilePos('PREFIX1:', 9)
        nodes[id].stage.setRecentValue('PREFIX1:a9')
      }
      SYNC_IDS.forEach(id => seedSessions(id, ['S1']))
      await loseEntry('SYNC1')
      expect(nodes.SYNC1.stage.getSyntheticProposal('E1')!.draft.draftId.id).to.equal(1)
      await loseEntry('SYNC2')
      expect(resolved).to.deep.equal([], "SYNC1's stale draft is no vote on SYNC2")

      nodes.SYNC1.timers.fireAll() // the retry
      await settle()
      expect(nodes.SYNC1.stage.getSyntheticProposal('E1')!.draft.draftId.id).to.be.greaterThan(10)
      expect(resolved.map(r => r.advanceStamp)).to.deep.equal([101])
      expect(await committedSids()).to.deep.equal(['S1'])
    })

    it('5.4 sessions missing from the committed union are closed by a follow-up segment', async () => {
      seedSessions('SYNC1', ['S1', 'S2'])
      seedSessions('SYNC2', ['S2', 'S3'])

      // SYNC2's bodies for its first proposal reach storage only after that segment commits
      const api2 = (nodes.SYNC2.stage as any).api as HyperClient
      const held: Array<() => void> = []
      const publish = api2.publish.bind(api2)
      ;(api2 as any).publish = (topic: string, body: any, opt: any) => {
        if (topic.startsWith(Event.KEEP_ADVANCE_HISTORY + '.') && body.advanceId.segment === 101) {
          held.push(() => publish(topic, body, opt))
          return Promise.resolve()
        }
        return publish(topic, body, opt)
      }

      await loseEntry('SYNC1', 'SYNC2')
      expect(held.length).to.be.greaterThan(0)
      held.forEach(send => send()) // dropped by storage: the segment already committed
      await settle()

      expect(resolved.map(r => r.advanceStamp)).to.deep.equal([101, 102])
      expect(await committedSids()).to.deep.equal(['S1', 'S2', 'S3'])
      expect(nodes.SYNC2.stage.getSyntheticProposal('E1')!.draft.advanceStamp).to.equal(102)
      expect(nodes.SYNC2.stage.getSessionTracker().getSessionCount('E1')).to.equal(0)
      expect(nodes.SYNC1.stage.getSessionTracker().getSessionCount('E1')).to.equal(0)
    })

    it('a reconnect with a successful snapshot ends the episode', async () => {
      seedSessions('SYNC1', ['S1'])
      await loseEntry('SYNC1')
      expect(nodes.SYNC1.stage.getSyntheticProposal('E1')).to.not.equal(undefined)
      nodes.SYNC1.stage.getLostEntryDetector().linkConfirmed('E1')
      ;(nodes.SYNC1.stage as any).syntheticProposals.delete('E1') // as refreshSessions does
      expect(nodes.SYNC1.stage.getLostEntryDetector().refusesSynthetic('E1')).to.equal(true)
      expect(nodes.SYNC1.timers.count()).to.equal(0)
    })
  })

  // ─── group 6: the entry obeys committed leaves ───────────────────────────

  describe('entry obeys committed leaves (6.1, 6.2)', () => {
    let entryRouter: Router
    let mill: NetEngineMill
    let appRealm: BaseRealm

    beforeEach(async () => {
      setConfigInstance(new Config())
      entryRouter = new Router()
      entryRouter.setId('E1')
      mill = new NetEngineMill(entryRouter, 2)
      entryRouter.createRealm = (): BaseRealm => new BaseRealm(entryRouter, new NetEngine(mill))
      appRealm = await entryRouter.getRealm('app')
    })

    const accept = (syncNodeId: string, lastSeenAdvanceId: number, syntheticResolvedStamp?: number) =>
      mill.event_init_entry_accepted({ syncNodeId, advanceOwner: 'E1', lastSeenAdvanceId, syntheticResolvedStamp }, {})

    const clientSids = () => appRealm.getSessionIds().filter(sid => !appRealm.getSession(sid)!.isInternal())

    it('6.1 a committed synthetic segment reported on re-init closes every client session; the next stamp is above it', async () => {
      const internal = appRealm.api() // internal sessions are never closed
      const c1 = joinClient(appRealm)
      const c2 = joinClient(appRealm)
      expect(clientSids()).to.have.members([c1.session().getSid(), c2.session().getSid()])

      const synthetic = Date.now() + 60000
      accept('SYNC1', synthetic, synthetic)
      await settle()
      expect(clientSids()).to.deep.equal([])
      expect(appRealm.getSession(internal.session().getSid())).to.not.equal(undefined)

      joinClient(appRealm) // a new session opens a new segment
      expect(mill.getRecentAdvanceSegment()).to.be.greaterThan(synthetic)
    })

    it('6.1 an open segment behind the synthetic stamp is discarded: its publishes are rejected, its LEAVEs recorded again above the stamp', async () => {
      const c1 = joinClient(appRealm)
      mill.emitSessionEvent('leave', 'app', 'gone') // a normal leave while partitioned
      const published = c1.publish('app.topic', { n: 1 }, { acknowledge: true })
        .then(() => 'confirmed', () => 'rejected')
      const dead = mill.getSegment()
      expect(dead.size()).to.equal(3)

      const synthetic = Date.now() + 60000
      accept('SYNC1', synthetic, synthetic)
      await settle()
      expect(await published).to.equal('rejected')
      expect(mill.findSegment(dead.getAdvanceStamp())).to.equal(undefined)

      const next = mill.getSegment()
      expect(next.getAdvanceStamp()).to.be.greaterThan(synthetic)
      const leaves = next.getAllActors().map(actor => (actor as SessionEventActor))
        .map(actor => actor.kind + ':' + actor.sid)
      expect(leaves).to.have.members(['leave:gone', 'leave:' + c1.session().getSid()])
    })

    it('6.1 a trimmed segment behind the synthetic stamp is discarded too, so its publishes do not hang', async () => {
      const c1 = joinClient(appRealm)
      const outcome = (p: Promise<any>) => p.then(() => 'confirmed', () => 'rejected')
      const first = outcome(c1.publish('app.topic', { n: 1 }, { acknowledge: true }))
      const trimmed = mill.getSegment()
      mill.event_trim_advance_segment({ advanceOwner: 'E1', advanceStamp: trimmed.getAdvanceStamp() })
      const second = outcome(c1.publish('app.topic', { n: 2 }, { acknowledge: true }))
      const open = mill.getSegment()
      expect(open).to.not.equal(trimmed)

      const synthetic = Date.now() + 60000
      accept('SYNC1', synthetic, synthetic)
      await settle()
      expect(await first).to.equal('rejected')
      expect(await second).to.equal('rejected')
      expect(mill.findSegment(trimmed.getAdvanceStamp())).to.equal(undefined)
      expect(mill.findSegment(open.getAdvanceStamp())).to.equal(undefined)
      expect(mill.getSessionSnapshot().resolvedStamp).to.be.at.least(synthetic, 'no dead segment holds the snapshot back')
    })

    it('a storage node that attaches gets the open segment only if it stores its shard', async () => {
      joinClient(appRealm)
      const open = mill.getSegment()
      const begins: number[] = []
      await entryRouter.findRealm('sys')!.buildApi().subscribe(Event.beginAdvanceSegmentTopic(open.getShardTag()), (body: any) => begins.push(body.advanceStamp))
      mill.resendOpenSegment({ nodeId: 'NDB2', shards: [(open.getShardTag() + 1) % 8] })
      await settle()
      expect(begins).to.deep.equal([])
      mill.resendOpenSegment({ nodeId: 'NDB1', shards: [open.getShardTag()] })
      mill.resendOpenSegment({ nodeId: 'NDB0' }) // an older storage node does not say
      await settle()
      expect(begins).to.deep.equal([open.getAdvanceStamp(), open.getAdvanceStamp()])
    })

    it('6.1 an open segment above the synthetic stamp is kept and takes the fencing LEAVEs', async () => {
      joinClient(appRealm)
      const open = mill.getSegment()
      accept('SYNC1', 500, 500)
      await settle()
      expect(mill.getSegment()).to.equal(open)
      expect(open.getAllActors().map(actor => (actor as SessionEventActor).kind)).to.deep.equal(['join', 'leave'])
      expect(clientSids()).to.deep.equal([])
    })

    it('6.1 the same synthetic stamp fences only once, so sessions that joined after it stay', async () => {
      accept('SYNC1', 500, 500)
      const c1 = joinClient(appRealm)
      accept('SYNC2', 500, 500) // another sync node reconnects and reports the same segment
      await settle()
      expect(clientSids()).to.deep.equal([c1.session().getSid()])
    })

    it('6.1 a drafted but unresolved synthetic stamp (lastSeenAdvanceId only) does not fence', async () => {
      const c1 = joinClient(appRealm)
      accept('SYNC1', Date.now() + 60000)
      accept('SYNC2', 0)
      await settle()
      expect(clientSids()).to.deep.equal([c1.session().getSid()])
    })

    const committedLeave = (entryId: string, sid: string, eventId = 'seg9a1') => ({
      advanceOwner: entryId, advanceStamp: 9, segment: 'seg9', origin: 'NDB1',
      events: [{ eventId, realm: 'app', uri: ['$fox', 'session', 'leave'], data: { entryId, realm: 'app', sid },
        opt: { session: 'leave', synthetic: true }, sid, shard: 0 }],
    })

    it('6.2 a committed SESSION_LEAVE for a still-connected session disconnects it', async () => {
      const c1 = joinClient(appRealm)
      const c2 = joinClient(appRealm)
      mill.dispatchLiveEvents(committedLeave('E1', c1.session().getSid()))
      await settle()
      expect(clientSids()).to.deep.equal([c2.session().getSid()])
    })

    it('6.2 LEAVEs for unknown sids or for another entry are ignored', async () => {
      const c1 = joinClient(appRealm)
      mill.dispatchLiveEvents(committedLeave('E1', 'unknown-sid', 'seg9a1'))
      mill.dispatchLiveEvents(committedLeave('E2', c1.session().getSid(), 'seg9a2'))
      await settle()
      expect(clientSids()).to.deep.equal([c1.session().getSid()])
    })

    it('6.2 the transport closes the client connection of a disconnected session', async () => {
      const server = listenHyperNetServer(new FoxGate(entryRouter), { port: 0, host: '127.0.0.1' })
      await once(server, 'listening')
      const port = (server.address() as net.AddressInfo).port
      const client = new HyperNetClient({ host: '127.0.0.1', port, maxReconnectAttempts: 0 })
      const closed = new Promise<void>(resolve => client.onclose(resolve))
      await client.connect()
      await client.login({ realm: 'app' })
      const [sid] = clientSids()
      expect(sid).to.be.a('string')

      mill.dispatchLiveEvents(committedLeave('E1', sid))
      await closed
      await settle()
      expect(clientSids()).to.deep.equal([])
      server.close()
    })
  })

  describe('sync reports only committed synthetic segments on re-init (6.1)', () => {
    it('INIT_ENTRY_ACCEPTED carries syntheticResolvedStamp once a synthetic segment for the entry committed', async () => {
      const syncSys = await new Router().getRealm('sys')
      const stage = new StageOneTask(syncSys, 'SYNC1', 2, ['SYNC1', 'SYNC2'])
      stage.getAdvanceOwnerState('E1').recentAdvanceStamp = 101 // drafted, never resolved
      const entrySys = await new Router().getRealm('sys')
      const accepted: any[] = []
      await entrySys.buildApi().subscribe(Event.INIT_ENTRY_ACCEPTED + '.E1', (body: any) => accepted.push(body))

      await stage.listenEntry(entrySys.buildApi(), 'E1')
      await syncSys.buildApi().publish(Event.SYNTHETIC_SEGMENT_COMMITTED, {
        advanceOwner: 'E1', advanceStamp: 101, segment: 'seg101', origin: 'NDB1', events: [],
      })
      await stage.listenEntry(entrySys.buildApi(), 'E1')
      await settle()

      expect(accepted).to.have.lengthOf(2)
      expect(accepted[0]).to.deep.equal({ syncNodeId: 'SYNC1', advanceOwner: 'E1', lastSeenAdvanceId: 101 })
      expect(accepted[1].syntheticResolvedStamp).to.equal(101)
    })
  })
})
