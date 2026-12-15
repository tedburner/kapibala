/** 远程应用协议入口：信封与分片、方法契约、展示投影与连接驱动。 */
import { REMOTE_LIMITS } from './limits.js';

export { InboundQueue } from './inbound-queue.js';
export {
  isPrivateIpv4,
  isRelayRouteId,
  isRelayUrl,
  isRemoteUrl,
  isTailnetUrl,
  normalizeRelayUrl,
  pairingAddress,
} from './address.js';
export const REMOTE_CONTRACT_VERSION = 1;
export { REMOTE_LIMITS, REMOTE_ERROR_CODES, type RemoteErrorCode } from './limits.js';
export {
  FrameAssembler,
  REMOTE_MESSAGE,
  type RemoteEvent,
  type RemoteFrame,
  type RemoteMessage as RemoteWireMessage,
  type RemoteRequest,
  type RemoteResponse,
  splitFrames,
} from './envelope.js';
export {
  ApprovalClosedEvent,
  ApprovalReplyParams,
  ApprovalReplyResult,
  ApprovalRequestedEvent,
  MessageSendParams,
  MessageSendResult,
  ModelCatalogEntry,
  ModelChangedEvent,
  ModelListParams,
  ModelListResult,
  OperationGetParams,
  OperationGetResult,
  REMOTE_METHODS,
  type RemoteMethodName,
  RunChangedEvent,
  ServiceInvalidatedEvent,
  SessionAttachParams,
  SessionAttachResult,
  SessionDetachParams,
  SessionDetachResult,
  SessionEventPayload,
  SessionHistoryParams,
  SessionHistoryResult,
  SessionListParams,
  SessionListResult,
  SessionSummary,
  WorkspaceListChangedEvent,
  WorkspaceListParams,
  WorkspaceListResult,
  WorkspaceSummaryChangedEvent,
} from './methods.js';
export { REMOTE_EVENTS, RelayRouteEvent, type RemoteEventName } from './events.js';
export {
  type IdFactory,
  RemotePeer,
  type RemotePeerOptions,
  type RemoteWire,
  normalizeCode,
} from './peer.js';
export {
  RemoteApproval,
  RemoteBlock,
  RemoteDiffSummary,
  RemoteImageAttachment,
  RemoteMessage,
  RemoteNotice,
  RemoteOperation,
  RemoteRetryStatus,
  RemoteRunReceipt,
  RemoteSnapshot,
  RemoteTodoState,
  RemoteTool,
  RemoteTurnMeta,
  RemoteUsage,
  RemoteWorktreeSummary,
} from './view.js';

/** 本端声明的能力：只列已实现的方法，未交付能力不出现在协商结果里。 */
export const REMOTE_CAPABILITIES = Object.freeze({
  version: REMOTE_CONTRACT_VERSION,
  methods: [
    'workspace.list',
    'model.list',
    'session.list',
    'session.attach',
    'session.detach',
    'session.history',
    'message.send',
    'operation.get',
    'approval.reply',
  ],
  limits: REMOTE_LIMITS,
} as const);
