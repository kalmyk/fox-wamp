import * as net from 'net'
import { once } from 'node:events'

import * as chai from 'chai'; const { expect } = chai

import { Config } from '../lib/masterfree/config'
import { HyperNetClient } from '../lib/hyper/net_transport'
import { Event } from '../lib/masterfree/hyper.h'
import { syntheticShardTag } from '../lib/masterfree/synchronizer'
import {
  startEntryNode, startSyncNode, startStorageNode,
  EntryNodeHandle, SyncNodeHandle, StorageNodeHandle,
} from '../lib/masterfree/nodes'

// session-lifecycle-events group 7: a whole masterfree cluster (one entry, three sync nodes,
// one or two ndb nodes) started with the same functions as bin/masterfree/*.ts, over real
// sockets. Each sync node reaches the entry through its own proxy, the ndb nodes through one.

const GRACE_MS = 300
const RECONNECT_MS = 50
const SYNC_IDS = ['SYNC1', 'SYNC2', 'SYNC3']

async function freePort (): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as net.AddressInfo).port
      server.close(() => resolve(port))
    })
    server.on('error', reject)
  })
}

async function eventually<T> (check: () => Promise<T | undefined | false> | T | undefined | false, what: string, timeoutMs = 10000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const result = await check()
    if (result) return result as T
    if (Date.now() > deadline) throw new Error('timed out waiting for ' + what)
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

// Forwards TCP connections to the entry. cut() drops every connection and refuses new ones,
// heal() accepts again: a network partition between the entry and the nodes behind the proxy.
class TcpProxy {
  private server: net.Server | null = null
  private pairs: Set<net.Socket> = new Set()

  constructor (readonly port: number, private targetPort: number) {}

  async heal (): Promise<void> {
    if (this.server) return
    const server = net.createServer(inbound => {
      const outbound = net.connect(this.targetPort, '127.0.0.1')
      for (const socket of [inbound, outbound]) {
        this.pairs.add(socket)
        socket.on('close', () => {
          this.pairs.delete(socket)
          inbound.destroy()
          outbound.destroy()
        })
        socket.on('error', () => {})
      }
      inbound.pipe(outbound)
      outbound.pipe(inbound)
    })
    server.listen(this.port, '127.0.0.1')
    await once(server, 'listening')
    this.server = server
  }

  async cut (): Promise<void> {
    const server = this.server
    this.server = null
    const closed = server ? new Promise<void>(resolve => server.close(() => resolve())) : Promise.resolve()
    for (const socket of this.pairs) {
      socket.destroy()
    }
    await closed
  }
}

type SessionRecord = { kind: string, sid: string, synthetic: boolean }

type Cluster = {
  entryPort: number
  syncPorts: number[]
  syncProxies: TcpProxy[]
  ndbProxy: TcpProxy
  ndbShards: Record<string, number[]>
  entry: EntryNodeHandle
  syncs: SyncNodeHandle[]
  ndbs: StorageNodeHandle[]
  clients: HyperNetClient[]
}

const ONE_NDB = { NDB1: [0, 1, 2, 3, 4, 5, 6, 7] }

describe('79.session_lifecycle_e2e', function (this: Mocha.Suite) {
  this.timeout(40000)

  let cluster: Cluster

  function makeConfig (entryPort: number, syncPorts: number[], ndbShards: Record<string, number[]>): Config {
    const config = new Config()
    const syncNodes: any = {}
    SYNC_IDS.forEach((id, i) => { syncNodes[id] = { host: '127.0.0.1', port: syncPorts[i] } })
    const eventNodes: any = {}
    for (const [id, shards] of Object.entries(ndbShards)) eventNodes[id] = { shards }
    ;(config as any).config = {
      entryNodes: { E1: { host: '127.0.0.1', port: entryPort } },
      syncNodes,
      eventNodes,
      syncQuorum: 2,
      sessionLeaveGraceMs: GRACE_MS,
      realms: ['app'],
    }
    return config
  }

  // Resolves on the next STORAGE_NODE_CONNECTED the ndb announces to the entry: its pipes are set.
  function storageAttached (entry: EntryNodeHandle): Promise<void> {
    return new Promise(resolve => {
      entry.mill.getSysApi().subscribe(Event.STORAGE_NODE_CONNECTED, () => resolve())
    })
  }

  // Resolves once every given ndb node announced itself to the entry.
  function storagesAttached (entry: EntryNodeHandle, nodeIds: string[]): Promise<void> {
    const waiting = new Set(nodeIds)
    return new Promise(resolve => {
      entry.mill.getSysApi().subscribe(Event.STORAGE_NODE_CONNECTED, (body: any) => {
        waiting.delete(body.nodeId)
        if (waiting.size === 0) resolve()
      })
    })
  }

  function startSync (c: { entryPort?: number, syncPorts: number[], syncProxies: TcpProxy[], ndbShards: Record<string, number[]> }, i: number): Promise<SyncNodeHandle> {
    const config = makeConfig(c.syncProxies[i].port, c.syncPorts, c.ndbShards)
    return startSyncNode({ nodeId: SYNC_IDS[i], config, reconnectDelay: RECONNECT_MS })
  }

  async function startCluster (ndbShards: Record<string, number[]> = ONE_NDB): Promise<Cluster> {
    const entryPort = await freePort()
    const syncProxies = [] as TcpProxy[]
    for (const _ of SYNC_IDS) syncProxies.push(new TcpProxy(await freePort(), entryPort))
    const ndbProxy = new TcpProxy(await freePort(), entryPort)
    const syncPorts = [await freePort(), await freePort(), await freePort()]
    await Promise.all(syncProxies.map(proxy => proxy.heal()))
    await ndbProxy.heal()

    const entry = startEntryNode({ nodeId: 'E1', quorum: 2, foxPort: entryPort, host: '127.0.0.1' })
    await entry.listening
    const ndbIds = Object.keys(ndbShards)
    const ndbAttached = storagesAttached(entry, ndbIds)

    const c = { syncPorts, syncProxies, ndbShards }
    const syncs = await Promise.all(SYNC_IDS.map((_, i) => startSync(c, i)))
    const ndbs = await Promise.all(ndbIds.map(nodeId => startStorageNode({
      nodeId, dbFile: ':memory:', config: makeConfig(ndbProxy.port, syncPorts, ndbShards), reconnectDelay: RECONNECT_MS,
    })))

    await Promise.all([...syncs.map(s => s.attached), ...ndbs.map(n => n.attached), entry.ready, ndbAttached])
    return { entryPort, syncPorts, syncProxies, ndbProxy, ndbShards, entry, syncs, ndbs, clients: [] }
  }

  const cutSyncs = () => Promise.all(cluster.syncProxies.map(proxy => proxy.cut()))
  const healSyncs = () => Promise.all(cluster.syncProxies.map(proxy => proxy.heal()))

  // A client of the entry, connected directly (not through a proxy), with no auto-reconnect.
  async function connectClient (): Promise<{ client: HyperNetClient, sid: string }> {
    const before = new Set(clientSids())
    const client = new HyperNetClient({ host: '127.0.0.1', port: cluster.entryPort, maxReconnectAttempts: 0 })
    cluster.clients.push(client)
    await client.connect()
    await client.login({ realm: 'app' })
    const sid = await eventually(() => clientSids().find(sid => !before.has(sid)), 'the client session on the entry')
    return { client, sid }
  }

  // Client sessions on the entry's app realm (internal API sessions excluded).
  function clientSids (): string[] {
    const realm = cluster.entry.router.findRealm('app')
    if (!realm) return []
    return Array.from((realm as any)._sessions.values())
      .filter((session: any) => !session.isInternal())
      .map((session: any) => session.getSid())
  }

  // Session records of the app realm across every ndb node, in event id order.
  async function sessionRecords (): Promise<SessionRecord[]> {
    const rows: any[] = []
    for (const ndb of cluster.ndbs) {
      const exists = await ndb.db.get("SELECT name FROM sqlite_master WHERE name = 'event_history_app'")
      if (!exists) continue
      rows.push(...await ndb.db.all(
        "SELECT msg_id, msg_uri, msg_body, msg_opt FROM event_history_app WHERE msg_uri LIKE '$fox.session.%'"
      ))
    }
    rows.sort((a, b) => a.msg_id < b.msg_id ? -1 : a.msg_id > b.msg_id ? 1 : 0)
    return rows.map(row => {
      const opt = JSON.parse(row.msg_opt)
      return { kind: opt.session, sid: JSON.parse(row.msg_body).sid, synthetic: opt.synthetic === true }
    })
  }

  function has (records: SessionRecord[], kind: string, sid: string, synthetic: boolean): boolean {
    return records.some(r => r.kind === kind && r.sid === sid && r.synthetic === synthetic)
  }

  function trackedSids (sync: SyncNodeHandle): string[] {
    return sync.stageOne.getSessionTracker().getSessions('E1').map(item => item.sid)
  }

  async function allSyncsTrack (sids: string[], what: string): Promise<void> {
    const expected = [...sids].sort()
    await eventually(
      () => cluster.syncs.every(sync => JSON.stringify(trackedSids(sync)) === JSON.stringify(expected)),
      what
    ).catch(err => {
      console.log('sync session sets: expected', expected, 'tracked', cluster.syncs.map(trackedSids),
        'pending', cluster.syncs.map(s => s.stageOne.getSessionTracker().getPendingCount('E1')),
        'entry snapshot', cluster.entry.mill.getSessionSnapshot())
      throw err
    })
  }

  function socketClosed (client: HyperNetClient): Promise<void> {
    const socket = client.getSocket()
    if (socket.destroyed) return Promise.resolve()
    return once(socket, 'close').then(() => undefined)
  }

  afterEach(async () => {
    if (!cluster) return
    for (const client of cluster.clients) client.close()
    await Promise.all(cluster.syncs.map(sync => sync.close()))
    for (const ndb of cluster.ndbs) ndb.close()
    await cluster.entry.kill()
    await cutSyncs()
    await cluster.ndbProxy.cut()
  })

  it('7.1 a killed entry: the session still open gets a voted LEAVE; the restarted entry closes nothing stale and accepts new sessions', async () => {
    cluster = await startCluster()

    const a = await connectClient()
    const b = await connectClient()
    await eventually(async () => {
      const records = await sessionRecords()
      return has(records, 'join', a.sid, false) && has(records, 'join', b.sid, false)
    }, 'JOIN of both clients in history')
    await allSyncsTrack([a.sid, b.sid], 'every sync node to track both sessions')

    // A leaves normally: the entry records the LEAVE in its own segment
    a.client.close()
    await eventually(async () => has(await sessionRecords(), 'leave', a.sid, false), 'the normal LEAVE of A')
    await allSyncsTrack([b.sid], 'every sync node to drop A')

    const killedAt = Date.now()
    await cluster.entry.kill()

    const records = await eventually(async () => {
      const records = await sessionRecords()
      return has(records, 'leave', b.sid, true) && records
    }, 'the voted LEAVE of B')
    expect(Date.now() - killedAt).to.be.at.least(GRACE_MS)
    expect(records.filter(r => r.sid === a.sid)).to.deep.equal([
      { kind: 'join', sid: a.sid, synthetic: false },
      { kind: 'leave', sid: a.sid, synthetic: false },
    ])
    expect(records.filter(r => r.sid === b.sid)).to.deep.equal([
      { kind: 'join', sid: b.sid, synthetic: false },
      { kind: 'leave', sid: b.sid, synthetic: true },
    ])
    await allSyncsTrack([], 'every sync node to drop B')
    const syntheticStamp = cluster.syncs[0].stageOne.getRecentAdvanceSegment('E1')

    // restart with the same NODE_ID on the same port; sync and ndb reconnect on their own
    const entry = startEntryNode({ nodeId: 'E1', quorum: 2, foxPort: cluster.entryPort, host: '127.0.0.1' })
    cluster.entry = entry
    const ndbAttached = storageAttached(entry)
    const continuesFrom = await entry.ready
    await ndbAttached
    expect(continuesFrom).to.be.at.least(syntheticStamp)
    await eventually(() => cluster.syncs.every(sync => !sync.stageOne.getLostEntryDetector().isLost('E1')), 'every sync node to confirm the entry')

    // nothing stale: no session existed to close, and history got no new record
    expect(clientSids()).to.deep.equal([])
    await sleep(2 * GRACE_MS)
    expect(await sessionRecords()).to.deep.equal(records)

    // new sessions are accepted, recorded and tracked
    const c = await connectClient()
    await eventually(async () => has(await sessionRecords(), 'join', c.sid, false), 'JOIN of the new client')
    await allSyncsTrack([c.sid], 'every sync node to track the new session')
    expect(cluster.syncs.every(sync => sync.stageOne.getRecentAdvanceSegment('E1') > syntheticStamp)).to.equal(true)
  })

  it('7.2 an entry cut off from the cluster past the grace period disconnects its sessions on re-init; clients reconnect and JOIN again', async () => {
    cluster = await startCluster()

    const a = await connectClient()
    const b = await connectClient()
    await allSyncsTrack([a.sid, b.sid], 'every sync node to track both sessions')

    // partition: the entry keeps its clients but loses every sync node and the ndb
    await cutSyncs()
    await cluster.ndbProxy.cut()
    await eventually(async () => {
      const records = await sessionRecords()
      return has(records, 'leave', a.sid, true) && has(records, 'leave', b.sid, true)
    }, 'the voted LEAVEs of both sessions')
    // nothing reached the entry: its clients are still connected
    expect(clientSids().sort()).to.deep.equal([a.sid, b.sid].sort())

    // heal the storage link first, so the entry's next segment can be opened, then sync
    const closedA = socketClosed(a.client)
    const closedB = socketClosed(b.client)
    const ndbAttached = storageAttached(cluster.entry)
    await cluster.ndbProxy.heal()
    await ndbAttached
    await healSyncs()

    // re-init reports the committed synthetic segment: the entry drops every client session
    await Promise.all([closedA, closedB])
    await eventually(() => clientSids().length === 0, 'the entry to drop both sessions')

    const a2 = await connectClient()
    const b2 = await connectClient()
    await eventually(async () => {
      const records = await sessionRecords()
      return has(records, 'join', a2.sid, false) && has(records, 'join', b2.sid, false)
    }, 'JOIN of both reconnected clients')
    await allSyncsTrack([a2.sid, b2.sid], 'every sync node to track the new sessions')
  })

  it('7.3 clients active during the partition, sync healed before the ndb: the segment opened meanwhile still resolves', async () => {
    cluster = await startCluster()

    const a = await connectClient()
    await allSyncsTrack([a.sid], 'every sync node to track A')

    await cutSyncs()
    await cluster.ndbProxy.cut()
    await eventually(async () => has(await sessionRecords(), 'leave', a.sid, true), 'the voted LEAVE of A')

    // while partitioned: a new client joins and A publishes, which opens a segment whose BEGIN
    // reaches no storage node
    const c = await connectClient()
    // (the client is disconnected before any answer, so the result is not awaited)
    a.client.publish('app.topic', { n: 1 }, { acknowledge: true }).catch(() => {})
    const closedA = socketClosed(a.client)
    const closedC = socketClosed(c.client)

    // sync first: the entry fences itself while no storage node is attached yet
    await healSyncs()
    await Promise.all([closedA, closedC])
    await eventually(() => clientSids().length === 0, 'the entry to drop both sessions')

    // the ndb attaches: the entry re-sends its open segment, which then resolves
    await cluster.ndbProxy.heal()
    const records = await eventually(async () => {
      const records = await sessionRecords()
      return has(records, 'join', c.sid, false) && has(records, 'leave', c.sid, false) && records
    }, 'JOIN and LEAVE of C in history')
    expect(records.filter(r => r.sid === c.sid).map(r => r.kind)).to.deep.equal(['join', 'leave'])
    // A's own LEAVE from the fencing is a repeat of the voted one, which consumers ignore
    expect(has(records, 'leave', a.sid, false)).to.equal(true)
    await allSyncsTrack([], 'every sync node to track no session')

    const d = await connectClient()
    await eventually(async () => has(await sessionRecords(), 'join', d.sid, false), 'JOIN of a new client')
    await allSyncsTrack([d.sid], 'every sync node to track the new session')
  })

  it('7.4 a minority that loses the entry commits nothing; a majority commits the LEAVEs, and the entry, still seeing one sync node, disconnects the sessions', async () => {
    cluster = await startCluster()

    const a = await connectClient()
    await allSyncsTrack([a.sid], 'every sync node to track A')
    const closedA = socketClosed(a.client)

    // one of three: SYNC3 proposes, the others still see the entry and refuse
    await cluster.syncProxies[2].cut()
    await eventually(() => cluster.syncs[2].stageOne.getLostEntryDetector().isLost('E1'), 'SYNC3 to declare the entry lost')
    await sleep(3 * GRACE_MS)
    expect((await sessionRecords()).filter(r => r.kind === 'leave')).to.deep.equal([])
    expect(clientSids()).to.deep.equal([a.sid])

    // two of three: a quorum
    await cluster.syncProxies[1].cut()
    await eventually(async () => has(await sessionRecords(), 'leave', a.sid, true), 'the voted LEAVE of A')
    // the entry is still attached to SYNC1 and the ndb: the committed LEAVE reaches it live
    await closedA
    await eventually(() => clientSids().length === 0, 'the entry to drop A')
    expect(cluster.syncs[0].stageOne.getLostEntryDetector().isLost('E1')).to.equal(false)

    await healSyncs()
    await eventually(() => cluster.syncs.every(sync => !sync.stageOne.getLostEntryDetector().isLost('E1')), 'every sync node to confirm the entry')
    await allSyncsTrack([], 'every sync node to track no session')
    const b = await connectClient()
    await eventually(async () => has(await sessionRecords(), 'join', b.sid, false), 'JOIN of a new client')
    await allSyncsTrack([b.sid], 'every sync node to track the new session')
  })

  it('7.5 a restarted sync node rebuilds its session set from the entry snapshot', async () => {
    cluster = await startCluster()

    const a = await connectClient()
    const b = await connectClient()
    await allSyncsTrack([a.sid, b.sid], 'every sync node to track both sessions')

    await cluster.syncs[1].close()
    const restarted = await startSync(cluster, 1)
    cluster.syncs[1] = restarted
    await restarted.attached
    expect(trackedSids(restarted).sort()).to.deep.equal([a.sid, b.sid].sort())
    expect(restarted.stageOne.getLostEntryDetector().refusesSynthetic('E1')).to.equal(true)

    // and it follows the sessions from there on
    a.client.close()
    const c = await connectClient()
    await allSyncsTrack([b.sid, c.sid], 'every sync node to drop A and track C')
  })

  it('7.6 two ndb nodes with disjoint shards: the synthetic segment is committed by the shard owner and every sync node drops the sessions', async () => {
    cluster = await startCluster({ NDB1: [0, 1, 2, 3], NDB2: [4, 5, 6, 7] })
    const owner = syntheticShardTag('E1') < 4 ? 'NDB1' : 'NDB2'

    const a = await connectClient()
    const b = await connectClient()
    await eventually(async () => {
      const records = await sessionRecords()
      return has(records, 'join', a.sid, false) && has(records, 'join', b.sid, false)
    }, 'JOIN of both clients in history')
    await allSyncsTrack([a.sid, b.sid], 'every sync node to track both sessions')

    await cluster.entry.kill()
    const records = await eventually(async () => {
      const records = await sessionRecords()
      return has(records, 'leave', a.sid, true) && has(records, 'leave', b.sid, true) && records
    }, 'the voted LEAVEs of both sessions')
    expect(records.filter(r => r.synthetic)).to.have.length(2)
    // committed once, by the owner of the entry's synthetic shard
    const ownerDb = cluster.ndbs[Object.keys(cluster.ndbShards).indexOf(owner)].db
    const synthetic = await ownerDb.all("SELECT msg_id FROM event_history_app WHERE msg_opt LIKE '%synthetic%'")
    expect(synthetic).to.have.length(2)
    // SYNTHETIC_SEGMENT_COMMITTED reached every sync node: no follow-up is pending
    await allSyncsTrack([], 'every sync node to drop both sessions')
    await sleep(2 * GRACE_MS)
    expect((await sessionRecords()).filter(r => r.synthetic)).to.have.length(2)
  })
})
