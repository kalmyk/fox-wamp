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

import { WampGate } from '../../lib/wamp/gate'
import { WampServer } from '../../lib/wamp/transport'
import listenMqttServer from '../../lib/mqtt/transport'
import { MqttGate } from '../../lib/mqtt/gate'
import { startEntryNode } from '../../lib/masterfree/nodes'

async function main() {
  const node = startEntryNode({ nodeId: conf_node_id, quorum: Number(conf_quorum), foxPort: Number(conf_fox_port) })
  node.router.setLogTrace(true)
  console.log('ENTRY_ID:', conf_node_id, 'listening FOX:', conf_fox_port)

  // clients are accepted once a quorum of sync nodes told the entry where to continue from
  const recentAdvanceSegment = await node.ready
  new WampServer(new WampGate(node.router), { port: Number(conf_wamp_port) })
  listenMqttServer(new MqttGate(node.router), { port: Number(conf_mqtt_port) })
  console.log('=> INIT_ADVANCE_SEGMENTS_COMPLETED', new Date(recentAdvanceSegment).toISOString(), 'listening WAMP:', conf_wamp_port, 'MQTT:', conf_mqtt_port)
}

main().catch(err => {
  console.error('Error in main:', err)
  process.exit(1)
})
