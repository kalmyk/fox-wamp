const conf_wamp_port = process.env.WAMP_PORT
  || console.log('WAMP_PORT must be defined') || process.exit(1)

const conf_mqtt_port = process.env.MQTT_PORT
  || console.log('MQTT_PORT must be defined') || process.exit(1)

const conf_fox_port = process.env.FOX_PORT
  || console.log('FOX_PORT must be defined') || process.exit(1)

const conf_node_id: string = process.env.NODE_ID
  || console.log('NODE_ID must be defined') || process.exit(1)

const conf_quorum: string = process.env.QUORUM
  || console.log('QUORUM must be defined') || process.exit(1)

// How long to wait for a quorum of sync nodes before reporting it (default 30 s). With
// INIT_ABORT_ON_TIMEOUT=1 the process then exits; otherwise it keeps waiting.
const conf_init_timeout_ms = Number(process.env.INIT_TIMEOUT_MS || INIT_HANDSHAKE_TIMEOUT_MS)
if (!Number.isFinite(conf_init_timeout_ms) || conf_init_timeout_ms <= 0) {
  console.log(`INIT_TIMEOUT_MS must be a positive number of milliseconds, got "${process.env.INIT_TIMEOUT_MS}"`)
  process.exit(1)
}
const conf_init_abort_on_timeout = ['1', 'true'].includes(process.env.INIT_ABORT_ON_TIMEOUT || '')

import { WampGate } from '../../lib/wamp/gate'
import { WampServer } from '../../lib/wamp/transport'
import listenMqttServer from '../../lib/mqtt/transport'
import { MqttGate } from '../../lib/mqtt/gate'
import { startEntryNode } from '../../lib/masterfree/nodes'
import { INIT_HANDSHAKE_TIMEOUT_MS } from '../../lib/masterfree/netengine'

async function main() {
  const node = startEntryNode({ nodeId: conf_node_id, quorum: Number(conf_quorum), foxPort: Number(conf_fox_port) })
  node.router.setLogTrace(true)
  console.log('ENTRY_ID:', conf_node_id, 'listening FOX:', conf_fox_port)

  // clients are accepted once a quorum of sync nodes told the entry where to continue from
  let recentAdvanceSegment: number
  try {
    recentAdvanceSegment = await node.mill.initHandshake(conf_init_timeout_ms)
  } catch (err) {
    if (conf_init_abort_on_timeout) {
      throw err
    }
    console.error('still waiting for a quorum of sync nodes; client ports stay closed until then')
    recentAdvanceSegment = await node.ready
  }
  new WampServer(new WampGate(node.router), { port: Number(conf_wamp_port) })
  listenMqttServer(new MqttGate(node.router), { port: Number(conf_mqtt_port) })
  console.log('=> INIT_ADVANCE_SEGMENTS_COMPLETED', new Date(recentAdvanceSegment).toISOString(), 'listening WAMP:', conf_wamp_port, 'MQTT:', conf_mqtt_port)
  // the realms come from the sync nodes, in INIT_ENTRY_ACCEPTED
  console.log('ENTRY realms:', node.mill.getServedRealms().join(', ') || '(none reported: only sys is served)')
}

main().catch(err => {
  console.error('Error in main:', err)
  process.exit(1)
})
