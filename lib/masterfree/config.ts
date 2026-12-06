import { promises as fsp } from 'fs'
import { TOTAL_SHARDS_COUNT } from './netengine'
import { defaultParse, match } from '../topic_pattern'
import { validateRealmName } from '../router'
import { INTRA_REALM_NAME } from './hyper.h'

// A dbNodes.<id>.storage entry is "<realm>:<key-pattern>", split on the first ':'.
// realm is matched exact-or-'*'; key-pattern is parsed/matched with the same
// defaultParse()/match() functions already used for projection uri_pattern matching
// (see openspec/changes/add-kv-node-topology/design.md Decision 2) — no second
// pattern-matching implementation for this concept.
export function parseStoragePattern (pattern: string): { realm: string; keyPattern: string[] } {
  const idx = pattern.indexOf(':')
  const realm = idx === -1 ? pattern : pattern.slice(0, idx)
  const keyPatternStr = idx === -1 ? '' : pattern.slice(idx + 1)
  return { realm, keyPattern: defaultParse(keyPatternStr) }
}

export class Config {
  private config: any = {}

  async loadConfigFile (configFileName: string) {
    return fsp
      .readFile(configFileName)
      .then(body => {
        this.config = JSON.parse(body.toString())
      })
  }

  // get(key: string) {
  //   return this.config[key]
  // }

  // set(key: string, value) {
  //   this.config[key] = value
  // }

  getEntryNodes () {
    return this.config.entryNodes
  }

  getSyncNodes () {
    return this.config.syncNodes
  }

  getSyncById (nodeId: string) {
    const result = this.config.syncNodes[nodeId]
    if (!result) {
      throw Error('Sync node with id ' + nodeId + ' not found')
    }
    return result
  }

  getGateById (nodeId: string) {
    const result = this.config.entryNodes[nodeId]
    if (!result) {
      throw Error('Entry node with id ' + nodeId + ' not found')
    }
    return result
  }

  // Grace period before a sync node declares a disconnected entry lost and proposes its
  // synthetic SESSION_LEAVE segment. A syncNodes.<id> value overrides the cluster-wide one.
  // 0 or absent means detection is off.
  getSessionLeaveGraceMs (syncNodeId?: string): number {
    const node = syncNodeId && this.config.syncNodes ? this.config.syncNodes[syncNodeId] : undefined
    const value = node && node.sessionLeaveGraceMs !== undefined
      ? node.sessionLeaveGraceMs
      : this.config.sessionLeaveGraceMs
    if (value === undefined || value === null) return 0
    if (!Number.isFinite(value) || value < 0) {
      throw Error(`sessionLeaveGraceMs must be a non-negative number, got ${value}`)
    }
    return value
  }

  // The application realms the cluster serves (configured-realms); required. Entry and KV nodes
  // refuse a login to any other realm. The intra-cluster `sys` realm is always served and is
  // not listed here.
  getRealms (): string[] {
    const realms = this.config.realms
    if (realms === undefined || realms === null) {
      throw Error('realms is required: list the application realms the cluster serves, e.g. "realms": ["myapp"]')
    }
    if (!Array.isArray(realms)) {
      throw Error(`realms must be an array of realm names, got ${JSON.stringify(realms)}`)
    }
    if (realms.length === 0) {
      throw Error('realms must list at least one realm')
    }
    const seen = new Set<string>()
    for (const name of realms) {
      try {
        validateRealmName(name)
      } catch (err: any) {
        throw Error(`realms: invalid realm name ${JSON.stringify(name)}: ${err.message}`)
      }
      if (name === INTRA_REALM_NAME) {
        throw Error(`realms: "${INTRA_REALM_NAME}" is the intra-cluster realm, always served; do not list it`)
      }
      if (seen.has(name)) {
        throw Error(`realms: "${name}" is listed twice`)
      }
      seen.add(name)
    }
    return realms
  }

  // The list to give Router.setAllowedRealms(): the configured realms plus `sys`.
  getAllowedRealms (): string[] {
    return [...this.getRealms(), INTRA_REALM_NAME]
  }

  getSyncQuorum () {
    return this.config.syncQuorum || 2
  }

  getEventNodes (): { [nodeId: string]: any } | undefined {
    return this.config.eventNodes
  }

  findShardsForNode (nodeId: string): number[] {
    const eventNodes = this.config.eventNodes
    if (!eventNodes) return []
    const node = eventNodes[nodeId]
    if (!node || !Array.isArray(node.shards)) return []
    return node.shards
  }

  validateShardsForNode (nodeId: string): void {
    for (const shard of this.findShardsForNode(nodeId)) {
      if (!Number.isInteger(shard) || shard < 0 || shard >= TOTAL_SHARDS_COUNT) {
        throw Error(`eventNodes.${nodeId}: shard ${shard} out of range [0, ${TOTAL_SHARDS_COUNT - 1}]`)
      }
    }
  }

  getDbNodes (): { [nodeId: string]: any } | undefined {
    return this.config.dbNodes
  }

  getDbNodeById (nodeId: string) {
    const result = this.config.dbNodes && this.config.dbNodes[nodeId]
    if (!result) {
      throw Error('Db node with id ' + nodeId + ' not found')
    }
    return result
  }

  findStoragePatternsForNode (nodeId: string): string[] {
    const dbNodes = this.config.dbNodes
    if (!dbNodes) return []
    const node = dbNodes[nodeId]
    if (!node || !Array.isArray(node.storage)) return []
    return node.storage
  }

  // Node-level storage responsibility gate (see add-kv-node-topology spec delta,
  // "Node-Level Storage Responsibility Gate"): does any of this node's configured
  // storage patterns cover the given realm+URI combination.
  nodeOwnsRealmAndUri (nodeId: string, realmName: string, uriParts: string[]): boolean {
    for (const pattern of this.findStoragePatternsForNode(nodeId)) {
      const { realm, keyPattern } = parseStoragePattern(pattern)
      if (realm !== '*' && realm !== realmName) {
        continue
      }
      if (match(uriParts, keyPattern)) {
        return true
      }
    }
    return false
  }

  // Ids of dbNodes that declare an exact (non-wildcard) realm pattern for this realm. Used to let
  // an explicit owner take a realm's first registration ahead of a node that only covers it via '*'.
  findExactRealmOwners (realmName: string): string[] {
    const dbNodes = this.config.dbNodes
    if (!dbNodes) return []
    const owners: string[] = []
    for (const nodeId of Object.keys(dbNodes)) {
      for (const pattern of this.findStoragePatternsForNode(nodeId)) {
        if (parseStoragePattern(pattern).realm === realmName) {
          owners.push(nodeId)
          break
        }
      }
    }
    return owners
  }

  validateStorageForNode (nodeId: string): void {
    for (const pattern of this.findStoragePatternsForNode(nodeId)) {
      const idx = pattern.indexOf(':')
      if (idx === -1) {
        throw Error(`dbNodes.${nodeId}: storage pattern "${pattern}" is missing the realm:key-pattern separator`)
      }
      const realm = pattern.slice(0, idx)
      const keyPatternStr = pattern.slice(idx + 1)
      if (realm.length === 0) {
        throw Error(`dbNodes.${nodeId}: storage pattern "${pattern}" has an empty realm segment`)
      }
      if (keyPatternStr.length === 0) {
        throw Error(`dbNodes.${nodeId}: storage pattern "${pattern}" has an empty key-pattern segment`)
      }
    }
  }
}

let configInstance: Config | undefined = undefined

export function getConfigInstance (): Config {
  if (!configInstance) {
    configInstance = new Config()
  }
  return configInstance
}

export function setConfigInstance (config: Config): void {
  configInstance = config
}
