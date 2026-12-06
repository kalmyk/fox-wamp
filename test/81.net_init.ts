import * as chai from 'chai'; const { expect } = chai

import { Router } from '../lib/router'
import { BaseRealm } from '../lib/realm'
import { NetEngine, NetEngineMill, INIT_ADVANCE_SEGMENTS_COMPLETED } from '../lib/masterfree/netengine'
import { StageOneTask } from '../lib/masterfree/synchronizer'
import { Event } from '../lib/masterfree/hyper.h'

// entry-node-init-procedure 4.3, 4.5, 5.2: the passive INIT_ENTRY_ACCEPTED handshake.
describe('81.net-init', function () {
  const SYNC_IDS = ['SYNC_A', 'SYNC_B', 'SYNC_C']
  let router: Router
  let mill: NetEngineMill
  let sysRealm: BaseRealm
  let completed: number[]

  beforeEach(async () => {
    router = new Router()
    router.setId('E1')
    mill = new NetEngineMill(router, 2)
    router.createRealm = (): BaseRealm => new BaseRealm(router, new NetEngine(mill))
    sysRealm = await router.getRealm('sys')
    completed = []
    mill.on(INIT_ADVANCE_SEGMENTS_COMPLETED, (stamp: number) => completed.push(stamp))
  })

  const settle = () => new Promise(resolve => setTimeout(resolve, 1))
  const future = Date.now() + 1000000

  // a sync node connecting to the entry, with the last stamp it has seen from it
  async function syncConnects (syncId: string, lastSeenAdvanceId: number) {
    const stage = new StageOneTask(sysRealm, syncId, 2, SYNC_IDS)
    stage.getAdvanceOwnerState('E1').recentAdvanceStamp = lastSeenAdvanceId
    await stage.listenEntry(sysRealm.buildApi(), 'E1')
    await settle()
  }

  it('4.3 a quorum of sync nodes completes the handshake with the highest stamp any of them saw', async () => {
    await syncConnects('SYNC_A', future + 5)
    expect(completed).to.deep.equal([])
    await syncConnects('SYNC_B', future + 7)
    expect(completed).to.deep.equal([future + 7])
    expect(mill.isInitialized()).to.equal(true)
    expect(mill.getRecentAdvanceSegment()).to.equal(future + 7)
  })

  it('4.3 the stamp is never lowered: a node behind the entry does not pull it back', async () => {
    await syncConnects('SYNC_A', 3)
    await syncConnects('SYNC_B', 4)
    expect(completed).to.have.length(1)
    expect(mill.getRecentAdvanceSegment()).to.equal(4)
    await syncConnects('SYNC_C', 1)
    expect(completed, 'completes once').to.have.length(1)
    expect(mill.getRecentAdvanceSegment()).to.equal(4)
  })

  it('4.3 a sync node that reconnects counts once toward the quorum', async () => {
    await syncConnects('SYNC_A', future + 1)
    await syncConnects('SYNC_A', future + 2)
    expect(completed).to.deep.equal([])
    expect(mill.isInitialized()).to.equal(false)
    await syncConnects('SYNC_B', future)
    expect(completed).to.deep.equal([future + 2], 'the reconnected node reports its latest stamp')
  })

  it('4.3 INIT_ENTRY_ACCEPTED for another entry is not counted', async () => {
    const api = sysRealm.buildApi()
    for (const syncNodeId of ['SYNC_A', 'SYNC_B']) {
      await api.publish(Event.INIT_ENTRY_ACCEPTED + '.E2', { syncNodeId, advanceOwner: 'E2', lastSeenAdvanceId: future }, { exclude_me: false })
    }
    await settle()
    expect(completed).to.deep.equal([])
  })

  it('4.5 below quorum the entry keeps waiting, and initHandshake times out; a later quorum still completes', async () => {
    await syncConnects('SYNC_A', future)
    const err = await mill.initHandshake(20).then(() => null, (e: Error) => e)
    expect(err).to.be.instanceOf(Error)
    expect(err!.message).to.match(/1 of 2 sync nodes in 20 ms \(heard from SYNC_A\)/)
    expect(mill.isInitialized()).to.equal(false)

    const waiting = mill.initHandshake(1000)
    await syncConnects('SYNC_B', future + 1)
    expect(await waiting).to.equal(future + 1)
  })

  it('5.2 initHandshake resolves at once when the quorum was reached before the call', async () => {
    await syncConnects('SYNC_A', future)
    await syncConnects('SYNC_B', future)
    expect(await mill.initHandshake(1)).to.equal(future)
  })

  it('5.2 a timed-out initHandshake leaves no listener behind', async () => {
    await mill.initHandshake(5).catch(() => {})
    expect(mill.listenerCount(INIT_ADVANCE_SEGMENTS_COMPLETED)).to.equal(1, 'only the test listener')
  })
})
