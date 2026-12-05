import * as net from 'net'
import { once } from 'node:events'

import * as chai from 'chai'; const { expect } = chai

import { Config } from '../lib/masterfree/config'
import { HyperNetClient } from '../lib/hyper/net_transport'
import { Event } from '../lib/masterfree/hyper.h'
import {
  startEntryNode, startSyncNode, startStorageNode,
  EntryNodeHandle, SyncNodeHandle, StorageNodeHandle,
} from '../lib/masterfree/nodes'

// session-lifecycle-events group 7: a whole masterfree cluster (one entry, three sync nodes,
// one ndb) started with the same functions as bin/masterfree/*.ts, over real sockets.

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
  syncProxy: TcpProxy
  ndbProxy: TcpProxy
  entry: EntryNodeHandle
  syncs: SyncNodeHandle[]
  ndb: StorageNodeHandle
  clients: HyperNetClient[]
}

describe('79.session_lifecycle_e2e', function (this: Mocha.Suite) {
  this.timeout(40000)

  let cluster: Cluster

  function makeConfig (entryPort: number, syncPorts: number[]): Config {
    const config = new Config()
    const syncNodes: any = {}
    SYNC_IDS.forEach((id, i) => { syncNodes[id] = { host: '127.0.0.1', port: syncPorts[i] } })
    ;(config as any).config = {
      entryNodes: { E1: { host: '127.0.0.1', port: entryPort } },
      syncNodes,
      eventNodes: { NDB1: { shards: [0, 1, 2, 3, 4, 5, 6, 7] } },
      syncQuorum: 2,
      sessionLeaveGraceMs: GRACE_MS,
    }
    return config
  }

  // Resolves on the next STORAGE_NODE_CONNECTED the ndb announces to the entry: its pipes are set.
  function storageAttached (entry: EntryNodeHandle): Promise<void> {
    return new Promise(resolve => {
      entry.mill.getSysApi().subscribe(Event.STORAGE_NODE_CONNECTED, () => resolve())
    })
  }

  async function startCluster (): Promise<Cluster> {
    const entryPort = await freePort()
    const syncProxy = new TcpProxy(await freePort(), entryPort)
    const ndbProxy = new TcpProxy(await freePort(), entryPort)
    const syncPorts = [await freePort(), await freePort(), await freePort()]
    await syncProxy.heal()
    await ndbProxy.heal()

    const entry = startEntryNode({ nodeId: 'E1', quorum: 2, foxPort: entryPort, host: '127.0.0.1' })
    await entry.listening
    const ndbAttached = storageAttached(entry)

    const syncConfig = makeConfig(syncProxy.port, syncPorts)
    const syncs = await Promise.all(SYNC_IDS.map(nodeId => startSyncNode({ nodeId, config: syncConfig, reconnectDelay: RECONNECT_MS })))
    const ndb = await startStorageNode({ nodeId: 'NDB1', dbFile: ':memory:', config: makeConfig(ndbProxy.port, syncPorts), reconnectDelay: RECONNECT_MS })

    await Promise.all([...syncs.map(s => s.attached), ndb.attached, entry.ready, ndbAttached])
    return { entryPort, syncProxy, ndbProxy, entry, syncs, ndb, clients: [] }
  }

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

  async function sessionRecords (): Promise<SessionRecord[]> {
    const exists = await cluster.ndb.db.get("SELECT name FROM sqlite_master WHERE name = 'event_history_app'")
    if (!exists) return []
    const rows = await cluster.ndb.db.all(
      "SELECT msg_uri, msg_body, msg_opt FROM event_history_app WHERE msg_uri LIKE '$fox.session.%' ORDER BY msg_id"
    )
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
    for (const sync of cluster.syncs) sync.close()
    cluster.ndb.close()
    await cluster.entry.kill()
    await cluster.syncProxy.cut()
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
    await cluster.syncProxy.cut()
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
    await cluster.syncProxy.heal()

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
})
