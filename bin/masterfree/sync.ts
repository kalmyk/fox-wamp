const conf_config_file = process.env.CONFIG
  || console.log('CONFIG file name must be defined') || process.exit(1)

const conf_node_id = process.env.NODE_ID
  || console.log('NODE_ID must be defined') || process.exit(1)

import { getConfigInstance } from '../../lib/masterfree/config'
import { startSyncNode } from '../../lib/masterfree/nodes'

const config = getConfigInstance()

config.loadConfigFile(conf_config_file).then(async () => {
  const node = await startSyncNode({ nodeId: conf_node_id, config })
  node.router.setLogTrace(true)
  console.log('SYNC_ID:', conf_node_id, 'Listening FOX port:', config.getSyncById(conf_node_id).port)
}).catch((err) => {
  console.error('Error loading:', err)
  process.exit(1)
})
