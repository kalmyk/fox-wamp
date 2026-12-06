import { once } from 'node:events'

import * as chai from 'chai'; const { expect } = chai

import sqlite3 from 'sqlite3'
import * as sqlite from 'sqlite'

import { Router } from '../lib/router'
import { BaseRealm } from '../lib/realm'
import { HyperClient } from '../lib/hyper/client'
import { MemServer } from '../lib/hyper/mem_transport'
import { FoxGate } from '../lib/hyper/gate'
import { DbFactory } from '../lib/sqlite/dbfactory'
import { EventStorageTask, SEGMENT_COMMITTED } from '../lib/masterfree/storage'
import { NetEngine, NetEngineMill } from '../lib/masterfree/netengine'
import { NetSubStatusFactory, SharedSegmentBuffer, SeenEventWindow } from '../lib/masterfree/net_sub'
import { Event, BODY_KEEP_ADVANCE_HISTORY, BODY_ADVANCE_SEGMENT_RESOLVED, HistoryEvent, HistoryFetchProgress } from '../lib/masterfree/hyper.h'
import { errorCodes, RealmError } from '../lib/realm_error'

async function commitSegment (
  api: HyperClient,
  dbFactory: DbFactory,
  opts: {
    shard: number
    realm: string
    advanceOwner: string
    advanceStamp: number
    segment: string
    events: Array<{ uri: string[], data: any, opt?: any }>
  }
): Promise<void> {
  for (let i = 0; i < opts.events.length; i++) {
    const e = opts.events[i]
    const kah: BODY_KEEP_ADVANCE_HISTORY = {
      advanceOwner: opts.advanceOwner,
      advanceId: { segment: opts.advanceStamp, offset: i + 1 },
      shard: opts.shard,
      realm: opts.realm,
      data: e.data,
      uri: e.uri,
      opt: e.opt || {},
      sid: 'session1'
    }
    await api.publish(Event.keepAdvanceHistoryTopic(opts.shard), kah, { exclude_me: false })
  }
  const committed = once(dbFactory, SEGMENT_COMMITTED)
  const asr: BODY_ADVANCE_SEGMENT_RESOLVED = {
    advanceOwner: opts.advanceOwner,
    advanceStamp: opts.advanceStamp,
    segment: opts.segment
  }
  await api.publish(Event.ADVANCE_SEGMENT_RESOLVED, asr, { exclude_me: false })
  await committed
}

function mkEvent (eventId: string, shardTag: number, uri: string[] = ['t']): HistoryEvent {
  return { eventId, shardTag, uri, data: eventId, opt: {} }
}

class FakeSysApi {
  calls = new Map<string, { progress: (p: any) => void, resolve: (v: any) => void, reject: (e: any) => void }>()

  callrpc (uri: string, _data: any, opt: any): Promise<any> {
    return new Promise((resolve, reject) => {
      this.calls.set(uri, { progress: opt.progress, resolve, reject })
    })
  }
}

describe('68.net_subscription', function () {

  // ─── fox.storage.history.fetch.<shardTag> RPC ────────────────────────────

  describe('fox.storage.history.fetch.<shardTag> RPC', () => {
    let router: Router
    let sysRealm: BaseRealm
    let dbFactory: DbFactory
    let db: sqlite.Database
    let api: HyperClient

    beforeEach(async () => {
      db = await sqlite.open({ filename: ':memory:', driver: sqlite3.Database })
      dbFactory = new DbFactory('/tmp/fox-test-dbs/')
      dbFactory.setMainDb(db)
      router = new Router()
      router.setId('NDB1')
      sysRealm = await router.getRealm('sys')
      new EventStorageTask(sysRealm, dbFactory, { shards: [0, 1] }, router.getId())
      api = sysRealm.buildApi()
    })

    it('7.1 returns only the registered shard events, in event_id ASC order', async () => {
      await commitSegment(api, dbFactory, {
        shard: 0, realm: 'myapp', advanceOwner: 'e1', advanceStamp: 1, segment: 'seg1',
        events: [{ uri: ['a'], data: { kv: 'd1' } }, { uri: ['b'], data: { kv: 'd2' } }]
      })
      await commitSegment(api, dbFactory, {
        shard: 1, realm: 'myapp', advanceOwner: 'e1', advanceStamp: 2, segment: 'seg2',
        events: [{ uri: ['c'], data: { kv: 'd3' } }]
      })

      const progresses: HistoryFetchProgress[] = []
      const result = await api.callrpc(Event.historyFetchTopic(0), { realm: 'myapp', afterEventId: null }, {
        progress: (p: HistoryFetchProgress) => progresses.push(p)
      })

      expect(result).to.deep.equal({ done: true })
      const events = progresses.flatMap(p => p.events)
      expect(events.map(e => e.eventId)).to.deep.equal(['seg1a1', 'seg1a2'])
      expect(events.every(e => e.shardTag === 0)).to.be.true
    })

    it('7.2 afterEventId cursor returns only events after the cursor', async () => {
      await commitSegment(api, dbFactory, {
        shard: 0, realm: 'myapp', advanceOwner: 'e1', advanceStamp: 1, segment: 'seg1',
        events: [{ uri: ['a'], data: { kv: 'd1' } }, { uri: ['a'], data: { kv: 'd2' } }]
      })

      const progresses: HistoryFetchProgress[] = []
      await api.callrpc(Event.historyFetchTopic(0), { realm: 'myapp', afterEventId: 'seg1a1' }, {
        progress: (p: HistoryFetchProgress) => progresses.push(p)
      })

      const events = progresses.flatMap(p => p.events)
      expect(events.map(e => e.eventId)).to.deep.equal(['seg1a2'])
    })

    // live-dispatch-eventid-ordering 3.1: optional inclusive upper bound on eventId
    it('7.4 untilEventId is an inclusive upper bound on eventId', async () => {
      await commitSegment(api, dbFactory, {
        shard: 0, realm: 'myapp', advanceOwner: 'e1', advanceStamp: 1, segment: 'seg1',
        events: [{ uri: ['a'], data: { kv: 'd1' } }, { uri: ['a'], data: { kv: 'd2' } }, { uri: ['a'], data: { kv: 'd3' } }]
      })
      await commitSegment(api, dbFactory, {
        shard: 0, realm: 'myapp', advanceOwner: 'e1', advanceStamp: 2, segment: 'seg2',
        events: [{ uri: ['a'], data: { kv: 'd4' } }]
      })

      const fetchIds = async (req: any): Promise<string[]> => {
        const progresses: HistoryFetchProgress[] = []
        await api.callrpc(Event.historyFetchTopic(0), { realm: 'myapp', ...req }, {
          progress: (p: HistoryFetchProgress) => progresses.push(p)
        })
        return progresses.flatMap(p => p.events).map(e => e.eventId)
      }

      expect(await fetchIds({ afterEventId: null, untilEventId: 'seg1a2' })).to.deep.equal(['seg1a1', 'seg1a2'])
      expect(await fetchIds({ afterEventId: 'seg1a1', untilEventId: 'seg1a2' })).to.deep.equal(['seg1a2'])
      // a bound in the middle of nowhere still cuts cleanly between segments
      expect(await fetchIds({ afterEventId: null, untilEventId: 'seg1a3' })).to.deep.equal(['seg1a1', 'seg1a2', 'seg1a3'])
      expect(await fetchIds({ afterEventId: 'seg1a3', untilEventId: 'seg1a3' })).to.deep.equal([])
    })

    it('7.5 an absent or null untilEventId behaves exactly like the unbounded request', async () => {
      await commitSegment(api, dbFactory, {
        shard: 0, realm: 'myapp', advanceOwner: 'e1', advanceStamp: 1, segment: 'seg1',
        events: [{ uri: ['a'], data: { kv: 'd1' } }, { uri: ['a'], data: { kv: 'd2' } }]
      })

      const fetchIds = async (req: any): Promise<string[]> => {
        const progresses: HistoryFetchProgress[] = []
        await api.callrpc(Event.historyFetchTopic(0), { realm: 'myapp', ...req }, {
          progress: (p: HistoryFetchProgress) => progresses.push(p)
        })
        return progresses.flatMap(p => p.events).map(e => e.eventId)
      }

      const unbounded = await fetchIds({ afterEventId: null })
      expect(unbounded).to.deep.equal(['seg1a1', 'seg1a2'])
      expect(await fetchIds({ afterEventId: null, untilEventId: null })).to.deep.equal(unbounded)
      expect(await fetchIds({ afterEventId: null, untilEventId: undefined })).to.deep.equal(unbounded)
    })

    it('7.3 unknown realm returns { done: true } immediately, no progress calls', async () => {
      const progresses: HistoryFetchProgress[] = []
      const result = await api.callrpc(Event.historyFetchTopic(0), { realm: 'unknown', afterEventId: null }, {
        progress: (p: HistoryFetchProgress) => progresses.push(p)
      })
      expect(result).to.deep.equal({ done: true })
      expect(progresses).to.deep.equal([])
    })
  })

  // ─── NetSubStatusFactory ───────────────────────────────────────────────────

  describe('NetSubStatusFactory', () => {
    it('7.4 hasStorageNodes() becomes true after STORAGE_NODE_CONNECTED', async () => {
      const router = new Router()
      router.setId('E1')
      const sysRealm = await router.getRealm('sys')
      const sysApi = sysRealm.buildApi()
      const factory = new NetSubStatusFactory(sysApi)

      expect(factory.hasStorageNodes()).to.be.false

      await sysApi.publish(Event.STORAGE_NODE_CONNECTED, { nodeId: 'NDB1' }, { exclude_me: false })

      expect(factory.hasStorageNodes()).to.be.true
    })
  })

  // ─── SharedSegmentBuffer (unit-level, fake sysApi) ─────────────────────────

  describe('SharedSegmentBuffer', () => {
    it('7.5 merges events from two shards’ concurrent calls in event_id ASC order', async () => {
      const fake = new FakeSysApi()
      const buffer = new SharedSegmentBuffer()
      buffer.ensureLoading(fake as unknown as HyperClient, 'myapp', null)

      const call0 = fake.calls.get(Event.historyFetchTopic(0))!
      const call4 = fake.calls.get(Event.historyFetchTopic(4))!

      call0.progress({ events: [mkEvent('EVT_10', 0), mkEvent('EVT_20', 0)], lastEventId: 'EVT_20' })
      call4.progress({ events: [mkEvent('EVT_15', 4), mkEvent('EVT_25', 4)], lastEventId: 'EVT_25' })

      for (const [, call] of fake.calls) {
        call.resolve({ done: true })
      }

      const collected: string[] = []
      await buffer.drainUntil(null, ['t'], cmd => collected.push(cmd.qid))
      expect(collected).to.deep.equal(['EVT_10', 'EVT_15', 'EVT_20', 'EVT_25'])
    })

    it('7.10 all shards failing with ERROR_NO_SUCH_PROCEDURE still resolves (no hang, zero events)', async () => {
      const fake = new FakeSysApi()
      const buffer = new SharedSegmentBuffer()
      buffer.ensureLoading(fake as unknown as HyperClient, 'myapp', null)

      for (const [, call] of fake.calls) {
        call.reject(new RealmError('id', errorCodes.ERROR_NO_SUCH_PROCEDURE, 'no callee registered'))
      }

      const collected: any[] = []
      await buffer.drainUntil(null, ['t'], cmd => collected.push(cmd))
      expect(collected).to.deep.equal([])
    })

    it('7.11 a retried shard call re-delivering the same event id is deduplicated', async () => {
      const fake = new FakeSysApi()
      const buffer = new SharedSegmentBuffer()
      buffer.ensureLoading(fake as unknown as HyperClient, 'myapp', null)

      const call0 = fake.calls.get(Event.historyFetchTopic(0))!
      call0.progress({ events: [mkEvent('EVT_10', 0)], lastEventId: 'EVT_10' })
      call0.progress({ events: [mkEvent('EVT_10', 0)], lastEventId: 'EVT_10' })

      for (const [, call] of fake.calls) {
        call.resolve({ done: true })
      }

      const collected: string[] = []
      await buffer.drainUntil(null, ['t'], cmd => collected.push(cmd.qid))
      expect(collected).to.deep.equal(['EVT_10'])
    })
  })

  // ─── Integration: single-router entry + storage ────────────────────────────

  describe('single-router entry/storage integration', () => {
    let router: Router
    let dbFactory: DbFactory
    let db: sqlite.Database
    let netEngineMill: NetEngineMill
    let netRealm: BaseRealm
    let netApi: HyperClient
    let sysRealm: BaseRealm
    let storage: EventStorageTask

    beforeEach(async () => {
      db = await sqlite.open({ filename: ':memory:', driver: sqlite3.Database })
      dbFactory = new DbFactory('/tmp/fox-test-dbs/')
      dbFactory.setMainDb(db)
      router = new Router()
      router.setId('E1')
      netEngineMill = new NetEngineMill(router, 1)
      netRealm = new BaseRealm(router, new NetEngine(netEngineMill))
      router.initRealm('testnet', netRealm)
      netApi = netRealm.api()
      sysRealm = await router.getRealm('sys')
      storage = new EventStorageTask(sysRealm, dbFactory, { shards: [0] }, 'NDB1')
    })

    it('7.6 subscribe with after replays remaining committed history in order', async () => {
      const commitApi = sysRealm.buildApi()
      await commitSegment(commitApi, dbFactory, {
        shard: 0, realm: 'testnet', advanceOwner: 'e1', advanceStamp: 1, segment: 'seg1',
        events: [
          { uri: ['topicA'], data: { kv: 'd1' } },
          { uri: ['topicA'], data: { kv: 'd2' } },
          { uri: ['topicA'], data: { kv: 'd3' } }
        ]
      })

      const received: any[] = []
      await netApi.subscribe('topicA', (data: any) => {
        received.push(data)
      }, { after: 'seg1a1' })

      await new Promise(resolve => setTimeout(resolve, 20))
      expect(received).to.deep.equal(['d2', 'd3'])
    })

    it('7.7 two subscribers on the same realm share one fetch pass per shard', async () => {
      const commitApi = sysRealm.buildApi()
      await commitSegment(commitApi, dbFactory, {
        shard: 0, realm: 'testnet', advanceOwner: 'e1', advanceStamp: 1, segment: 'seg1',
        events: [{ uri: ['topicA'], data: { kv: 'd1' } }]
      })

      let callCount = 0
      const originalHandle = storage.handleHistoryFetch.bind(storage)
      ;(storage as any).handleHistoryFetch = (shard: number, req: any, opt: any) => {
        callCount++
        return originalHandle(shard, req, opt)
      }

      const netEngine = netRealm.getEngine() as NetEngine
      const rows1: any[] = []
      const rows2: any[] = []
      await Promise.all([
        netEngine.getHistoryAfter('', ['topicA'], (cmd: any) => rows1.push(cmd)),
        netEngine.getHistoryAfter('', ['topicA'], (cmd: any) => rows2.push(cmd))
      ])

      expect(callCount).to.equal(1)
    })
  })

  // ─── Shard replication: multiple registrants for the same shard ───────────

  describe('shard replication', () => {
    it('7.8 two storage nodes replicating shard 0 both register; a call is served by exactly one, no duplicate events', async () => {
      const db1 = await sqlite.open({ filename: ':memory:', driver: sqlite3.Database })
      const db2 = await sqlite.open({ filename: ':memory:', driver: sqlite3.Database })
      const dbFactory1 = new DbFactory('/tmp/fox-test-dbs/'); dbFactory1.setMainDb(db1)
      const dbFactory2 = new DbFactory('/tmp/fox-test-dbs/'); dbFactory2.setMainDb(db2)

      const router = new Router()
      router.setId('NDB_cluster')
      const sysRealm = await router.getRealm('sys')
      const api = sysRealm.buildApi()

      new EventStorageTask(sysRealm, dbFactory1, { shards: [0] }, 'A')
      new EventStorageTask(sysRealm, dbFactory2, { shards: [0] }, 'B')

      // Both registrants receive the same broadcast commit stream and independently
      // commit the same event to their own DB — this is how replication actually
      // happens in this architecture (fan-out pub/sub), not something the RPC layer does.
      await commitSegment(api, dbFactory1, {
        shard: 0, realm: 'myapp', advanceOwner: 'e1', advanceStamp: 1, segment: 'seg1',
        events: [{ uri: ['t'], data: { kv: 'd1' } }]
      })

      const progresses: HistoryFetchProgress[] = []
      const result = await api.callrpc(Event.historyFetchTopic(0), { realm: 'myapp', afterEventId: null }, {
        progress: (p: HistoryFetchProgress) => progresses.push(p)
      })

      expect(result).to.deep.equal({ done: true })
      const events = progresses.flatMap(p => p.events)
      expect(events.map(e => e.eventId)).to.deep.equal(['seg1a1'])
    })
  })

  // ─── Cross-router bridging ──────────────────────────────────────────────

  describe('genuinely separate storage and entry routers', () => {
    it('7.9 entry receives STORAGE_NODE_CONNECTED and can call the per-shard RPC bridged via listenEntry', async () => {
      const db = await sqlite.open({ filename: ':memory:', driver: sqlite3.Database })
      const dbFactory = new DbFactory('/tmp/fox-test-dbs/')
      dbFactory.setMainDb(db)

      const storageRouter = new Router()
      storageRouter.setId('NDB1')
      const storageSysRealm = await storageRouter.getRealm('sys')
      const storage = new EventStorageTask(storageSysRealm, dbFactory, { shards: [0] }, 'NDB1')

      const entryRouter = new Router()
      entryRouter.setId('E1')
      const netEngineMill = new NetEngineMill(entryRouter, 1)
      const entrySysRealm = await entryRouter.getRealm('sys')

      const entryMemServer = new MemServer(new FoxGate(entryRouter))
      const clientIntoEntry = entryMemServer.createClient(entrySysRealm)

      await storage.listenEntry(clientIntoEntry, 'E1')
      await new Promise(resolve => setTimeout(resolve, 20))

      expect(netEngineMill.getNetSubStatusFactory().hasStorageNodes()).to.be.true

      const storageApi = storageSysRealm.buildApi()
      await commitSegment(storageApi, dbFactory, {
        shard: 0, realm: 'myapp', advanceOwner: 'e1', advanceStamp: 1, segment: 'seg1',
        events: [{ uri: ['t'], data: { kv: 'd1' } }]
      })

      const progresses: HistoryFetchProgress[] = []
      const result = await netEngineMill.getSysApi().callrpc(Event.historyFetchTopic(0), { realm: 'myapp', afterEventId: null }, {
        progress: (p: HistoryFetchProgress) => progresses.push(p)
      })

      expect(result).to.deep.equal({ done: true })
      expect(progresses.flatMap(p => p.events).map(e => e.eventId)).to.deep.equal(['seg1a1'])
    })

    it('2.7 the per-shard RPC registered through the storage session goes away when that session closes', async () => {
      const db = await sqlite.open({ filename: ':memory:', driver: sqlite3.Database })
      const dbFactory = new DbFactory('/tmp/fox-test-dbs/')
      dbFactory.setMainDb(db)

      const storageRouter = new Router()
      storageRouter.setId('NDB1')
      const storage = new EventStorageTask(await storageRouter.getRealm('sys'), dbFactory, { shards: [0] }, 'NDB1')

      const entryRouter = new Router()
      entryRouter.setId('E1')
      const netEngineMill = new NetEngineMill(entryRouter, 1)
      const entrySysRealm = await entryRouter.getRealm('sys')
      const clientIntoEntry = new MemServer(new FoxGate(entryRouter)).createClient(entrySysRealm)

      await storage.listenEntry(clientIntoEntry, 'E1')
      const fetch = () => netEngineMill.getSysApi().callrpc(Event.historyFetchTopic(0), { realm: 'myapp', afterEventId: null })
      expect(await fetch()).to.deep.equal({ done: true })

      // the storage node's link to the entry drops
      entryRouter.removeSession(clientIntoEntry.session())
      await new Promise(resolve => setTimeout(resolve, 20))

      const err = await fetch().then(() => null, (e: any) => e)
      expect(err, 'no registration is left behind').to.not.equal(null)
      expect(err.code).to.equal(errorCodes.ERROR_NO_SUCH_PROCEDURE)
    })
  })

  // ─── Regression: zero storage nodes connected anywhere ─────────────────────

  describe('zero storage nodes regression', () => {
    it('7.10 getHistoryAfter resolves (does not hang) when no shard RPCs are registered anywhere', async () => {
      const router = new Router()
      router.setId('E1')
      const netEngineMill = new NetEngineMill(router, 1)
      const netRealm = new BaseRealm(router, new NetEngine(netEngineMill))
      router.initRealm('testnet', netRealm)

      const netEngine = netRealm.getEngine() as NetEngine
      const rows: any[] = []
      await netEngine.getHistoryAfter('', ['topicA'], (cmd: any) => rows.push(cmd))
      expect(rows).to.deep.equal([])
    })
  })

  // ─── Live dispatch (net-live-dispatch) ─────────────────────────────────────

  describe('live dispatch', () => {
    let router: Router
    let dbFactory: DbFactory
    let db: sqlite.Database
    let netEngineMill: NetEngineMill
    let netRealm: BaseRealm
    let netApi: HyperClient
    let sysRealm: BaseRealm
    let storage: EventStorageTask

    beforeEach(async () => {
      db = await sqlite.open({ filename: ':memory:', driver: sqlite3.Database })
      dbFactory = new DbFactory('/tmp/fox-test-dbs/')
      dbFactory.setMainDb(db)
      router = new Router()
      router.setId('E1')
      netEngineMill = new NetEngineMill(router, 1)
      netRealm = new BaseRealm(router, new NetEngine(netEngineMill))
      router.initRealm('testnet', netRealm)
      netApi = netRealm.api()
      sysRealm = await router.getRealm('sys')
      storage = new EventStorageTask(sysRealm, dbFactory, { shards: [0] }, 'NDB1')
    })

    it('11.3 a plain subscribe (no after) receives an event published after the subscription — regression for the original bug', async () => {
      const received: any[] = []
      await netApi.subscribe('topicA', (data: any) => {
        received.push(data)
      })

      const commitApi = sysRealm.buildApi()
      await commitSegment(commitApi, dbFactory, {
        shard: 0, realm: 'testnet', advanceOwner: 'e1', advanceStamp: 1, segment: 'seg1',
        events: [{ uri: ['topicA'], data: { kv: 'd1' } }]
      })

      await new Promise(resolve => setTimeout(resolve, 20))
      expect(received).to.deep.equal(['d1'])
    })

    it('11.1/11.2 dispatches exactly one Event.SEGMENT_COMMITTED broadcast per commit, none for a no-data commit', async () => {
      const dispatches: any[] = []
      sysRealm.buildApi().subscribe(Event.SEGMENT_COMMITTED, (body: any) => dispatches.push(body))

      const commitApi = sysRealm.buildApi()
      await commitSegment(commitApi, dbFactory, {
        shard: 0, realm: 'testnet', advanceOwner: 'e1', advanceStamp: 1, segment: 'seg1',
        events: [{ uri: ['topicA'], data: { kv: 'd1' } }, { uri: ['topicA'], data: { kv: 'd2' } }]
      })
      expect(dispatches.length).to.equal(1)
      expect(dispatches[0].events.every((e: any) => e.realm === 'testnet')).to.be.true
      expect(dispatches[0].events.map((e: any) => e.eventId)).to.deep.equal(['seg1a1', 'seg1a2'])

      // A second EventStorageTask sharing this realm but not owning shard 0 (its own separate
      // db — a shared dbFactory here would make the two nodes' SEGMENT_COMMITTED emissions
      // indistinguishable to commitSegment's `once()` wait) sees the same ADVANCE_SEGMENT_RESOLVED,
      // produces zero committed events, and must dispatch nothing.
      const dbFactory2 = new DbFactory('/tmp/fox-test-dbs/')
      dbFactory2.setMainDb(await sqlite.open({ filename: ':memory:', driver: sqlite3.Database }))
      new EventStorageTask(sysRealm, dbFactory2, { shards: [7] }, 'NDB2')
      dispatches.length = 0
      await commitSegment(commitApi, dbFactory, {
        shard: 0, realm: 'testnet', advanceOwner: 'e1', advanceStamp: 2, segment: 'seg2',
        events: [{ uri: ['topicA'], data: { kv: 'd3' } }]
      })
      // only the shard-0 owner (the original `storage`) produced a dispatch; NDB2 produced none
      expect(dispatches.length).to.equal(1)
    })

    // live-dispatch-eventid-ordering 3.2: the marker identifies the node that emitted it
    it('11.8 the SEGMENT_COMMITTED broadcast carries the emitting storage node id as origin', async () => {
      const dispatches: any[] = []
      sysRealm.buildApi().subscribe(Event.SEGMENT_COMMITTED, (body: any) => dispatches.push(body))

      const localCommits: any[] = []
      dbFactory.on(SEGMENT_COMMITTED, (body: any) => localCommits.push(body))

      await commitSegment(sysRealm.buildApi(), dbFactory, {
        shard: 0, realm: 'testnet', advanceOwner: 'e1', advanceStamp: 1, segment: 'seg1',
        events: [{ uri: ['topicA'], data: { kv: 'd1' } }]
      })

      expect(dispatches.length).to.equal(1)
      expect(dispatches[0].origin).to.equal('NDB1')
      // origin is the emitting node, not the entry that originated the segment
      expect(dispatches[0].advanceOwner).to.equal('e1')
      // the in-process emitter (ProjectionListener's feed) carries the same field
      expect(localCommits[0].origin).to.equal('NDB1')
    })

    it('11.4 a shard replicated across two storage nodes dispatches the same event twice; the entry delivers it once (dedup)', async () => {
      const dbFactory2 = new DbFactory('/tmp/fox-test-dbs/')
      dbFactory2.setMainDb(await sqlite.open({ filename: ':memory:', driver: sqlite3.Database }))
      // Second storage node replicating shard 0, sharing the same sys realm as `storage` and
      // the same entry — mirrors how replication actually happens in this architecture (fan-out
      // pub/sub to every node owning a shard), same setup as test 7.8.
      new EventStorageTask(sysRealm, dbFactory2, { shards: [0] }, 'NDB2')

      const received: any[] = []
      await netApi.subscribe('topicA', (data: any) => received.push(data))

      const commitApi = sysRealm.buildApi()
      await commitSegment(commitApi, dbFactory, {
        shard: 0, realm: 'testnet', advanceOwner: 'e1', advanceStamp: 1, segment: 'seg1',
        events: [{ uri: ['topicA'], data: { kv: 'd1' } }]
      })

      await new Promise(resolve => setTimeout(resolve, 20))
      expect(received).to.deep.equal(['d1'])
    })

    it('11.6 Event.SEGMENT_COMMITTED for a realm with no local sessions is a silent no-op', async () => {
      const commitApi = sysRealm.buildApi()
      await commitSegment(commitApi, dbFactory, {
        shard: 0, realm: 'nobody_home', advanceOwner: 'e1', advanceStamp: 1, segment: 'seg1',
        events: [{ uri: ['topicA'], data: { kv: 'd1' } }]
      })
      // no throw, no crash — nothing to assert beyond "the process is still alive"
    })

    it('11.5 after catch-up finds nothing left to replay, a subsequent live commit is still delivered', async () => {
      const commitApi = sysRealm.buildApi()
      await commitSegment(commitApi, dbFactory, {
        shard: 0, realm: 'testnet', advanceOwner: 'e1', advanceStamp: 1, segment: 'seg1',
        events: [{ uri: ['topicA'], data: { kv: 'd1' } }]
      })

      const received: any[] = []
      // after: 'seg1a1' — catch-up has nothing to replay (seg1a1 is the only, and excluded,
      // event); before this change, that meant traceStarted=true and then live delivery never
      // happened at all. Awaiting the subscribe lets replay (confirmed empty) settle first.
      await netApi.subscribe('topicA', (data: any) => received.push(data), { after: 'seg1a1' })
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(received).to.deep.equal([])

      await commitSegment(commitApi, dbFactory, {
        shard: 0, realm: 'testnet', advanceOwner: 'e1', advanceStamp: 2, segment: 'seg2',
        events: [{ uri: ['topicA'], data: { kv: 'd2' } }]
      })
      await new Promise(resolve => setTimeout(resolve, 20))
      expect(received).to.deep.equal(['d2'])
    })
  })

  describe('SeenEventWindow', () => {
    it('11.7 evicts the oldest entry once capacity is exceeded', () => {
      const window = new SeenEventWindow(3)
      expect(window.addIfNew('a')).to.be.true
      expect(window.addIfNew('b')).to.be.true
      expect(window.addIfNew('c')).to.be.true
      expect(window.addIfNew('d')).to.be.true // evicts 'a'

      expect(window.addIfNew('a')).to.be.true // 'a' was evicted, treated as new again
      expect(window.addIfNew('d')).to.be.false // 'd' still within window
    })
  })

})
