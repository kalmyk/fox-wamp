import * as net from 'net'
import { once } from 'node:events'
import * as sqlite from 'sqlite'

import { Router } from '../router'
import { BaseRealm, BaseEngine } from '../realm'
import { FoxGate } from '../hyper/gate'
import { HyperNetClient, listenHyperNetServer } from '../hyper/net_transport'
import { DbFactory } from '../sqlite/dbfactory'
import { ProjectionListener } from '../sqlite/projection_listener'
import { Config } from './config'
import { keyDate, ProduceId } from './makeid'
import { INIT_ADVANCE_SEGMENTS_COMPLETED, NetEngine, NetEngineMill } from './netengine'
import { EventStorageTask } from './storage'
import { StageOneTask, StageTwoTask } from './synchronizer'
import { INTRA_REALM_NAME } from './hyper.h'

// Startup of the masterfree node processes (bin/masterfree/{entry,sync,ndb}.ts), as functions
// so tests can run a whole cluster in one process over real sockets.

export type LinkOptions = {
  // Delay before an outbound link to another node reconnects (HyperNetClient default 1000).
  reconnectDelay?: number
}

function startServer (router: Router, port: number, host?: string): { server: net.Server, sockets: Set<net.Socket> } {
  const server = listenHyperNetServer(new FoxGate(router), host ? { port, host } : { port })
  const sockets: Set<net.Socket> = new Set()
  server.on('connection', (socket: net.Socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  return { server, sockets }
}

// Runs setup on every (re)connect of the link. The returned promise resolves once the first
// setup completed: the link is attached.
function onEveryOpen (client: HyperNetClient, setup: () => Promise<void>): Promise<void> {
  return new Promise<void>(resolve => {
    client.onopen(async () => {
      await setup()
      resolve()
    })
  })
}

// --- entry ---

export type EntryNodeOptions = {
  nodeId: string
  quorum: number
  foxPort: number
  host?: string
}

export type EntryNodeHandle = {
  router: Router
  mill: NetEngineMill
  server: net.Server
  // Resolves once a quorum of sync nodes accepted this entry (INIT_ADVANCE_SEGMENTS_COMPLETED),
  // with the stamp the entry continues from.
  ready: Promise<number>
  listening: Promise<void>
  // Stops listening and drops every connection at once, with no goodbye: a crash as seen by
  // the other nodes and by clients. Resolves once the port is free again.
  kill (): Promise<void>
}

export function startEntryNode (options: EntryNodeOptions): EntryNodeHandle {
  const router = new Router()
  router.setId(options.nodeId)
  // An entry has no config of its own: until its sync nodes report the cluster's realms in
  // INIT_ENTRY_ACCEPTED (NetEngineMill), only the intra-cluster realm can be opened.
  router.setAllowedRealms([INTRA_REALM_NAME])
  const mill = new NetEngineMill(router, options.quorum)
  router.createRealm = (): BaseRealm => new BaseRealm(router, new NetEngine(mill))

  const ready = new Promise<number>(resolve => {
    mill.once(INIT_ADVANCE_SEGMENTS_COMPLETED, (recentAdvanceStamp: number) => resolve(recentAdvanceStamp))
  })
  const { server, sockets } = startServer(router, options.foxPort, options.host)
  const listening = once(server, 'listening').then(() => undefined)

  return {
    router,
    mill,
    server,
    ready,
    listening,
    kill () {
      const closed = new Promise<void>(resolve => server.close(() => resolve()))
      for (const socket of sockets) {
        socket.destroy()
      }
      return closed
    },
  }
}

// --- sync ---

export type SyncNodeOptions = LinkOptions & {
  nodeId: string
  config: Config
  // Delay before a failed session snapshot of an entry is requested again.
  snapshotRetryDelay?: number
  // How long a session snapshot request may take before it is retried.
  snapshotTimeout?: number
}

const SNAPSHOT_RETRY_DELAY_MS = 1000

export type SyncNodeHandle = {
  router: Router
  sysRealm: BaseRealm
  stageOne: StageOneTask
  server: net.Server
  // Outbound links: to every entry node (by entry id) and to every peer sync node.
  entryLinks: Map<string, HyperNetClient>
  peerLinks: Map<string, HyperNetClient>
  // Resolves once every outbound link completed its first setup.
  attached: Promise<void>
  // Resolves once the port is free again.
  close (): Promise<void>
}

export async function startSyncNode (options: SyncNodeOptions): Promise<SyncNodeHandle> {
  const { nodeId, config } = options
  const nodeConf = config.getSyncById(nodeId)
  const syncNodes = config.getSyncNodes()
  // required, and sent to every entry: a config without a valid list stops the node here
  const realms = config.getRealms()

  const router = new Router()
  router.setId(nodeId)
  const sysRealm = new BaseRealm(router, new BaseEngine())
  await router.initRealm(INTRA_REALM_NAME, sysRealm)

  const stageOne = new StageOneTask(sysRealm, nodeId, config.getSyncQuorum(), Object.keys(syncNodes), {
    sessionLeaveGraceMs: config.getSessionLeaveGraceMs(nodeId),
    snapshotTimeoutMs: options.snapshotTimeout,
    realms,
  })
  const prefixTimer = stageOne.startActualizePrefixTimer()

  const { server, sockets } = startServer(router, Number(nodeConf.port), nodeConf.host)
  await once(server, 'listening')

  const attached: Promise<void>[] = []
  const peerLinks: Map<string, HyperNetClient> = new Map()
  for (const peerId of Object.keys(syncNodes)) {
    if (peerId === nodeId) {
      continue // do not listen to own realm
    }
    const peerConf = syncNodes[peerId]
    const client = new HyperNetClient({ host: peerConf.host, port: Number(peerConf.port), reconnectDelay: options.reconnectDelay })
    attached.push(onEveryOpen(client, async () => {
      await client.login({ realm: INTRA_REALM_NAME })
      console.log('login successful', peerId, peerConf.host, peerConf.port)
      await stageOne.listenPeerStageOne(client)
    }))
    client.connect().catch(() => {})
    peerLinks.set(peerId, client)
  }

  const entryLinks: Map<string, HyperNetClient> = new Map()
  const refreshTimers: Map<string, ReturnType<typeof setTimeout>> = new Map()
  // Bumped on every close of a link (and on close()): a snapshot request still in flight from
  // before does not schedule a retry for a connection that is gone.
  const linkGeneration: Map<string, number> = new Map()
  let stopped = false
  const stopRefresh = (entryId: string) => {
    clearTimeout(refreshTimers.get(entryId))
    refreshTimers.delete(entryId)
  }
  const entryNodes = config.getEntryNodes() || {}
  for (const entryId of Object.keys(entryNodes)) {
    const entryConf = entryNodes[entryId]
    const client = new HyperNetClient({ host: entryConf.host, port: Number(entryConf.port), reconnectDelay: options.reconnectDelay })
    linkGeneration.set(entryId, 0)
    // Until a snapshot succeeds the link does not count as seeing the entry, so a failed one is
    // retried for as long as the link stays open.
    const refresh = async (): Promise<void> => {
      const generation = linkGeneration.get(entryId)
      if (await stageOne.refreshSessions(client, entryId)) {
        return
      }
      if (stopped || generation !== linkGeneration.get(entryId)) {
        return
      }
      stopRefresh(entryId)
      refreshTimers.set(entryId, setTimeout(() => {
        refreshTimers.delete(entryId)
        refresh().catch(() => {})
      }, options.snapshotRetryDelay ?? SNAPSHOT_RETRY_DELAY_MS))
    }
    attached.push(onEveryOpen(client, async () => {
      await client.login({ realm: INTRA_REALM_NAME })
      console.log('login successful', entryId, entryConf.host, entryConf.port)
      await stageOne.listenEntry(client, entryId)
      await refresh()
    }))
    client.onclose(() => {
      linkGeneration.set(entryId, linkGeneration.get(entryId)! + 1)
      stopRefresh(entryId)
      stageOne.entryLinkClosed(entryId)
    })
    client.connect().catch(() => {})
    entryLinks.set(entryId, client)
  }

  return {
    router,
    sysRealm,
    stageOne,
    server,
    entryLinks,
    peerLinks,
    attached: Promise.all(attached).then(() => undefined),
    close () {
      stopped = true
      clearInterval(prefixTimer)
      for (const entryId of Array.from(refreshTimers.keys())) {
        stopRefresh(entryId)
      }
      stageOne.getLostEntryDetector().stopAll()
      for (const link of [...entryLinks.values(), ...peerLinks.values()]) {
        link.close()
      }
      const closed = new Promise<void>(resolve => server.close(() => resolve()))
      for (const socket of sockets) {
        socket.destroy()
      }
      return closed
    },
  }
}

// --- ndb (event storage) ---

export type StorageNodeOptions = LinkOptions & {
  nodeId: string
  dbFile: string
  config: Config
  // Called when attaching to an entry fails (bin/masterfree/ndb.ts exits the process).
  onEntryAttachError?: (entryId: string, err: any) => void
}

export type StorageNodeHandle = {
  router: Router
  db: sqlite.Database
  storage: EventStorageTask
  stageTwo: StageTwoTask
  entryLinks: Map<string, HyperNetClient>
  syncLinks: Map<string, HyperNetClient>
  // Resolves once every outbound link completed its first setup.
  attached: Promise<void>
  close (): void
}

export async function startStorageNode (options: StorageNodeOptions): Promise<StorageNodeHandle> {
  const { nodeId, config } = options
  config.validateShardsForNode(nodeId)
  const shards = config.findShardsForNode(nodeId)
  if (shards.length === 0) {
    throw Error(`NODE_ID="${nodeId}" not found in eventNodes — cannot start without shard configuration`)
  }

  const router = new Router()
  router.setId(nodeId)
  const sysRealm = await router.getRealm(INTRA_REALM_NAME)

  const dbFactory = new DbFactory('')
  const db = await dbFactory.openMainDatabase(options.dbFile)

  const storage = new EventStorageTask(sysRealm, dbFactory, { shards }, nodeId)
  const stageTwo = new StageTwoTask(sysRealm, config.getSyncQuorum())

  const makeId = new ProduceId(() => keyDate(new Date()))
  new ProjectionListener(dbFactory, db, makeId)

  const attached: Promise<void>[] = []
  const syncLinks: Map<string, HyperNetClient> = new Map()
  const syncNodes = config.getSyncNodes() || {}
  for (const syncId of Object.keys(syncNodes)) {
    const syncConf = syncNodes[syncId]
    const client = new HyperNetClient({ host: syncConf.host, port: Number(syncConf.port), reconnectDelay: options.reconnectDelay })
    attached.push(onEveryOpen(client, async () => {
      await client.login({ realm: INTRA_REALM_NAME })
      console.log('login successful', syncId, syncConf.host, syncConf.port)
      await stageTwo.listenStageOne(client)
      await storage.listenStageOne(client)
    }))
    client.connect().catch(() => {})
    syncLinks.set(syncId, client)
  }

  const entryLinks: Map<string, HyperNetClient> = new Map()
  const entryNodes = config.getEntryNodes() || {}
  for (const entryId of Object.keys(entryNodes)) {
    const entryConf = entryNodes[entryId]
    const client = new HyperNetClient({ host: entryConf.host, port: Number(entryConf.port), reconnectDelay: options.reconnectDelay })
    attached.push(onEveryOpen(client, async () => {
      await client.login({ realm: INTRA_REALM_NAME })
      console.log('login successful', entryId, entryConf.host, entryConf.port)
      try {
        await storage.listenEntry(client, entryId)
      } catch (err) {
        console.error('Failed to attach gate listener:', entryId, (err as any) && (err as any).message)
        options.onEntryAttachError?.(entryId, err)
      }
    }))
    client.connect().catch(() => {})
    entryLinks.set(entryId, client)
  }

  return {
    router,
    db,
    storage,
    stageTwo,
    entryLinks,
    syncLinks,
    attached: Promise.all(attached).then(() => undefined),
    close () {
      for (const link of [...entryLinks.values(), ...syncLinks.values()]) {
        link.close()
      }
    },
  }
}
