import * as chai from 'chai'; const { expect } = chai;
import spies from 'chai-spies'
chai.use(spies)

import { Router } from '../lib/router'
import { StageOneTask, StageTwoTask } from '../lib/masterfree/synchronizer'
import { Event } from '../lib/masterfree/hyper.h'
import { BaseRealm } from '../lib/realm'
import { HyperClient } from '../lib/hyper/client'

describe('62.synchronizer', function () {
  let
    draftStack: any[],
    electSegmentStack: any[],
    resolvedStack: any[],
    api: HyperClient,
    router: Router,
    sysRealm: BaseRealm,
    stageOne: StageOneTask,
    stageTwo: StageTwoTask

  beforeEach(async () => {
    draftStack = []
    electSegmentStack = []
    resolvedStack = []
    router = new Router()
    router.setId('sync1')
    sysRealm = await router.getRealm('sys')
    api = sysRealm.buildApi()

    const MAJOR_LIMIT = 2
    stageOne = new StageOneTask(sysRealm, 'SYNC1', MAJOR_LIMIT, ['SYNC2', 'SYNC3'])
    stageOne.reconcilePos('PREFIX1:', 0)

    stageTwo = new StageTwoTask(sysRealm, MAJOR_LIMIT)

    await api.subscribe(Event.PICK_CHALLENGER + '.SYNC2', (event, opt) => {
      // console.log('PICK_CHALLENGER', event, opt.headers)
      draftStack.push(event)
    })
    await api.subscribe(Event.ELECT_SEGMENT, (event, opt) => { electSegmentStack.push(event) })

    // stage two
    await api.subscribe(Event.ADVANCE_SEGMENT_RESOLVED, (event, opt) => {
      // console.log('ADVANCE_SEGMENT_RESOLVED', event, opt.headers)
      resolvedStack.push(event)
    })
  })

  afterEach(async () => { })

  it('init-seed generateOnce', async () => {
    await api.publish(Event.GENERATE_DRAFT, { advanceOwner: 'entry1', advanceStamp: 1, shardTag: 'tag0' })
    await api.publish(Event.GENERATE_DRAFT, { advanceOwner: 'entry1', advanceStamp: 1, shardTag: 'tag1' })
    await api.publish(Event.GENERATE_DRAFT, { advanceOwner: 'entry1', advanceStamp: 2, shardTag: 'tag2' })
    await api.publish(Event.GENERATE_DRAFT, { advanceOwner: 'entry2', advanceStamp: 1, shardTag: 'tag3' })

    expect(draftStack).deep.equal([
      {
        advanceOwner: 'entry1',
        advanceStamp: 1,
        shardTag: 'tag0',
        draftId: { dt: 'PREFIX1:', id: 1 },
        draftOwner: 'SYNC1'
      },
      {
        advanceOwner: 'entry1',
        advanceStamp: 2,
        shardTag: 'tag2',
        draftId: { dt: 'PREFIX1:', id: 2 },
        draftOwner: 'SYNC1'
      },
      {
        advanceOwner: 'entry2',
        advanceStamp: 1,
        shardTag: 'tag3',
        draftId: { dt: 'PREFIX1:', id: 3 },
        draftOwner: 'SYNC1'
      }]
    )

    expect(stageOne.getRecentValue()).deep.equal('')
    expect(electSegmentStack).deep.equal([])
  })

  it('stage-one extractDraft to pass ELECT_SEGMENT to StageTwo', async () => {
    expect(stageOne.getRecentValue()).deep.equal('')
    stageOne.setRecentValue('P:1')

    await api.publish(Event.GENERATE_DRAFT, { advanceOwner: 'entry1', advanceStamp: 1, shardTag: 'tag1' })
    await api.publish(Event.GENERATE_DRAFT, { advanceOwner: 'entry1', advanceStamp: 2, shardTag: 'tag2' })

    // Segment 1's PICK_CHALLENGER arrives after segment 2's GENERATE_DRAFT — segment 1 is
    // abandoned by the monotonic recentAdvanceStamp guard and produces no ELECT_SEGMENT.
    await api.publish(Event.PICK_CHALLENGER + '.SYNC1', { advanceOwner: 'entry1', advanceStamp: 1, shardTag: 'tag1', draftOwner: 'sync2', draftId: { dt: 'PREFIX1:', id: 2 } })
    await api.publish(Event.PICK_CHALLENGER + '.SYNC1', { advanceOwner: 'entry1', advanceStamp: 2, shardTag: 'tag2', draftOwner: 'sync2', draftId: { dt: 'PREFIX1:', id: 3 } })

    expect(electSegmentStack).deep.equal([
      {
        advanceOwner: "entry1",
        advanceStamp: 2,
        shardTag: "tag2",
        voter: "SYNC1",
        challenger: "PREFIX1:a2"
      }
    ])

    expect(stageOne.getRecentValue()).equal('PREFIX1:a2')
  })

  // A restarted sync node drafts from a fresh id generator: its first draft can be below the
  // value this node last elected, which must not be elected again.
  it('stage-one ignores a draft that is not above the last elected value', async () => {
    stageOne.setRecentValue('PREFIX1:a5')
    await api.publish(Event.PICK_CHALLENGER + '.SYNC1', { advanceOwner: 'entry1', advanceStamp: 1, shardTag: 'tag1', draftOwner: 'SYNC2', draftId: { dt: 'PREFIX1:', id: 2 } })
    await api.publish(Event.PICK_CHALLENGER + '.SYNC1', { advanceOwner: 'entry1', advanceStamp: 1, shardTag: 'tag1', draftOwner: 'SYNC3', draftId: { dt: 'PREFIX1:', id: 7 } })
    expect(electSegmentStack).deep.equal([], 'the stale draft is not a vote')

    await api.publish(Event.GENERATE_DRAFT, { advanceOwner: 'entry1', advanceStamp: 1, shardTag: 'tag1' })
    expect(electSegmentStack).deep.equal([
      { advanceOwner: 'entry1', advanceStamp: 1, shardTag: 'tag1', voter: 'SYNC1', challenger: 'PREFIX1:a7' }
    ])
    expect(stageOne.getRecentValue()).equal('PREFIX1:a7')
  })

  it('stage-one keeps the latest draft of each voter', async () => {
    const pick = (draftOwner: string, id: number) => api.publish(Event.PICK_CHALLENGER + '.SYNC1',
      { advanceOwner: 'entry1', advanceStamp: 1, shardTag: 'tag1', draftOwner, draftId: { dt: 'PREFIX1:', id } })
    await pick('SYNC2', 2)
    await pick('SYNC2', 4)
    expect(electSegmentStack).deep.equal([], 'one voter, however many drafts')
    await pick('SYNC3', 6)
    expect(electSegmentStack.map(e => e.challenger)).deep.equal(['PREFIX1:a4'])
  })

  it('stage-one does not elect a counted draft that the last elected value has since passed', async () => {
    const pick = (draftOwner: string, id: number) => api.publish(Event.PICK_CHALLENGER + '.SYNC1',
      { advanceOwner: 'entry1', advanceStamp: 1, shardTag: 'tag1', draftOwner, draftId: { dt: 'PREFIX1:', id } })
    await pick('SYNC2', 2)
    stageOne.setRecentValue('PREFIX1:a5') // another segment was elected meanwhile
    await pick('SYNC3', 7)
    expect(electSegmentStack).deep.equal([])
    await pick('SYNC2', 8)
    expect(electSegmentStack.map(e => e.challenger)).deep.equal(['PREFIX1:a7'])
    expect(stageOne.getRecentValue()).equal('PREFIX1:a7')
  })

  it('stage-two resolve', async () => {

  })

  // session-lifecycle-events 7.2: drafts of a synthetic segment can reach a StageOne node more
  // than once, so it may reach quorum and vote again after the segment resolved.
  it('stage-two ignores votes for a segment that already resolved', async () => {
    const vote = (voter: string) => stageTwo.event_elect_segment({
      advanceOwner: 'E1', advanceStamp: 7, shardTag: 0, voter, challenger: 'PREFIX1:a1'
    })
    vote('SYNC1')
    vote('SYNC2')
    vote('SYNC3')
    vote('SYNC3')
    vote('SYNC1')
    await new Promise(resolve => setTimeout(resolve, 1))
    expect(resolvedStack).to.deep.equal([{ advanceOwner: 'E1', advanceStamp: 7, segment: 'PREFIX1:a1' }])
  })

  // session-lifecycle-events 3.2
  describe('session tracking', () => {
    const body = (sid: string, advanceStamp: number, realm = 'app') => ({ entryId: 'E1', realm, sid, advanceStamp })
    const join = (sid: string, stamp: number, realm?: string) => api.publish(Event.SESSION_JOIN, body(sid, stamp, realm))
    const leave = (sid: string, stamp: number, realm?: string) => api.publish(Event.SESSION_LEAVE, body(sid, stamp, realm))
    const resolve = (advanceStamp: number, advanceOwner = 'E1') =>
      api.publish(Event.ADVANCE_SEGMENT_RESOLVED, { advanceOwner, advanceStamp, segment: 'seg' + advanceStamp })
    const tracker = () => stageOne.getSessionTracker()

    it('adds a session only when its JOIN segment resolves', async () => {
      await join('s1', 10)
      expect(tracker().getSessions('E1')).to.deep.equal([])
      expect(tracker().getPendingCount('E1')).to.equal(1)

      await resolve(10)
      expect(tracker().getSessions('E1')).to.deep.equal([{ realm: 'app', sid: 's1' }])
      expect(tracker().getPendingCount()).to.equal(0)
    })

    it('removes a session when its LEAVE segment resolves', async () => {
      await join('s1', 10)
      await join('s2', 10, 'other')
      await resolve(10)
      await leave('s1', 11)
      expect(tracker().getSessionCount('E1')).to.equal(2)
      await resolve(11)
      expect(tracker().getSessions('E1')).to.deep.equal([{ realm: 'other', sid: 's2' }])
    })

    it('a JOIN and LEAVE in one segment leave nothing behind', async () => {
      await join('s1', 10)
      await leave('s1', 10)
      await resolve(10)
      expect(tracker().getSessionCount()).to.equal(0)
    })

    it('never adds a session whose segment never resolves, and drops its pending body once abandoned', async () => {
      await join('lost', 10)
      await join('s2', 11)
      await resolve(11)
      expect(tracker().getSessions('E1')).to.deep.equal([{ realm: 'app', sid: 's2' }])
      expect(tracker().getPendingCount()).to.equal(1, 'stamp 10 may still resolve after 11')
      // RECENT_RESOLVED_LIMIT (32) newer stamps resolved: stamp 10 is abandoned
      for (let stamp = 12; stamp < 11 + 32; stamp++) {
        await resolve(stamp)
      }
      expect(tracker().getPendingCount()).to.equal(0)
      expect(tracker().getSessions('E1')).to.deep.equal([{ realm: 'app', sid: 's2' }])
    })

    it('keeps pending bodies of other stamps and of other owners', async () => {
      await join('s1', 10)
      await join('s2', 12)
      await api.publish(Event.SESSION_JOIN, { entryId: 'E2', realm: 'app', sid: 'x', advanceStamp: 5 })
      await resolve(11)
      expect(tracker().getPendingCount('E1')).to.equal(2)
      expect(tracker().getPendingCount('E2')).to.equal(1)
      await resolve(12)
      expect(tracker().getSessions('E1')).to.deep.equal([{ realm: 'app', sid: 's2' }])
    })

    it('applies segments of one entry that resolve out of order', async () => {
      await join('s1', 10)
      await join('s2', 11)
      await resolve(11)
      await resolve(10)
      expect(tracker().getSessions('E1')).to.deep.equal([{ realm: 'app', sid: 's1' }, { realm: 'app', sid: 's2' }])
      expect(tracker().getPendingCount()).to.equal(0)
    })

    it('a LEAVE that resolves before its JOIN cancels the JOIN', async () => {
      await join('s1', 10)
      await leave('s1', 11)
      await resolve(11)
      await resolve(10)
      expect(tracker().getSessionCount('E1')).to.equal(0)
      expect(tracker().getPendingCount()).to.equal(0)
    })

    it('applies a body that arrives after its own resolution', async () => {
      await resolve(10)
      await join('s1', 10)
      expect(tracker().getSessions('E1')).to.deep.equal([{ realm: 'app', sid: 's1' }])
      expect(tracker().getPendingCount()).to.equal(0)
    })

    it('ignores the repeat of a resolution from another storage node', async () => {
      await join('s1', 10)
      await resolve(10)
      await leave('s1', 11)
      await resolve(10)
      expect(tracker().getSessionCount('E1')).to.equal(1)
      expect(tracker().getPendingCount('E1')).to.equal(1)
    })

    it('a LEAVE for an unknown sid is a no-op', async () => {
      await leave('ghost', 10)
      await resolve(10)
      expect(tracker().getSessionCount()).to.equal(0)
    })
  })
})
