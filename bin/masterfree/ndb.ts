const conf_db_file = process.env.DB_FILE
  || console.log('DB_FILE must be defined') || process.exit(1)

const conf_config_file = process.env.CONFIG
  || console.log('CONFIG file name must be defined') || process.exit(1)

const conf_node_id = process.env.NODE_ID
  || console.log('NODE_ID must be defined') || process.exit(1)

import { getConfigInstance } from '../../lib/masterfree/config'
import { startStorageNode } from '../../lib/masterfree/nodes'

const config = getConfigInstance()

config.loadConfigFile(conf_config_file).then(async () => {
  const node = await startStorageNode({
    nodeId: conf_node_id,
    dbFile: conf_db_file,
    config,
    onEntryAttachError: () => process.exit(1),
  })
  node.router.setLogTrace(true)
  console.log('connect function started')
}).catch((err) => {
  console.error('ERROR:', err, err && err.stack)
  process.exit(1)
})
