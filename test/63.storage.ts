import { once } from 'node:events'

import * as chai from 'chai'; const { expect } = chai;
import spies from 'chai-spies'
chai.use(spies)

import sqlite3 from 'sqlite3'
import * as sqlite from 'sqlite'

import { Router } from '../lib/router'
import { CommittedSegmentEvent, EventStorageTask, SEGMENT_COMMITTED } from '../lib/masterfree/storage'
import { DbFactory } from '../lib/sqlite/dbfactory'
import { Event, BODY_ADVANCE_SEGMENT_RESOLVED, BODY_KEEP_ADVANCE_HISTORY, BODY_PICK_CHALLENGER } from '../lib/masterfree/hyper.h'
import { BaseRealm } from '../lib/realm'
import { HyperClient } from '../lib/hyper/client'

describe('63.storage', function () {
  let
    draftStack: any[],
    extractStack: any[],
    api: HyperClient,
    router: Router,
    sysRealm: BaseRealm,
    storage: EventStorageTask,
    dbFactory: DbFactory,
    db: sqlite.Database

  beforeEach(async () => {
    db = await sqlite.open({
      filename: ':memory:',
      driver: sqlite3.Database
    })
    dbFactory = new DbFactory('/tmp/fox-test-dbs/')
    dbFactory.setMainDb(db)

    draftStack = []
    extractStack = []
    router = new Router()
    router.setId('sync1')
    sysRealm = await router.getRealm('sys')

    storage = new EventStorageTask(sysRealm, dbFactory, { shards: [0] }, router.getId())

    api = sysRealm.buildApi()
    await api.subscribe(Event.PICK_CHALLENGER, (event, opt) => { draftStack.push(opt.headers) })
    await api.subscribe(Event.ELECT_SEGMENT, (event, opt) => { extractStack.push(opt.headers) })
  })

  afterEach(async () => {})

  it('receive-draft-segment', async () => {
    const eventPC1: BODY_PICK_CHALLENGER = {
      shardTag: 0,
      advanceOwner: 'entry1',
      advanceStamp: 1,
      draftOwner: 'sync2',
      draftId: { dt: 'PREFIX1:', id: 1 }
    }
    await api.publish(Event.PICK_CHALLENGER, eventPC1)

    expect(extractStack).deep.equal([])

    const eventPC2: BODY_PICK_CHALLENGER = {
      shardTag: 0,
      advanceOwner: 'entry2',
      advanceStamp: 1,
      draftOwner: 'sync2',
      draftId: { dt: 'PREFIX1:', id: 1 }
    }
    await api.publish(Event.PICK_CHALLENGER, eventPC2)

    // expect(extractStack).deep.equal([ ELECT_SEGMENT ])
    // TODO: finalize picking proccess, ELECT_SEGMENT need to be received

    // expect(draftStack).deep.equal([{
    //   advanceOwner: 'entry1',
    //   advanceStamp: 1,
    //   draftId: { dt: 'PREFIX1:', id: 1 },
    //   draftOwner: 'sync2'
    // }])

  })

  /*
    send data events with draft id
    commit - replace draft id with resolved segment id
    verify saved data in db
  */
  it('listen-commit-checkDb', async () => {
    // 1. Send KEEP_ADVANCE_HISTORY
    const eventKAH: BODY_KEEP_ADVANCE_HISTORY = {
      advanceOwner: 'entry1',
      advanceId: { segment: 1, offset: 1 },
      shard: 0,
      realm: 'myrealm',
      data: 'test-data',
      uri: ['my', 'topic'],
      opt: { trace: true },
      sid: 'session1'
    }
    await api.publish(Event.keepAdvanceHistoryTopic(0), eventKAH, { exclude_me: false })

    const commit_requested: Promise<any[]> = once(dbFactory, SEGMENT_COMMITTED)

    // 2. Send ADVANCE_SEGMENT_RESOLVED
    const eventASR: BODY_ADVANCE_SEGMENT_RESOLVED = {
      advanceOwner: 'entry1',
      advanceStamp: 1,
      segment: 'res_seg1'
    }
    await api.publish(Event.ADVANCE_SEGMENT_RESOLVED, eventASR, { exclude_me: false })

    const commit_resolverd: any[] = await commit_requested
    const commit_result: CommittedSegmentEvent = commit_resolverd[0]

    expect(commit_result).to.deep.equal({
      origin: router.getId(),
      advanceOwner: 'entry1',
      advanceStamp: 1,
      segment: 'res_seg1',
      events: [{
        eventId: 'res_seg1a1',
        realm: 'myrealm',
        uri: ['my', 'topic'],
        data: 'test-data',
        opt: { trace: true },
        sid: 'session1',
        shard: 0
      }]
    })

    // 3. Check Database
    const rows = await db.all("SELECT * FROM event_history_myrealm")
    expect(rows).to.have.lengthOf(1)
    expect(rows[0].msg_id).to.equal('res_seg1a1')
    expect(rows[0].msg_shard).to.equal(0)
    expect(rows[0].msg_uri).to.equal('my.topic')
    expect(rows[0].msg_body).to.equal('"test-data"')
    expect(JSON.parse(rows[0].msg_opt)).to.deep.equal({ trace: true })
  })

  // session-lifecycle-events group 4: segments sync proposes on behalf of a lost entry
  describe('synthetic segments', () => {
    const leave = (realm: string, sid: string, proposer: string, advanceStamp = 50): BODY_KEEP_ADVANCE_HISTORY => ({
      advanceOwner: 'E1',
      advanceId: { segment: advanceStamp, offset: 0 },
      shard: 0,
      realm,
      data: { entryId: 'E1', realm, sid } as any,
      uri: ['$fox', 'session', 'leave'],
      opt: { session: 'leave', synthetic: true, proposer },
      sid,
    })

    async function resolve (segment: string, advanceStamp = 50): Promise<CommittedSegmentEvent> {
      const committed = once(dbFactory, SEGMENT_COMMITTED)
      await api.publish(Event.ADVANCE_SEGMENT_RESOLVED, { advanceOwner: 'E1', advanceStamp, segment }, { exclude_me: false })
      return (await committed)[0]
    }

    it('4.1 bodies from two proposers piped from sync links commit as their union, sorted by (realm, sid)', async () => {
      const syncX = await new Router().getRealm('sys')
      const syncY = await new Router().getRealm('sys')
      await storage.listenStageOne(syncX.buildApi())
      await storage.listenStageOne(syncY.buildApi())

      const apiX = syncX.buildApi()
      const apiY = syncY.buildApi()
      for (const [realm, sid] of [['app', 's3'], ['app', 's1'], ['other', 's0']]) {
        await apiX.publish(Event.keepAdvanceHistoryTopic(0), leave(realm, sid, 'SYNC_X'))
      }
      for (const [realm, sid] of [['app', 's2'], ['app', 's1']]) {
        await apiY.publish(Event.keepAdvanceHistoryTopic(0), leave(realm, sid, 'SYNC_Y'))
      }
      // a topic of a shard this node does not own is not piped
      await apiX.publish(Event.keepAdvanceHistoryTopic(5), { ...leave('app', 'nope', 'SYNC_X'), shard: 5 })
      await new Promise(resolve => setTimeout(resolve, 10))

      const result = await resolve('syn_seg')
      expect(result.events.map(e => [e.eventId, e.realm, e.sid])).to.deep.equal([
        ['syn_sega1', 'app', 's1'],
        ['syn_sega2', 'app', 's2'],
        ['syn_sega3', 'app', 's3'],
        ['syn_sega4', 'other', 's0'],
      ])
      // stored without the proposer id, so replicas fed by different proposers agree
      expect(result.events.every(e => JSON.stringify(e.opt) === JSON.stringify({ session: 'leave', synthetic: true }))).to.equal(true)

      const rows = await db.all('SELECT msg_id, msg_uri, msg_opt FROM event_history_app ORDER BY msg_id')
      expect(rows.map(r => r.msg_id)).to.deep.equal(['syn_sega1', 'syn_sega2', 'syn_sega3'])
      expect(rows[0].msg_uri).to.equal('$fox.session.leave')
    })

    it('4.1 a body arriving after the commit is dropped', async () => {
      await api.publish(Event.keepAdvanceHistoryTopic(0), leave('app', 's1', 'SYNC_X'), { exclude_me: false })
      await resolve('syn_seg')

      await api.publish(Event.keepAdvanceHistoryTopic(0), leave('app', 's9', 'SYNC_Y'), { exclude_me: false })
      await new Promise(resolve => setTimeout(resolve, 10))
      expect((storage as any).bufferToWrite.size).to.equal(0)

      const rows = await db.all('SELECT msg_id FROM event_history_app')
      expect(rows.map(r => r.msg_id)).to.deep.equal(['syn_sega1'])
    })

    it('4.1 a synthetic body for a regular segment buffer is dropped', async () => {
      await api.publish(Event.keepAdvanceHistoryTopic(0), {
        advanceOwner: 'E1', advanceId: { segment: 50, offset: 1 }, shard: 0, realm: 'app',
        data: 'real', uri: ['topic'], opt: {}, sid: 's1',
      }, { exclude_me: false })
      await api.publish(Event.keepAdvanceHistoryTopic(0), leave('app', 's1', 'SYNC_X'), { exclude_me: false })

      const result = await resolve('mixed')
      expect(result.events.map(e => e.uri.join('.'))).to.deep.equal(['topic'])
    })

    it('4.2 a resolved synthetic segment is broadcast with origin and ids from its resolution', async () => {
      const broadcasts: any[] = []
      await api.subscribe(Event.SEGMENT_COMMITTED, (body: any) => broadcasts.push(body))
      await api.publish(Event.keepAdvanceHistoryTopic(0), leave('app', 's1', 'SYNC_X'), { exclude_me: false })
      await resolve('syn_seg')
      await new Promise(resolve => setTimeout(resolve, 10))

      expect(broadcasts).to.have.lengthOf(1)
      expect(broadcasts[0]).to.deep.include({ origin: router.getId(), advanceOwner: 'E1', advanceStamp: 50, segment: 'syn_seg' })
      expect(broadcasts[0].events.map((e: any) => e.eventId)).to.deep.equal(['syn_sega1'])

      // the segment registry records it as resolved, though no ADVANCE_SEGMENT_OVER preceded it
      const seg = await db.get("SELECT * FROM segment_registry_app WHERE advance_owner = 'E1'")
      expect(seg).to.deep.include({ status: 'resolved', segment_id: 'syn_seg', msg_count: 1, shard_tag: 0 })
    })
  })
})
