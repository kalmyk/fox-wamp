import * as chai from 'chai'; const { expect } = chai;
import spies from 'chai-spies'
chai.use(spies)

import { Router } from '../lib/router'
import { NetEngine, NetEngineMill, INIT_ADVANCE_SEGMENTS_COMPLETED } from '../lib/masterfree/netengine'
import { BaseRealm } from '../lib/realm'
import { Config, setConfigInstance } from '../lib/masterfree/config'
import { Event } from '../lib/masterfree/hyper.h'
import { HyperClient } from '../lib/hyper/client'
import { StageOneTask } from '../lib/masterfree/synchronizer'
import { SharedSegmentBuffer } from '../lib/masterfree/net_sub'
import { joinClient } from './helpers/client_session'

describe('61.net-entry', function () {
  let
    nextSysPromise: Array<(value: any) => void>,
    sysRealm: BaseRealm,
    netRealm: BaseRealm,
    router: Router,
    netEngineMill: NetEngineMill,
    sysApi: HyperClient,
    sysStack: any[],
    netApi: HyperClient

  function getSysPackage(): Promise<any> {
    return new Promise((resolve) => {
      nextSysPromise.push(resolve)
    })
  }

  beforeEach(async () => {
    setConfigInstance(new Config())

    nextSysPromise = []
    router = new Router()
    router.setId('E1')
    netEngineMill = new NetEngineMill(router, 2)

    netRealm = new BaseRealm(router, new NetEngine(netEngineMill))
    netApi = netRealm.api()
    router.initRealm('testnet', netRealm)

    sysStack = []
    sysRealm = await router.getRealm('sys')
    sysApi = sysRealm.api()
    sysApi.subscribe('#', (event, opt) => {
      if (nextSysPromise.length > 0) {
        const promiseResolve = nextSysPromise.shift() as (value: any) => void
        promiseResolve([opt.topic, event])
      } else {
        sysStack.push([opt.topic, event])
      }
    })
  })

  afterEach(async () => { })

  const syncCluster = ['SYNC_A', 'SYNC_B', 'SYNC_C']

  it('init-entry handshake from entry node', async () => {
    const handshakePromise = new Promise((resolve) => {
      netEngineMill.once(INIT_ADVANCE_SEGMENTS_COMPLETED, resolve)
    })

    // create two sync node responders
    const stageA = new StageOneTask(sysRealm, 'SYNC_A', 2, syncCluster)
    stageA.getAdvanceOwnerState('E1').recentAdvanceStamp = 5
    const stageB = new StageOneTask(sysRealm, 'SYNC_B', 2, syncCluster)
    stageB.getAdvanceOwnerState('E1').recentAdvanceStamp = 7

    // simulate connections
    const entryApiA = sysRealm.buildApi()
    await stageA.listenEntry(entryApiA, 'E1')
    const entryApiB = sysRealm.buildApi()
    await stageB.listenEntry(entryApiB, 'E1')

    await handshakePromise

    // assert: maxAdvanceId should be the highest recentValue from responders
    expect(netEngineMill.getRecentAdvanceSegment()).to.lessThanOrEqual(Date.now())
  })

  it('Event.BEGIN_ADVANCE_SEGMENT', async () => {
    const advanceStampStartedPkg = getSysPackage()
    const admanceEventSentPkg = getSysPackage()

    await netApi.publish('any-test-topic', { package: 'test' }, {})

    const advanceStampStarted = await advanceStampStartedPkg
    expect(advanceStampStarted.length).equal(2)
    expect(advanceStampStarted[0]).to.match(new RegExp('^' + Event.BEGIN_ADVANCE_SEGMENT + '\\.\\d+$'))
    expect(advanceStampStarted[1])
      .deep.include({ advanceOwner: "E1", advanceStamp: netEngineMill.getRecentAdvanceSegment() })

    const admanceEventSent = await admanceEventSentPkg
    expect(admanceEventSent.length).equal(2)
    expect(admanceEventSent[0]).to.match(new RegExp('^' + Event.KEEP_ADVANCE_HISTORY + '\\.\\d+$'))
    delete admanceEventSent[1].shard
    delete admanceEventSent[1].sid
    expect(admanceEventSent[1]).deep.equal({
      advanceOwner: 'E1',
      advanceId: {
        segment: netEngineMill.getRecentAdvanceSegment(),
        offset: 1
      },
      data: {
        kv: {
          package: "test"
        }
      },
      opt: {
        "exclude_me": true
      },
      realm: "testnet",
      uri: [
        "any-test-topic"
      ]
    })
    expect(sysStack.length).equal(0)

    await sysApi.publish(Event.TRIM_ADVANCE_SEGMENT + '.E1', {
      advanceOwner: 'E1',
      advanceStamp: 1
    },
      { exclude_me: true }
    )

  })

  // session-lifecycle-events group 2
  describe('session events', () => {
    let appRealm: BaseRealm
    let keep: any[]
    let syncBodies: any[]

    beforeEach(async () => {
      router.createRealm = (): BaseRealm => new BaseRealm(router, new NetEngine(netEngineMill))
      appRealm = await router.getRealm('app')
      keep = []
      syncBodies = []
      const spy = sysRealm.buildApi()
      await spy.subscribe(Event.KEEP_ADVANCE_HISTORY + '.*', (event: any) => keep.push(event))
      await spy.subscribe(Event.SESSION_JOIN, (body: any) => syncBodies.push(['join', body]))
      await spy.subscribe(Event.SESSION_LEAVE, (body: any) => syncBodies.push(['leave', body]))
    })

    const settle = () => new Promise(resolve => setTimeout(resolve, 10))

    function resolveCurrentSegment (segment: string) {
      const advanceStamp = netEngineMill.getRecentAdvanceSegment()
      netEngineMill.advance_segment_resolved({ advanceOwner: 'E1', advanceStamp, segment })
      // the next event opens a new segment, as after TRIM_ADVANCE_SEGMENT
      ;(netEngineMill as any).curSegment = null
      return advanceStamp
    }

    it('2.1 JOIN and LEAVE are saved to history before and after the session publishes', async () => {
      const client = joinClient(appRealm)
      const sid = client.session().getSid()
      await client.publish('topic.a', { n: 1 })
      await appRealm.leaveSession(client.session())
      await settle()

      const mine = keep.filter(e => e.sid === sid)
      expect(mine.map(e => e.uri.join('.'))).to.deep.equal(['$fox.session.join', 'topic.a', '$fox.session.leave'])
      expect(mine.map(e => e.advanceId.offset)).to.deep.equal([1, 2, 3])
      expect(mine[0].opt).to.deep.equal({ session: 'join' })
      expect(mine[2].opt).to.deep.equal({ session: 'leave' })
      expect(mine[0].data).to.deep.equal({ entryId: 'E1', realm: 'app', sid })
      expect(mine[0].realm).to.equal('app')

      const stamp = netEngineMill.getRecentAdvanceSegment()
      expect(syncBodies).to.deep.equal([
        ['join', { entryId: 'E1', realm: 'app', sid, advanceStamp: stamp }],
        ['leave', { entryId: 'E1', realm: 'app', sid, advanceStamp: stamp }],
      ])
    })

    it('2.1 sessions on the intra (sys) realm emit nothing', async () => {
      const internal = sysRealm.buildApi()
      await sysRealm.leaveSession(internal.session())
      await settle()
      expect(keep).to.deep.equal([])
      expect(syncBodies).to.deep.equal([])
    })

    it('2.1 internal API sessions on a client realm emit nothing', async () => {
      const internal = appRealm.buildApi()
      appRealm.api()
      await appRealm.leaveSession(internal.session())
      await settle()
      expect(keep).to.deep.equal([])
      expect(syncBodies).to.deep.equal([])
    })

    it('2.1 a retried segment re-sends its session bodies under the new stamp', async () => {
      const client = joinClient(appRealm)
      const oldStamp = netEngineMill.getRecentAdvanceSegment()
      netEngineMill.event_advance_segment_failed({ advanceOwner: 'E1', advanceStamp: oldStamp, reason: 'test' })
      await settle()
      const newStamp = netEngineMill.getRecentAdvanceSegment()
      expect(newStamp).to.be.greaterThan(oldStamp)
      expect(syncBodies.map(([, b]) => b.advanceStamp)).to.deep.equal([oldStamp, newStamp])
      expect(syncBodies[1][1].sid).to.equal(client.session().getSid())
      // storage buffers bodies by stamp: the JOIN history body goes out again under the new one
      expect(keep.map(e => [e.advanceId.segment, e.advanceId.offset])).to.deep.equal([[oldStamp, 1], [newStamp, 1]])
    })

    it('2.2 live dispatch never delivers session events to subscribers', async () => {
      const received: any[] = []
      await appRealm.api().subscribe('#', (data: any, opt: any) => received.push(opt.topic))
      netEngineMill.dispatchLiveEvents({
        advanceOwner: 'E1', advanceStamp: 1, segment: 'seg1', origin: 'NDB1',
        events: [
          { eventId: 'seg1a1', realm: 'app', uri: ['$fox', 'session', 'join'], data: { entryId: 'E1', realm: 'app', sid: 's1' }, opt: { session: 'join' }, sid: 's1', shard: 0 },
          { eventId: 'seg1a2', realm: 'app', uri: ['topic', 'a'], data: { kv: 1 }, opt: {}, sid: 's1', shard: 0 },
          { eventId: 'seg1a3', realm: 'app', uri: ['$fox', 'session', 'leave'], data: { entryId: 'E1', realm: 'app', sid: 's1' }, opt: { session: 'leave' }, sid: 's1', shard: 0 },
        ],
      })
      await settle()
      expect(received).to.deep.equal(['topic.a'])
    })

    it('2.2 history replay skips session events even on their exact URI', async () => {
      const buffer = new SharedSegmentBuffer()
      ;(buffer as any).appendEvents([
        { eventId: 'seg1a1', shardTag: 0, uri: ['$fox', 'session', 'join'], data: {}, opt: { session: 'join' } },
        { eventId: 'seg1a2', shardTag: 0, uri: ['$fox', 'session', 'join'], data: { kv: 1 }, opt: {} },
      ])
      ;(buffer as any).done = true
      const rows: any[] = []
      await buffer.drainUntil(null, ['$fox', 'session', 'join'], row => rows.push(row.qid))
      expect(rows).to.deep.equal(['seg1a2'])
    })

    it('2.3 SESSION_SNAPSHOT lists a session only once its JOIN segment has resolved', async () => {
      const callSnapshot = () => sysApi.callrpc(Event.SESSION_SNAPSHOT, {})

      const client = joinClient(appRealm)
      const sid = client.session().getSid()
      let snapshot = await callSnapshot()
      expect(snapshot.sessions).to.deep.equal([])
      const joinStamp = netEngineMill.getRecentAdvanceSegment()
      expect(snapshot.resolvedStamp).to.be.lessThan(joinStamp)
      expect(snapshot.pending).to.deep.equal([{ kind: 'join', realm: 'app', sid, advanceStamp: joinStamp }],
        'the unresolved JOIN goes along, for a sync node that missed its body')

      resolveCurrentSegment('seg1')
      snapshot = await callSnapshot()
      expect(snapshot).to.deep.equal({ entryId: 'E1', resolvedStamp: joinStamp, sessions: [{ realm: 'app', sid }], pending: [] })

      await appRealm.leaveSession(client.session())
      snapshot = await callSnapshot()
      expect(snapshot.sessions).to.deep.equal([{ realm: 'app', sid }], 'LEAVE not resolved yet')

      resolveCurrentSegment('seg2')
      snapshot = await callSnapshot()
      expect(snapshot.sessions).to.deep.equal([])
    })

    it('2.3 a LEAVE resolving before its JOIN leaves the session out of the snapshot', async () => {
      const client = joinClient(appRealm)
      const joinStamp = netEngineMill.getRecentAdvanceSegment()
      ;(netEngineMill as any).curSegment = null
      await new Promise(resolve => setTimeout(resolve, 2)) // next segment gets a newer stamp
      await appRealm.leaveSession(client.session())
      const leaveStamp = netEngineMill.getRecentAdvanceSegment()
      expect(leaveStamp).to.be.greaterThan(joinStamp)

      netEngineMill.advance_segment_resolved({ advanceOwner: 'E1', advanceStamp: leaveStamp, segment: 'seg2' })
      let snapshot = netEngineMill.getSessionSnapshot()
      expect(snapshot.resolvedStamp).to.be.lessThan(joinStamp, 'the JOIN segment is still open')
      expect(snapshot.pending).to.deep.equal([], 'a JOIN whose LEAVE already resolved is not listed')
      netEngineMill.advance_segment_resolved({ advanceOwner: 'E1', advanceStamp: joinStamp, segment: 'seg1' })
      snapshot = netEngineMill.getSessionSnapshot()
      expect(snapshot.sessions).to.deep.equal([])
      expect(snapshot.resolvedStamp).to.equal(leaveStamp)
    })
  })
})
