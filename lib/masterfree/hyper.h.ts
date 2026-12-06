import { ComplexId } from './makeid'
import { StorageRecord, StorageStatus, SchemaRecord } from '../types'

export const INTRA_REALM_NAME = 'sys'
export const TOTAL_SHARDS_COUNT = 8


export type AdvanceOffsetId = {
  segment: number   // timestamp in msec
  offset: number    // offset in this segment
}

export enum Event {
  BEGIN_ADVANCE_SEGMENT = 'BEGIN_ADVANCE_SEGMENT',
  KEEP_ADVANCE_HISTORY = 'KEEP_ADVANCE_HISTORY',  // sharded: delivered to KEEP_ADVANCE_HISTORY.<shardTag>
  TRIM_ADVANCE_SEGMENT = 'TRIM_ADVANCE_SEGMENT',  // sub-topic to dedicated gate
  ADVANCE_SEGMENT_OVER = 'ADVANCE_SEGMENT_OVER',

  GENERATE_DRAFT = 'GENERATE_DRAFT',
  PICK_CHALLENGER = 'PICK_CHALLENGER', // sub-topic to dedicated sync
  ELECT_SEGMENT = 'ELECT_SEGMENT',

  ADVANCE_SEGMENT_RESOLVED = 'advance-segment-resolved', // broadcast; entry nodes filter by advanceOwner
  ADVANCE_SEGMENT_FAILED = 'advance-segment-failed',     // broadcast; entry nodes filter by advanceOwner
  INIT_ENTRY_ACCEPTED = 'INIT_ENTRY_ACCEPTED',

  STORAGE_NODE_CONNECTED = 'STORAGE_NODE_CONNECTED', // announced by storage to a connecting entry via pipe()

  // storage -> local dbFactory listeners (in-process, e.g. ProjectionListener) AND, piped via
  // listenEntry like every other segment event, every connected entry — live-tail delivery of
  // newly-committed events feeding NetEngineMill.dispatchLiveEvents() -> disperseToSubs().
  SEGMENT_COMMITTED = 'segment-committed',

  // entry -> sync (piped by StageOneTask.listenEntry): body of a session event the entry also
  // saved to its current segment. Sync holds it pending until that segment resolves.
  SESSION_JOIN = 'SESSION_JOIN',
  SESSION_LEAVE = 'SESSION_LEAVE',

  // RPC served by the entry on its sys realm; sync calls it on every connect.
  SESSION_SNAPSHOT = 'SESSION_SNAPSHOT',

  // storage -> sync: a segment proposed by sync on behalf of a lost entry has committed
  // (body: BODY_SEGMENT_COMMITTED). Sync drops the committed sessions and proposes a follow-up
  // for any it still holds. Separate from SEGMENT_COMMITTED so sync never receives regular bodies.
  SYNTHETIC_SEGMENT_COMMITTED = 'synthetic-segment-committed',
}

// Reserved URIs of session events in event history. They are never dispatched to client
// subscribers nor applied by projections: check with isSessionEvent(opt).
export const SESSION_JOIN_URI = ['$fox', 'session', 'join']
export const SESSION_LEAVE_URI = ['$fox', 'session', 'leave']

export type SessionEventKind = 'join' | 'leave'

// Markers carried in the `opt` of a session event record.
export type SessionEventOpt = {
  session: SessionEventKind
  // Set on records of a segment proposed by sync on behalf of a lost entry.
  synthetic?: boolean
  // Id of the sync node that proposed the synthetic record.
  proposer?: string
}

export function isSessionEvent (opt: any): boolean {
  return opt !== null && typeof opt === 'object' &&
    (opt.session === 'join' || opt.session === 'leave')
}

export function isSyntheticEvent (opt: any): boolean {
  return opt !== null && typeof opt === 'object' && opt.synthetic === true
}

export namespace Event {
  export const beginAdvanceSegmentTopic = (shardTag: number) =>
    `${Event.BEGIN_ADVANCE_SEGMENT}.${shardTag}`
  export const keepAdvanceHistoryTopic = (shardTag: number) =>
    `${Event.KEEP_ADVANCE_HISTORY}.${shardTag}`
  export const historyFetchTopic = (shardTag: number) =>
    `fox.storage.history.fetch.${shardTag}`
}

export type BODY_BEGIN_ADVANCE_SEGMENT = {
  advanceOwner: string
  advanceStamp: number // todo rename to advanceStamp  // local entry timestamp
  shardTag: number
}

export type BODY_ADVANCE_SEGMENT_OVER = {
  advanceOwner: string
  advanceStamp: number
  shardTag: number
  totalEvents: number
}

export type BODY_TRIM_ADVANCE_SEGMENT = {
  advanceOwner: string
  advanceStamp: number
}

export type BODY_INIT_ENTRY_ACCEPTED = {
  syncNodeId: string
  advanceOwner: string
  lastSeenAdvanceId: number
  // Highest stamp of a synthetic LEAVE segment this sync node saw *committed* for the entry.
  // lastSeenAdvanceId cannot serve as the fencing signal: a proposer also raises it for a
  // synthetic draft that never resolves (session-lifecycle-events D7).
  syntheticResolvedStamp?: number
  // The application realms of the cluster, from this sync node's config (configured-realms).
  // Entry nodes have no config of their own: they serve the realms their sync nodes report.
  realms?: string[]
}

// Body of SESSION_JOIN / SESSION_LEAVE, both on the sync link and as the data of the
// history record on SESSION_JOIN_URI / SESSION_LEAVE_URI.
export type BODY_SESSION_EVENT = {
  entryId: string
  realm: string
  sid: string
  // Segment the entry saved the record in; sync applies the body when it resolves.
  advanceStamp: number
}

export type SessionSnapshotItem = {
  realm: string
  sid: string
}

// Result of SESSION_SNAPSHOT: sessions whose JOIN segment has resolved on the entry.
export type SessionSnapshotResult = {
  entryId: string
  // Highest stamp the entry has seen resolved; sync keeps pending items of newer stamps.
  resolvedStamp: number
  sessions: SessionSnapshotItem[]
  // Session events of segments not resolved yet, in segment order, so a sync node that missed
  // their bodies (its link to the entry was down when they were sent) still has them pending.
  // Absent from older entries.
  pending?: SessionSnapshotPendingItem[]
}

export type SessionSnapshotPendingItem = SessionSnapshotItem & {
  kind: SessionEventKind
  advanceStamp: number
}

export type BODY_STORAGE_NODE_CONNECTED = {
  nodeId: string
  // Shards the node stores; absent from older storage nodes.
  shards?: number[]
}

export type HistoryFetchRequest = {
  realm: string
  afterEventId: string | null
  // Optional inclusive upper bound on eventId. Absent or null keeps the unbounded behavior.
  untilEventId?: string | null
}

export type HistoryEvent = {
  eventId: string
  shardTag: number
  uri: string[]
  data: any
  opt: any
}

export type HistoryFetchProgress = {
  events: HistoryEvent[]
  lastEventId: string
}

export type BODY_GENERATE_DRAFT = {
  advanceOwner: string // TODO: origin / relay
  advanceStamp: number
  shardTag: number
  // A segment sync proposes on behalf of a lost entry (session-lifecycle-events D4/D5).
  synthetic?: boolean
}

export type BODY_PICK_CHALLENGER = {
  advanceOwner: string
  advanceStamp: number
  shardTag: number
  draftOwner: string
  draftId: ComplexId
  synthetic?: boolean
}

export type BODY_KEEP_ADVANCE_HISTORY = {
  advanceOwner: string
  advanceId: AdvanceOffsetId
  shard: number
  realm: string
  data: string
  uri: string[]
  opt: any
  sid: string
}

export type BODY_ELECT_SEGMENT = {
  advanceOwner: string
  advanceStamp: number
  shardTag: number
  voter: string
  challenger: string
}

export type BODY_ADVANCE_SEGMENT_RESOLVED = {
  advanceOwner: string
  advanceStamp: number
  segment: string
}

export type BODY_ADVANCE_SEGMENT_FAILED = {
  advanceOwner: string
  advanceStamp: number
  reason: string
}

export type CommittedSegmentRecord = {
  eventId: string
  realm: string
  uri: string[]
  data: any
  opt: any
  sid: string
  shard: number
}

// Fired once per commit_segment() resolution — may carry events from more than one realm
// (a single advance/segment buffer isn't necessarily scoped to one realm), so consumers group
// or resolve-per-realm as needed rather than assuming a single realm per message.
export type BODY_SEGMENT_COMMITTED = BODY_ADVANCE_SEGMENT_RESOLVED & {
  // Id of the node that emitted this marker (a storage node id today). Not a shard tag:
  // markers may also pass through nodes that have no shard.
  origin: string
  events: CommittedSegmentRecord[]
}

export namespace AdminEvent {
  export const KV_LIST = 'fox.admin.kv.list'
  export const KV_ADD = 'fox.admin.kv.add'
  export const KV_ACTIVATE = 'fox.admin.kv.activate'
  export const KV_RESET = 'fox.admin.kv.reset'
  export const SCHEMA_LIST = 'fox.admin.schema.list'
  export const SCHEMA_ADD = 'fox.admin.schema.add'
  export const SCHEMA_DROP = 'fox.admin.schema.drop'
  export const EVENT_SHARD_LIST = 'fox.admin.event.shard.list'
  export const KV_NODE_LIST = 'fox.admin.kvnode.list'
  export const SEGMENT_LIST = 'fox.admin.segment.list'
}

export type AdminKvListRequest = Record<string, never>
export type AdminKvListResponse = { storages: StorageRecord[] }

export type AdminKvAddRequest = { name: string; schemaId: string }
export type AdminKvAddResponse = { name: string; schemaId: string; uriPattern: string; status: StorageStatus }

export type AdminKvActivateRequest = { name: string }
export type AdminKvActivateResponse = { status: StorageStatus; activationTarget: string | null }

export type AdminKvResetRequest = { name: string }
export type AdminKvResetResponse = { status: StorageStatus }

export type AdminSchemaListRequest = Record<string, never>
export type AdminSchemaListResponse = { schemas: SchemaRecord[] }

export type AdminSchemaAddRequest = { label: string; urlPattern: string; schema: object }
export type AdminSchemaAddResponse = { schemaId: string; dataTable: string }

export type AdminSchemaDropRequest = { schemaId: string }
export type AdminSchemaDropResponse = { status: 'deprecated' }

export type AdminEventShardEntry = { shardTag: number; nodeId: string; host: string; port: string }
export type AdminEventShardListResponse = { shards: AdminEventShardEntry[] }

// One row per (node, storage pattern) pair of the dbNodes cluster config.
export type AdminDbNodeEntry = { nodeId: string; host: string; port: string; pattern: string }
export type AdminKvNodeListResponse = { nodes: AdminDbNodeEntry[] }

export type SegmentRecord = {
  advanceOwner: string
  advanceStamp: number
  shardTag: number | null
  segmentId: string | null
  msgCount: number | null
  crc32: number | null
  status: string
}
export type AdminSegmentListResponse = { segments: SegmentRecord[] }
