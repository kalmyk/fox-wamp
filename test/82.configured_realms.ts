import * as net from 'net'
import { once } from 'node:events'
import WebSocket from 'ws'
// @ts-ignore
import { generate } from 'mqtt-packet'

import * as chai from 'chai'; const { expect } = chai

import { Router } from '../lib/router'
import { FoxGate } from '../lib/hyper/gate'
import { WampGate } from '../lib/wamp/gate'
import { WampServer } from '../lib/wamp/transport'
import { MqttGate } from '../lib/mqtt/gate'
import listenMqttServer from '../lib/mqtt/transport'
import { HyperNetClient, listenHyperNetServer } from '../lib/hyper/net_transport'
import { errorCodes } from '../lib/realm_error'
import { Config } from '../lib/masterfree/config'
import { startEntryNode, startSyncNode } from '../lib/masterfree/nodes'
import { StageOneTask } from '../lib/masterfree/synchronizer'
import { startKvNode } from '../lib/masterfree/kvnode'

// configured-realms 1.6: a router limited to a list of realms refuses the others on every gate;
// a router without a list creates realms on demand; an invalid realm name is refused, not left
// unanswered.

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

const WAMP_WELCOME = 2
const WAMP_ABORT = 3
const CONNACK_NOT_AUTHORIZED = 5

describe('82.configured_realms', function (this: Mocha.Suite) {
  this.timeout(10000)

  let router: Router
  let closers: Array<() => void>

  beforeEach(() => {
    router = new Router()
    closers = []
  })

  afterEach(() => {
    closers.forEach(close => close())
  })

  async function wampHello (realm: string): Promise<any[]> {
    const port = await freePort()
    const server = new WampServer(new WampGate(router), { port, host: '127.0.0.1' })
    closers.push(() => server.close())
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, 'wamp.2.json')
    closers.push(() => ws.terminate())
    await once(ws, 'open')
    ws.send(JSON.stringify([1, realm, { roles: { subscriber: {} } }]))
    const [reply] = await once(ws, 'message')
    return JSON.parse(reply.toString())
  }

  // CONNACK return code; the realm rides in the user name as user@realm
  async function mqttConnect (realm: string): Promise<number> {
    const port = await freePort()
    const server: net.Server = listenMqttServer(new MqttGate(router), { port, host: '127.0.0.1' })
    closers.push(() => server.close())
    await once(server, 'listening')
    const socket = net.connect(port, '127.0.0.1')
    closers.push(() => socket.destroy())
    await once(socket, 'connect')
    socket.write(generate({ cmd: 'connect', protocolId: 'MQTT', protocolVersion: 4, clean: true, clientId: 'c1', keepalive: 0, username: 'joe@' + realm }))
    const [connack] = await once(socket, 'data')
    expect(connack[0]).to.equal(0x20)
    return connack[3]
  }

  async function hyperLogin (realm: string): Promise<any> {
    const port = await freePort()
    const server = listenHyperNetServer(new FoxGate(router), { port, host: '127.0.0.1' })
    closers.push(() => server.close())
    await once(server, 'listening')
    const client = new HyperNetClient({ host: '127.0.0.1', port, maxReconnectAttempts: 0 })
    closers.push(() => client.close())
    await client.connect()
    return client.login({ realm }).then(() => 'ok', (err: any) => err)
  }

  describe('with a list', () => {
    beforeEach(() => router.setAllowedRealms(['app']))

    it('WAMP: an unlisted realm gets ABORT wamp.error.no_such_realm and is not created', async () => {
      const reply = await wampHello('ap')
      expect(reply[0]).to.equal(WAMP_ABORT)
      expect(reply[2]).to.equal('wamp.error.no_such_realm')
      expect(router.findRealm('ap')).to.equal(undefined)
    })

    it('WAMP: a listed realm is served', async () => {
      expect((await wampHello('app'))[0]).to.equal(WAMP_WELCOME)
    })

    it('WAMP: after a successful authentication, an unlisted realm still gets ABORT wamp.error.no_such_realm', async () => {
      const port = await freePort()
      const gate = new WampGate(router)
      gate.setAuthHandler({
        getAuthMethods: () => ['testonly'],
        testonly_auth: (realm: string, details: any, secret: string, extra: any, callback: any) =>
          secret === details.authid + '-secret' ? callback() : callback('authorization_failed'),
      })
      const server = new WampServer(gate, { port, host: '127.0.0.1' })
      closers.push(() => server.close())
      const ws = new WebSocket(`ws://127.0.0.1:${port}`, 'wamp.2.json')
      closers.push(() => ws.terminate())
      await once(ws, 'open')
      const next = async () => JSON.parse((await once(ws, 'message'))[0].toString())

      ws.send(JSON.stringify([1, 'ap', { authid: 'joe', authmethods: ['testonly'] }]))
      expect((await next())[0]).to.equal(4, 'CHALLENGE')
      ws.send(JSON.stringify([5, 'joe-secret', {}]))
      const reply = await next()
      expect([reply[0], reply[2]]).to.deep.equal([WAMP_ABORT, 'wamp.error.no_such_realm'])
      expect(router.findRealm('ap')).to.equal(undefined)
    })

    it('MQTT: a realm name with an underscore is reachable as user@realm', async () => {
      router.setAllowedRealms(['my_app'])
      expect(await mqttConnect('my_app')).to.equal(0)
      expect(router.findRealm('my_app')).to.not.equal(undefined)
    })

    it('MQTT: an unlisted realm gets CONNACK 5; a listed one is accepted', async () => {
      expect(await mqttConnect('ap')).to.equal(CONNACK_NOT_AUTHORIZED)
      expect(router.findRealm('ap')).to.equal(undefined)
      expect(await mqttConnect('app')).to.equal(0)
    })

    it('hyper: LOGIN to an unlisted realm gets an error reply; a listed one succeeds', async () => {
      const err = await hyperLogin('ap')
      expect(err.code).to.equal(errorCodes.ERROR_NO_SUCH_REALM)
      expect(router.findRealm('ap')).to.equal(undefined)
      expect(await hyperLogin('app')).to.equal('ok')
    })

    it('a realm that already exists is served though it is not listed', async () => {
      await router.initRealm('sys', router.createRealm('sys'))
      expect(await hyperLogin('sys')).to.equal('ok')
    })

    it('getRealm() refuses with ERROR_NO_SUCH_REALM', async () => {
      const err = await router.getRealm('ap').then(() => null, (e: any) => e)
      expect(err.code).to.equal(errorCodes.ERROR_NO_SUCH_REALM)
    })
  })

  describe('Config.getRealms() (2.1)', () => {
    const configWith = (raw: any) => {
      const config = new Config()
      ;(config as any).config = raw
      return config
    }

    it('is required, and must not be empty', () => {
      expect(() => configWith({}).getRealms()).to.throw(/realms is required/)
      expect(() => configWith({ realms: [] }).getRealms()).to.throw(/at least one realm/)
    })

    it('returns the list, and the allowed list adds sys', () => {
      expect(configWith({ realms: ['app', 'b_2'] }).getRealms()).to.deep.equal(['app', 'b_2'])
      expect(configWith({ realms: ['app'] }).getAllowedRealms()).to.deep.equal(['app', 'sys'])
    })

    it('rejects a broken list with a message naming the problem', () => {
      expect(() => configWith({ realms: 'app' }).getRealms()).to.throw(/must be an array/)
      expect(() => configWith({ realms: ['App'] }).getRealms()).to.throw(/invalid realm name "App"/)
      expect(() => configWith({ realms: ['sys'] }).getRealms()).to.throw(/intra-cluster realm/)
      expect(() => configWith({ realms: ['app', 'app'] }).getRealms()).to.throw(/listed twice/)
    })
  })

  describe('entry node (2.2): realms come from its sync nodes', () => {
    async function startEntry () {
      const port = await freePort()
      const node = startEntryNode({ nodeId: 'E1', quorum: 2, foxPort: port, host: '127.0.0.1' })
      closers.push(() => { node.kill() })
      await node.listening
      router = node.router
      return node
    }

    it('serves only sys until a sync node reports the realms; then the listed ones', async () => {
      const node = await startEntry()
      expect(await hyperLogin('sys')).to.equal('ok')
      expect((await hyperLogin('app')).code).to.equal(errorCodes.ERROR_NO_SUCH_REALM)

      // a sync node connects: StageOneTask.listenEntry sends INIT_ENTRY_ACCEPTED with its list
      const sysRealm = node.router.findRealm('sys')!
      const sync = new StageOneTask(sysRealm, 'S1', 2, ['S1', 'S2'], { realms: ['app'] })
      await sync.listenEntry(sysRealm.buildApi(), 'E1')
      await new Promise(resolve => setTimeout(resolve, 5))

      expect(node.mill.getServedRealms()).to.deep.equal(['app'])
      expect(await hyperLogin('app')).to.equal('ok')
      expect((await hyperLogin('ap')).code).to.equal(errorCodes.ERROR_NO_SUCH_REALM)
    })

    it('serves the union of differing lists, and a sync node\'s newer list replaces its older one', async () => {
      const node = await startEntry()
      const accept = (syncNodeId: string, realms: string[]) =>
        node.mill.event_init_entry_accepted({ syncNodeId, advanceOwner: 'E1', lastSeenAdvanceId: 0, realms }, {})
      accept('S1', ['app'])
      accept('S2', ['app', 'billing'])
      expect(node.mill.getServedRealms()).to.deep.equal(['app', 'billing'])
      expect(await hyperLogin('billing')).to.equal('ok')

      // S2 restarted without billing; S1 never listed it: no longer opened (already open: kept)
      accept('S2', ['app'])
      expect(node.mill.getServedRealms()).to.deep.equal(['app'])
      expect(await hyperLogin('billing')).to.equal('ok', 'an open realm stays served')
      expect((await hyperLogin('reports')).code).to.equal(errorCodes.ERROR_NO_SUCH_REALM)
    })
  })

  describe('a masterfree node without a list does not start', () => {
    it('sync node', async () => {
      const config = new Config()
      ;(config as any).config = { syncNodes: { S1: { host: '127.0.0.1', port: String(await freePort()) } } }
      const err = await startSyncNode({ nodeId: 'S1', config }).then(node => node.close().then(() => null), (e: Error) => e)
      expect(err && err.message).to.match(/realms is required/)
    })

    it('KV node', async () => {
      const config = new Config()
      ;(config as any).config = { dbNodes: { KV1: { host: '127.0.0.1', port: String(await freePort()), storage: ['*:#'] } } }
      const err = await startKvNode({ nodeId: 'KV1', dbFile: ':memory:', config }).then(node => { node.close(); return null }, (e: Error) => e)
      expect(err && err.message).to.match(/realms is required/)
    })
  })

  // the single-process routers never get a list
  describe('basic router, without a list', () => {
    it('any valid realm is created on login', async () => {
      expect((await wampHello('anything'))[0]).to.equal(WAMP_WELCOME)
      expect(router.findRealm('anything')).to.not.equal(undefined)
    })

    it('an invalid realm name is refused on every gate instead of left unanswered', async () => {
      const reply = await wampHello('Bad-Name')
      expect([reply[0], reply[2]]).to.deep.equal([WAMP_ABORT, 'wamp.error.no_such_realm'])
      expect((await hyperLogin('Bad-Name')).code).to.equal(errorCodes.ERROR_NO_SUCH_REALM)
    })
  })
})
