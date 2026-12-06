import * as net from 'net'
import { once } from 'node:events'
import WebSocket from 'ws'
// @ts-ignore
import { generate } from 'mqtt-packet'

import * as chai from 'chai'; const { expect } = chai

import FoxRouter from '../lib/fox_router'
import { Session } from '../lib/session'
import { SESSION_LEAVE } from '../lib/messages'
import { HyperWSServer } from '../lib/hyper/ws_transport'
import { FoxGate } from '../lib/hyper/gate'

// session-lifecycle-events 6.2: session.disconnect() (a committed SESSION_LEAVE for a session
// still connected) closes the client connection on every transport, and the transport's close
// handler removes the session, so it leaves its realm. hyper.net is covered in test/78.

async function eventually<T> (check: () => T | undefined | false, what: string, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const result = check()
    if (result) return result as T
    if (Date.now() > deadline) throw new Error('timed out waiting for ' + what)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

const MQTT_CONNECT = generate({ cmd: 'connect', protocolId: 'MQTT', protocolVersion: 4, clean: true, clientId: 'c1', keepalive: 0 })
const MQTT_CONNACK = 0x20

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

describe('80.transport_disconnect', function (this: Mocha.Suite) {
  this.timeout(10000)

  let router: FoxRouter
  let closers: Array<() => void>

  beforeEach(() => {
    router = new FoxRouter()
    closers = []
  })

  afterEach(() => {
    closers.forEach(close => close())
  })

  function sessionOf (protocol: string, joined: boolean): Promise<Session> {
    return eventually(
      () => Array.from(router._sessions.values()).find(s => s.getGateProtocol() === protocol && (!joined || !!s.realm)),
      protocol + ' session'
    )
  }

  // Disconnects the session from the server side; resolves once the client saw the close, the
  // router dropped the session and, if it had joined one, the realm reported the leave.
  async function disconnectFromServer (session: Session, clientClosed: Promise<unknown>): Promise<void> {
    const left = session.realm
      ? new Promise<void>(resolve => session.realm!.on(SESSION_LEAVE, (s: Session) => { if (s === session) resolve() }))
      : Promise.resolve()
    await session.disconnect()
    await clientClosed
    await left
    await eventually(() => !router._sessions.has(session.sessionId), 'the router to remove the session')
  }

  it('wamp.2.json (WebSocket)', async () => {
    const port = await freePort()
    const server = router.listenWAMP({ port, host: '127.0.0.1' })
    closers.push(() => server.close())
    await once(server, 'listening')

    const ws = new WebSocket(`ws://127.0.0.1:${port}`, 'wamp.2.json')
    closers.push(() => ws.terminate())
    await once(ws, 'open')
    ws.send(JSON.stringify([1, 'app', { roles: { subscriber: {} } }]))
    const [welcome] = await once(ws, 'message')
    expect(JSON.parse(welcome.toString())[0]).to.equal(2)

    await disconnectFromServer(await sessionOf('wamp.2.json', true), once(ws, 'close'))
  })

  it('mqtt.socket (TCP)', async () => {
    const port = await freePort()
    const server: net.Server = router.listenMQTT({ port, host: '127.0.0.1' })
    closers.push(() => server.close())
    await once(server, 'listening')

    const socket = net.connect(port, '127.0.0.1')
    closers.push(() => socket.destroy())
    await once(socket, 'connect')
    socket.write(MQTT_CONNECT)
    const [connack] = await once(socket, 'data')
    expect(connack[0]).to.equal(MQTT_CONNACK)

    await disconnectFromServer(await sessionOf('mqtt.socket', true), once(socket, 'close'))
  })

  it('mqtt.web.socket (WebSocket)', async () => {
    const port = await freePort()
    const server = router.listenWsMQTT({ port, host: '127.0.0.1' })
    closers.push(() => server.close())
    await once(server, 'listening')

    const ws = new WebSocket(`ws://127.0.0.1:${port}`, 'mqtt')
    closers.push(() => ws.terminate())
    await once(ws, 'open')
    ws.send(MQTT_CONNECT)
    const [connack] = await once(ws, 'message')
    expect(connack[0]).to.equal(MQTT_CONNACK)

    await disconnectFromServer(await sessionOf('mqtt.web.socket', true), once(ws, 'close'))
  })

  it('hyper.ws (WebSocket)', async () => {
    const port = await freePort()
    const server = HyperWSServer(new FoxGate(router), { port, host: '127.0.0.1' })
    closers.push(() => server.close())
    await once(server, 'listening')

    const ws = new WebSocket(`ws://127.0.0.1:${port}`)
    closers.push(() => ws.terminate())
    await once(ws, 'open')

    await disconnectFromServer(await sessionOf('hyper.ws', false), once(ws, 'close'))
  })
})
