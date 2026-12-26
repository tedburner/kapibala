# Kapibala 本地宿主协议 2

协议版本 2 是整数代际，独立于产品版本：只在破坏性变更时 +1，新增能力走能力集合而不升版本号。传输仍是 JSON-RPC 2.0 帧的 JSONL，承载方式为本机 stdio 管道或本机 socket（POSIX 为绝对路径 Unix socket，Windows 为 `\\.\pipe\kpbl-*` 命名管道），不提供 TCP、HTTP 或 WebSocket 监听。数据类型从 `@kiturone/kapibala-cli/protocol` 导入，Node 客户端与连接从 `/client` 导入；`protocol` 与 `view-model` 为浏览器安全子路径，产物不引用 `node:` 模块。

方法名是稳定白名单，任意 Slash 命令不会被翻译成 RPC。契约冻结在 `scripts/fixtures/protocol/v2/`，由 `pnpm check-protocol-contract` 只读比较；改动 wire 需人工执行 `tsx scripts/check-protocol-contract.ts --update` 并评估兼容影响。旧新产物四组合的真实进程比较见 `pnpm verify:compat`。

## 1. 握手与预算

1. 服务端接受连接后分配 `clientId`；客户端**第一条**请求必须是 `initialize`，5 秒内未完成握手即关闭连接。重复 `initialize` 直接 `UNAUTHORIZED`。
2. 服务端配置了 token 时，`initialize.params.token` 必须等长且时序安全比较通过；token 不进 argv、日志、历史或错误响应，凭证文件模式为 POSIX 0600、运行目录 0700。
3. 版本协商：整数 `protocolVersion` 必须严格等于 2，不接受区间协商，也不承诺字段级降级。v0.1.3 及更早的 `{major, minMinor, maxMinor}` 报价已废弃，初始化参数白名单直接判定 `INVALID_PARAMS`（不再有“放行到协商层”的兼容分支）。
4. 能力协商：`capabilities` 声明本次真正依赖的能力，当前集合为 `sessions`、`approval`、`cancel`、`watch`、`evidence`、`external-session`、`references`、`retry`、`checkpoint`、`worktree`、`logs`、`context-inspect`、`question`、`multimodal`、`permission-rules`、`hooks`、`process-watch`、`plugins`、`custom-agents`、`os-sandbox`、`automations`、`ci-watch`、`mcp-oauth`、`cross_project_references`、`collaboration_review`。任一项不被支持都返回 `PROTOCOL_MISMATCH`，不做静默降级；未知能力拼写一律拒绝而不是忽略；客户端未声明使用的能力，服务端不推送对应事件（服务端对 `session/event` 采用按连接能力位掩码分流的独立序列发生器，未声明 `'retry'` 或 `'question'` 的旧客户端不会收到对应新增事件且 `seq` 仍严格连续无缺口）。
5. 服务端返回 `limits`（全部正值整数）。客户端校验任何字段都不得大于自身硬上限，随后调用 `LocalTransport.setLimits()` 在握手后同步收紧帧大小与发送队列；现存缓冲超限时传输关闭并抛错。缺少 `setLimits` 能力的自定义传输在连接期失败，不静默使用默认值。

`DEFAULT_LIMITS`（服务端下发即采用值）：

| 字段 | 值 | 含义 |
|---|---|---|
| `maxFrameBytes` | 1 MiB | 单帧上限 |
| `initializationTimeoutMs` | 5000 | 握手超时 |
| `maxInflightRequests` | 64 | 每连接在途请求 |
| `maxConnections` | 16 | 服务端连接数 |
| `maxOpenSessions` | 8 | 每宿主打开会话数 |
| `maxConcurrentRuns` | 4 | 并发运行数 |
| `maxPendingApprovals` | 128 | 每会话待审批数 |
| `maxSnapshotBytes` | 8 MiB | 每连接快照总预算 |
| `maxSendQueueBytes` | 4 MiB | 发送队列预算 |
| `maxOperationIds` | 1024 | 每会话记录的 `clientOperationId` 数 |
| `approvalTimeoutMs` | 120000 | 审批到期 |

慢连接（队列超预算）被断开，不允许静默丢事件后继续应用状态。

## 2. 方法

请求参数与成功结果都由 Schema 白名单校验；本地即可判定的非法参数不发送请求（返回 `INVALID_PARAMS`），连接仍可继续使用。

| 方法 | 参数 | 成功结果 |
|---|---|---|
| `initialize` | `ProtocolOffer`：`protocolVersion`（整数 2）、`clientName`、`capabilities`、可选 `token` | `NegotiatedProtocol & { serverInstanceId, clientId, limits }` |
| `ping` | `{}` | `{ alive: true, serverInstanceId }` |
| `session/list` | `workspaceRoot`（绝对路径）、可选 `cursor`、`limit`（1–50，默认 20） | `{ items: { conversationId, title, delegation?: WireSessionDelegation }[], cursor: string \| null }`（`delegation` 仅在声明任一 v0.1.6 能力时下发） |
| `session/create` | `workspaceRoot`（绝对路径）、可选 `worktree?: WireWorktreeOption`（启用时需能力 `worktree`） | `{ sessionId, conversationId, worktree?: WireWorktreeSummary }`（`worktree` 仅在协商含 `worktree` 能力时下发） |
| `session/open` | `workspaceRoot`、`conversationId` | `{ sessionId, conversationId, worktree?: WireWorktreeSummary }`（`worktree` 仅在协商含 `worktree` 能力时下发；绑定工作树目录已缺失时携带 `missing: true` 进入只读历史态） |
| `session/attach` | `sessionId`、`mode: 'control' \| 'observe'`、可选 `serverInstanceId` | 完整快照（`WireSnapshot`，客户端重组为 `ClientSnapshot`） |
| `session/snapshot` | `sessionId`、可选 `cursor` | 无 `cursor`：完整快照；带 `cursor`：`{ chunk, cursor }` 原始续块 |
| `session/detach` | `sessionId` | `{ detached: true }` |
| `session/close` | `SessionControl` | `{ closed: true }` |
| `run/start` | `SessionControl` + `clientOperationId`、`input`、可选 `references?: WireReferenceSelection[]`（需能力 `references`）、可选 `attachments?: WireImageAttachment[]`（上限 5 张，需能力 `multimodal`；未声明 `'retry'` 的控制连接自动以 `allowMidStreamRetry: false` 运行） | `{ runId, accepted: true }` |
| `run/cancel` | `SessionControl` + `runId` | `{ cancellationRequested: true }` |
| `run/answerQuestion` | `SessionControl` + `requestId`、`resolution`（能力 `question`；须为当前控制连接） | `{ resolved: true }` |
| `approval/request` | `ApprovalPrompt`（服务端 → 控制连接发起；声明任一 v0.1.6 能力时含可选子代理溯源 `subagentOrigin`；声明 `permission-rules` 时含可选 `suggestedRule`、`projectRuleAllowed`、`riskClass`、`impact` 与 `batchItems`） | `{ choice: ApprovalChoice }` |
| `logs/query` | 可选 `channel`、`minLevel`、`domain`、`sessionId`、`keyword`、`limit`（`1..200`，能力 `logs`） | `{ items: WireLogEvent[] }` |
| `logs/stats` | `{}`（能力 `logs`） | `WireLogStats`（含两通道磁盘字节数、文件数与今日告警/错误计数） |
| `context/inspect` | `{ sessionId, external? }`（能力 `context-inspect`；本地需先 attach，外部会话传 `external: true`） | `WireContextInspection`（8 维构成、工具 Schema 估算与来源、耗时、逐轮趋势、父子编队费用及外部会话降级说明） |
| `media/stageBlob` | `{ base64, name?, sourcePath?, uploadId?, chunkIndex?, totalChunks? }`（能力 `multimodal`；单帧 `<= 1 MiB` 约束下支持小图直传或按片上传，末片合并经魔数验真与 `10 MiB` 门禁写入 `~/.kapibala/blobs/`） | 单次/末片返回 `WireImageAttachment`；中间分片返回 `{ staged: false, uploadId, receivedChunks, totalChunks }` |
| `media/readBlob` | `{ blobSha256, mediaType, offset?, limit? }`（能力 `multimodal`；大图按 `offset`/`limit` 分片读取以严守 `1 MiB` 单帧上限） | `{ dataUrl: string \| null, totalLength?: number, nextOffset?: number \| null }` |
| `permissions/list` | `{ workspaceRoot?, sessionId? }`（能力 `permission-rules`；传 `sessionId` 需已订阅，裸 `workspaceRoot` 须绝对路径） | `WirePermissionRulesSnapshot`（全局/项目/会话三级规则及项目 SHA-256 摘要审核态） |
| `permissions/upsert` | `{ scope, workspaceRoot?, sessionId?, streamEpoch?, controlEpoch?, rule }`（能力 `permission-rules`；传 `sessionId` 须为当前控制连接且校验代际；校验资源模式与项目 `maxClass <= workspace-write`） | `WirePermissionRulesSnapshot` |
| `permissions/remove` | `{ scope, workspaceRoot?, sessionId?, streamEpoch?, controlEpoch?, ruleId }`（能力 `permission-rules`；传 `sessionId` 须为当前控制连接） | `WirePermissionRulesSnapshot` |
| `permissions/approveProject` | `{ workspaceRoot?, projectRoot?, sessionId?, streamEpoch?, controlEpoch?, sha256 }`（能力 `permission-rules`；传 `sessionId` 须为当前控制连接；写入用户全局 `~/.kapibala/trust-digests.json` 并记审计） | `WirePermissionRulesSnapshot` |
| `hooks/list` | `{ workspaceRoot?, sessionId? }`（能力 `hooks`；传 `sessionId` 需已订阅并优先解析 `projectRoot`） | `WireHooksSnapshot`（全局/项目四事件钩子清单、启停态与项目 SHA-256 摘要审核态） |
| `hooks/toggle` | `{ hookId, enabled, scope?, workspaceRoot?, sessionId?, streamEpoch?, controlEpoch? }`（能力 `hooks`；传 `sessionId` 须为当前控制连接；持久化至用户侧启停状态并记审计） | `WireHooksSnapshot` |
| `hooks/approveProject` | `{ workspaceRoot?, projectRoot?, sessionId?, streamEpoch?, controlEpoch?, sha256 }`（能力 `hooks`；传 `sessionId` 须为当前控制连接；写入用户全局 `~/.kapibala/trust-digests.json` 并记审计） | `WireHooksSnapshot` |
| `reference/candidates` | `{ workspaceRoot, limit?, offset?, scope?, excludeSessionId? }`（能力 `references`，`scope: 'trusted'` 时另需 `cross_project_references`；工作区须已信任；缺省只列当前项目最近会话） | `{ items: WireReferenceCandidateItem[] }` |
| `reference/search` | `{ workspaceRoot, query, limit?, offset?, scope?, excludeSessionId? }`（能力同上；`scope: 'trusted'` 检索全部已信任项目，跨项目候选只返回标题与项目名） | `{ hits: WireReferenceSearchHit[] }` |
| `reference/read` | `{ workspaceRoot, sessionId, recordIds?, branchId?, limit?, sourceProjectKey?, untilRecordId? }`（能力 `references`，携带 `sourceProjectKey` 或 `untilRecordId` 时另需 `cross_project_references`；只读冻结快照并默认脱敏） | `{ sessionId, title?, branchId, records: WireReferenceRecord[], partial? }` |
| `reference/readFile` | `{ workspaceRoot, relativePath, sourceProjectKey?, startLine?, endLine? }`（能力 `cross_project_references`；文件须位于已信任项目根内，拒绝 `..`、`.git`、越界符号链接、非普通文件与超限文件） | `WireFileReferenceSnippet`（`sourceProjectKey`、`projectDisplayName`、`isCrossProject`、`relativePath`、`startLine`、`endLine`、`totalLines`、`text`、`truncated`、`contentDigest`） |
| `checkpoint/list` | `{ sessionId, external? }`（能力 `checkpoint`；本地需先 attach，外部会话传 `external: true`） | `{ items: WireCheckpointItem[] }` |
| `checkpoint/diff` | `{ sessionId, ordinal?, fromOrdinal?, toOrdinal?, includeLiveWorktree?, external? }`（能力 `checkpoint`） | `{ available, additions, deletions, truncated, files: WireFileDiff[] }` |
| `checkpoint/restore` | `{ sessionId, targetOrdinal, force?, external? }`（能力 `checkpoint`；本地会话需当前控制连接且空闲，携带代际字段时校验代际一致） | `{ status: 'restored' \| 'conflict' \| 'noop', restoredFiles, deletedFiles, conflicts }` |
| `worktree/list` | `{ workspaceRoot }`（能力 `worktree`；工作区须已信任） | `{ items: WireWorktreeSummary[] }` |
| `worktree/create` | `{ workspaceRoot, name?, branch?, baseRef? }`（能力 `worktree`；零网络本地切出） | `WireWorktreeSummary` |
| `worktree/status` | `{ workspaceRoot, id }`（能力 `worktree`；含 4 步 `.git` 双向回链验真结果） | `WireWorktreeStatus` |
| `worktree/diff` | `{ workspaceRoot, id }`（能力 `worktree`） | `{ id, branch, baseCommit, headCommit, additions, deletions, truncated, files: WireFileDiff[] }` |
| `worktree/previewMerge` | `{ workspaceRoot, id }`（能力 `worktree`；生成对称统计与防漂移 `previewToken`） | `WireMergePreview` |
| `worktree/applyMerge` | `{ workspaceRoot, id, previewToken, commitMessage? }`（能力 `worktree`；先在工作树内预合并，冲突不污染主工作区） | `{ status: 'merged' \| 'conflict', mergedCommit: string \| null, targetBranch: string \| null, conflictedFiles: string[] }` |
| `worktree/remove` | `{ workspaceRoot, id, force? }`（能力 `worktree`；三路脏检查与 Windows Junction 安全摘除） | `{ removed: boolean, reason: 'dirty' \| 'unmerged_commits' \| 'at_risk_ignored_files' \| null, details: string[] }` |
| `watch/list` | `sessionId`（需先 attach） | `{ items: WatchWireItem[] }` |
| `watch/cancel` | `SessionControl` + `watchId` | `{ cancelled: true }` |
| `evidence/read` | `sessionId`（需先 attach；能力 `evidence`） | `EvidenceWire`：`{ summary, changes, references, mcp, delegations }` |
| `external/harnesses` | `{}`（能力 `external-session`） | `{ harnesses: ExternalHarnessWireItem[], templates: ExternalTemplateWireItem[] }` |
| `external/harnessSave` | 内置覆写或自定义定义（`id`、`builtin`、可选 `name`/`command`（内置允许空串清空覆写）/`args`/`envFrom`/`registryId`/`enabled`） | `{ harnesses: ExternalHarnessWireItem[] }` |
| `external/harnessReset` | `{ id }` | `{ harnesses: ExternalHarnessWireItem[] }` |
| `external/harnessToggle` | `{ id, enabled }` | `{ harnesses: ExternalHarnessWireItem[] }` |
| `external/harnessDelete` | `{ id }` | `{ harnesses: ExternalHarnessWireItem[] }` |
| `external/harnessTest` | `{ id, workspaceRoot? }` | `ExternalProbeWire`（`available`、`status`、`loadSupported`、可选版本与提示） |
| `external/list` | `{ workspaceRoot }`（绝对路径且须已信任） | `{ items: ExternalSessionWireItem[] }`（条目内 `worktree` 与 `diffSummary` 分别按 `worktree` / `checkpoint` 协商能力门控） |
| `external/open` | `{ workspaceRoot, harnessId, title?, worktree? }`（工作区须已信任，自动绑定当前连接为控制者；携带 `worktree` 时需协商能力 `worktree`） | `ExternalSnapshotWire`（`session.worktree` 与 `session.diffSummary` 分别按 `worktree` / `checkpoint` 能力门控） |
| `external/attach` / `external/detach` | `{ sessionId }`（无活跃控制者时 `attach` 自动接管控制权；控制者 `detach` 自动取消在途轮次） | `ExternalSnapshotWire` / `{ detached: true }` |
| `external/snapshot` | `{ sessionId }` | `ExternalSnapshotWire` |
| `external/prompt` | `{ sessionId, text }`（须为当前控制连接，否则 `CONTROL_REQUIRED`） | `ExternalSnapshotWire` |
| `external/approve` | `{ sessionId, approvalId, optionId?, cancel? }`（须为当前控制连接） | `{ resolved: true }` |
| `external/cancel` / `external/close` | `{ sessionId }`（须为当前控制连接） | `{ cancellationRequested: true }` / `{ closed: true }` |
| `external/delete` | `{ sessionId }`（须为当前控制连接；运行中自动先关闭再删除归档） | `{ deleted: boolean }` |
| `external/rename` | `{ sessionId, title }`（能力 `external-session`；`title` 长度 1–200，经脱敏后写入外部会话记录并标记为自定义标题，活跃与已归档外部会话均可） | `{ sessionId, title, customTitle: true }` |
| `collaboration/start` | `{ workspaceRoot, sessionId, reviewer, target, isExternal?, anchorTurnId?, requestId?, taskSummary?, mode?, maxRounds? (1–3), multiReviewCount? (1–5), autoFix?, requireChecksPassed? }`（能力 `collaboration_review`；登记并发起一次受限审查） | `{ run: WireCollaborationRun }` |
| `collaboration/get` | `{ workspaceRoot, runId?, sessionId?, afterSeq? }`（能力 `collaboration_review`；按运行读取状态快照或按会话列出） | `{ run: WireCollaborationRun \| null, runs?: WireCollaborationRun[] }` |
| `collaboration/report` | `{ workspaceRoot, runId, round, cursor?, limit? (1–200) }`（能力 `collaboration_review`；按游标分页读取脱敏报告） | `{ runId, round, …, nextCursor, totalFindings }` |
| `collaboration/resume` | `{ workspaceRoot, runId, expectedVersion (≥ 1), action: 'send_fix' \| 'send_fix_on_latest_tree' \| 're_review_latest_tree' \| 'retry_invalid_round' \| 'accept_and_finish' \| 'update_finding_dispositions', findingDispositions?, selectedFindingIds? }`（能力 `collaboration_review`；`expectedVersion` 为乐观锁，版本过期返回 `OPERATION_CONFLICT`） | `{ run: WireCollaborationRun }` |
| `collaboration/cancel` | `{ workspaceRoot, runId, reason? }`（能力 `collaboration_review`；幂等取消并保留已完成轮次证据） | `{ run: WireCollaborationRun }` |
| `plugins/list` | `{ workspaceRoot?, sessionId? }`（能力 `plugins`） | `WirePluginsSnapshot`（四层声明式插件清单、摘要批准态、启停态与诊断） |
| `plugins/toggle` | `{ pluginId, scope, enabled, workspaceRoot?, sessionId? }`（能力 `plugins`） | `WirePluginsSnapshot` |
| `plugins/approveProject` | `{ pluginId, sha256, workspaceRoot?, projectRoot?, sessionId? }`（能力 `plugins`；逐插件写入 `trust-digests.json` 并记审计） | `WirePluginsSnapshot` |
| `agents/list` | `{ workspaceRoot?, sessionId? }`（能力 `custom-agents`） | `WireCustomAgentsSnapshot`（四层及插件贡献的自定义代理清单与诊断） |
| `agents/inspect` | `{ name, workspaceRoot?, sessionId? }`（能力 `custom-agents`） | `WireCustomAgentDetail` |
| `agents/importScan` | `{ scope, workspaceRoot?, sessionId? }`（能力 `custom-agents`） | `WireAgentImportScan`（跨生态候选扫描预览） |
| `agents/importRun` | `{ scope, items, overwrite?, workspaceRoot?, sessionId? }`（能力 `custom-agents`） | `WireAgentImportRunResult` |
| `memory/state` | `{ sessionId?, workspaceRoot? }`（二者至少其一；优先按 `sessionId` 解析项目根，裸 `workspaceRoot` 须已信任） | `WireMemoryState`（`path`/`content`/`bytes`/`lines`/`truncated`/`maxLines`/`maxBytes`/`files`） |
| `memory/write` | `{ sessionId?, workspaceRoot?, path?, content?, delete? }`（`path` 缺省为 `MEMORY.md`，仅接受同级单层 `.md` 文件名；`content` 与 `delete` 二选一；明显凭证形状直接拒绝） | `WireMemoryWriteResult`（`path`/`bytes`/`lines`/`deleted`） |
| `insights/snapshot` | `{ sessionId?, workspaceRoot?, days? }`（`days` 为 `1..90` 整数，缺省 7；先结算增量再读派生索引） | `WireInsightsSnapshot`（热力图、Token/会话/子代理总量、缓存命中率、分币种费用微单位、模型与工具排行） |
| `insights/rebuild` | `{ sessionId?, workspaceRoot? }`（强制重扫 `~/.kapibala/sessions` 并原子替换索引；跨进程文件锁） | `WireInsightsSnapshot` |
| `lsp/status` | `{ sessionId?, workspaceRoot? }`（工作区须已信任；只读注册表与摘要批准态） | `WireLspSnapshot`（`projectRootDigest`、`enabled`、`servers: WireLspServer[]`） |
| `lsp/approve` | `{ languageId, sessionId?, workspaceRoot? }`（写入 `~/.kapibala/lsp/approvals.json` 并记强制审计） | `WireLspSnapshot` |
| `lsp/revoke` | `{ languageId, sessionId?, workspaceRoot? }`（撤销后该语言服务器立即停用） | `WireLspSnapshot` |
| `host/shutdown` | `{}` | `{ stopped: true }` |

`ExternalProbeWire.status` 的 `auth_unverified` 表示已检测到外部代理，凭据状态要等其模型调用才能确认，`available` 此时为 `false`。其他宿主持有外部会话期间，允许读取归档，继续、关闭与删除请求返回 `SESSION_BUSY`。

`WatchWireItem = { watchId, kind: 'file_change' \| 'port_ready' \| 'process_exit', target, state: 'armed' \| 'fired' \| 'timeout' \| 'cancelled' \| 'orphaned', armedAt, deadlineAt, closedAt: number \| null, detail: string \| null }`。自 v0.1.7 起恢复受控的 `process_exit` 类型：`target` 仅接受当前会话 `ChildProcessRegistry` 签发的不透明句柄（`proc_<8hex>`，显式拒绝裸 OS PID）；宿主进程重启恢复历史会话时，无内存句柄支撑的已布防 `process_exit` 记录自动落盘转为 `orphaned`。`watch/list` 与 `session/snapshot` 同门禁：未 attach 返回 `CONTROL_REQUIRED`；默认 `createResourceFactory`（`kpbl serve`）经 `createManagedSessionResources` 在会话单写者锁（`SessionLock`）内完整布置监视触发源，若自定义 `ResourceFactory` 未注入监视门面，则 `watch/list` 返回空列表、`watch/cancel` 返回 `INVALID_REQUEST`。

`EvidenceWire` 的 `changes` 按用户发言轮次（0-based）逐轮对齐变更来源：已被 Shadow Git `turn` 检查点覆盖的轮次采用检查点捕获的真实磁盘增删改（涵盖 `write_file`、`edit_file`、`multi_edit`、`apply_patch` 与 `run_command` 间接改写）；未被检查点覆盖的轮次（如未启用检查点、该轮超时/熔断跳过、或正在运行尚未结算后置快照）无损回退统计成功的 `write_file` / `edit_file` / `multi_edit` / `apply_patch` 落盘事实（`status` 为 `recorded` 时带精确 `additions` / `deletions`，`truncated` 与 `missing` 均将数字置为 `null`，调用方必须显示「未记录」而不是 0）。`mcp` 按 `mcp__<server>__<tool>` 归组，失败只认工具结果的 `isError`；`delegations` 只含当前父会话派生的子会话，父会话已收尾但子任务仍在活动时 `state` 为 `ended`。该方法是只读聚合，宿主不提供证据面时返回 `INVALID_REQUEST`。

`SessionControl = { sessionId, streamEpoch, controlEpoch }`。写类方法（`session/close`、`run/start`、`run/cancel`、`run/answerQuestion`、`watch/cancel`）只有当前控制连接可调用：观察或未 attach 的连接返回 `CONTROL_REQUIRED`，代际过期返回 `STALE_CONTROL`。宿主进入停机流程后除 `ping`、`host/shutdown` 外一律 `SHUTTING_DOWN`。

`reference/readFile`、`external/rename` 与 `collaboration/*` 是 v0.1.16 的只增方法。跨项目引用与协作意图只经这些方法提供：`run/start`、`external/open`、`external/prompt` 的参数未扩展，`WireReferenceSelection` 仍只含 `sessionId` / `recordId` / `branchId`，因此经这些入口发送的消息不能携带跨项目引用或审查意图。

`memory/*`、`insights/*`、`lsp/*` 是 v0.1.8 的只增方法，无需协商额外能力位。服务端按 Schema 白名单逐参数校验。记忆读写限定在 `~/.kapibala/projects/<project-key>/memory/` 下的 `MEMORY.md` 和同级主题 `.md` 笔记，注入上限为 200 行 / 25 KB，超限返回截断标记。洞察快照读取 `~/.kapibala/insights/daily-index.json` 派生缓存，删除或损坏时自动重建并把坏索引隔离为 `.corrupt-<时间戳>`。LSP 快照返回命令名称、摘要、批准状态与安全失败码。

`session/list` 的标题来自首条用户消息，与历史、审批提示共用同一套凭据替换与单行化规则（打码后截断到 200 字符），不承诺识别任意无标签秘密。

## 3. 事件

事件以 notification `session/event` 单入口下发，`params` 为 `WireEvent`：`serverInstanceId`、`sessionId`、`streamEpoch`、`seq`、可选 `runId`、`type`、`payload`。`seq` 只在同一 instance/session/streamEpoch 内比较，不是跨进程全局时钟。payload 按类型逐项白名单校验，未知或私有事件不得推进客户端游标。

| `type` | `payload` |
|---|---|
| `text_delta` | `{ text }` |
| `thinking_delta` | `{ text, blockId? }` |
| `tool_start` | `{ toolId, toolName, target }` |
| `tool_progress` | `{ toolId, toolName, elapsedMs, outputBytes }` |
| `tool_finish` | `{ toolId, result, isError, truncated }` |
| `run_started` | `{ clientOperationId }` |
| `run_settled` | `{ outcome: 'completed' \| 'failed' \| 'cancelled' }` |
| `stream_reset` | `{ step, attempt }`（仅向声明能力 `'retry'` 的连接下发：清空当前未落盘模型步的半截流式增量，已落盘工具步保留） |
| `retry_scheduled` | `{ step, attempt, maxRetries, delayMs, nextRetryAt, category, message }`（仅向声明能力 `'retry'` 的连接下发：展示指数退避倒计时） |
| `question_requested` | `{ requestId, questions, sessionId?, runId?, toolCallId? }`（仅向声明能力 `'question'` 的连接下发：`ask_question` 结构化提问卡挂起请求；未声明 `'question'` 的旧客户端不会收到该帧，服务端自动按非交互回退） |
| `question_resolved` | `{ requestId, resolution: { status: 'answered' \| 'skipped' \| 'unavailable', answers } }`（仅向声明能力 `'question'` 的连接下发） |
| `approval_closed` | `{ approvalId }` |
| `diagnostic` | `{ code, message }` |

声明 `external-session` 能力的连接另可通过 `external/event` 通知接收已 `external/attach` 外部会话的实时快照流（`ExternalWireEvent = { sessionId, sequence, snapshot }`），其中 `transport` 枚举支持 `'acp' | 'claude-cli' | 'codex-app-server' | 'pi-rpc'`。未声明 `external-session` 的客户端不会收到任何 `external/event` 帧，调用 `external/*` 方法返回 `PROTOCOL_MISMATCH`。

声明 `collaboration_review` 能力的连接另可通过 `collaboration/updated` 通知接收协作审查的增量状态；载荷只承载单调 `seq`、`version` 与轻量摘要状态，不广播原始补丁。未声明该能力的连接不会收到该帧。

## 4. 快照与游标

快照描述同一修订：已完成历史（`PublicHistoryMessage`，只保留展示投影字段）、活动尾部（同水位 `WireEvent`）、运行状态与待审批摘要，另含身份与配额字段 `openSessions` / `maxOpenSessions`。观察连接的 `controlEpoch` 为空，空流 `seq` 为零。

- 正文按编码字节整体计量，64 KiB UTF-16 码元分块；没有按消息条数的分页参数。跨块边界的高代理项在字节计量时正确回填，因此重组结果与单次编码一致。
- 无 `cursor` 调用（`session/attach` 或不带 cursor 的 `session/snapshot`）由 `LocalClient` 自动取完所有续块、校验 `SnapshotBody`、核对每条 `live` 事件的三元身份，再在一个同步段发布缺口回放并安装游标。任何失败都不安装半份状态。
- 显式 `cursor` 调用只返回原始 `{ chunk, cursor }` 续块，不做重组，也不关闭连接；读取正文请用无 cursor 的调用，手动分页才处理 chunk/cursor。
- 每连接快照总预算 8 MiB，超限 `RESOURCE_LIMIT`。活动尾部独立有界，超限取消运行并要求重同步。
- 完整正文按固定消息结构校验，不套用单帧的 JSON 节点数上限；每条活动事件仍独立通过 wire 校验，访问器、稀疏数组与额外字段继续拒绝。
- 本版不提供跨连接事件重放。游标过期、实例代际不符或 `serverInstanceId` 不匹配返回 `RESYNC_REQUIRED`，需要重新 attach 获取完整快照。canonical store 仍是历史真源。

## 5. 失败恢复单位

恢复单位是**整个连接**：已附着会话出现真正的序号缺口，或 attach 的重组/缓冲回放失败，`LocalClient` 会取消并关闭传输、拒绝全部 pending 请求、撤销在途审批回调，此后该客户端上所有调用都失败。

- 上层必须新建连接、重新 `initialize`，再为需要的会话显式 `attach`；不在已关闭连接上重试，不自动重发 `run/start`。同一连接上的其他控制会话也会因断线清理而失效，需要独立控制面的场景请使用独立连接。
- 重复 `seq` 仍被忽略；旧 instance/stream 的迟到事件不当作新流缺口。
- `async close()` 之后不会再返回快照；attach 失败路径不会让会话被本次连接占住。
- 客户端超时不能证明服务端没有执行，禁止盲目重试写任务。

## 6. 幂等与代际

`run/cancel` 仅对校验时仍匹配 `active.id` 的运行幂等。已完成、已取消结束、未知或属于旧运行的 ID 均返回 `RUN_NOT_FOUND`，即使会话仍记录该操作 ID 或仍需清理也不例外；它们不能取消新的 active run 或解除清理围栏。控制权与 epoch 先于 runId 校验。

每个会话最多记录 1024 个已接收 `clientOperationId`，存活期间不淘汰；同 ID 同参数复用既有结果（同一 `runId`，不产生新事件），同 ID 不同参数返回 `OPERATION_CONFLICT`，满额后拒绝新操作。关闭并重新打开会话会生成新的 `streamEpoch`，旧代际请求无效。`run/cancel` 只表示取消意图已传达，`cancellationRequested: true` 不代表进程或外部副作用已停止；终态以 `run_settled` 为准。

## 7. 审批

审批是服务端向**控制连接**发起的反向请求，`ApprovalPrompt` 携带 `approvalId`、`runId`、`toolName`、`target`、`sessionAllowed`、`expiresAt` 及可选 `subagentOrigin`（当客户端协商了任一 v0.1.6 新能力时下发，子代理审批向父会话控制连接冒泡时保留最内层子代理 `agentId`、`role`、`description`、`childSessionId` 与 `parentSessionId`；含父轮次结束后后台 `detached` 子代理发起的延迟审批，此时服务端将 `runId` 回退为 `subagentOrigin.agentId ?? 'background'`）。客户端可订阅 `approval/request`（`LocalClientOptions.approval`），缺省为 `cancel`：不能从模型输出自动推导允许。

- 七种选择与 Core 语义一致：`allow_once`、`allow_session`、`allow_project`、`allow_global`、`deny_once`、`deny_session`、`cancel`（未声明 `'permission-rules'` 的旧客户端仍可继续使用既有五种选择）；客户端不能通过批准回复改写执行参数，执行身份由服务端保留。`allow_project` 仅在工作区已信任且风险等级 `<= 'workspace-write'` 时允许持久化至 `<project>/.kapibala/permissions.json` 并同步刷新用户全局 `~/.kapibala/trust-digests.json`。
- 展示只包含可解释目标：文件路径、绑定后的完整 shell 命令与工作目录/解释器、子代理角色与任务摘要、技能名、MCP 服务名称/来源/传输/目标，以及 MCP 工具白名单定位字段。含控制字符以可见转义表示；超出预算或脱敏后无法完整说明执行目标时拒绝审批，不截断后放行。
- 同一 `approvalId` 重复请求拒绝；每会话待审批超过协商预算返回 `RESOURCE_LIMIT`；到期或 `approval_closed` 会中止对应回调 signal 并按取消处理。观察连接可展示摘要但不能代替控制者回复。

## 8. 错误分类

`error.data.code` 是稳定业务分类，完整集合见 `WIRE_ERROR_CODES`：

| code | 含义与调用方动作 |
|---|---|
| `PROTOCOL_MISMATCH` | 版本或能力不被支持；调整 offer，不做降级重试 |
| `UNAUTHORIZED` | 缺少/错误凭证，或握手前调用其他方法 |
| `SESSION_BUSY` | 会话已被占用、正在恢复或锁持有者已变化；可稍后重试 |
| `CONTROL_REQUIRED` / `STALE_CONTROL` | 非控制连接调用写方法 / 代际过期；重新 attach 获取新代际 |
| `APPROVAL_EXPIRED` | 审批已过 `expiresAt` |
| `RESYNC_REQUIRED` | 游标、实例或活动尾部失效；重新 attach 取完整快照 |
| `RESOURCE_LIMIT` | 命中连接、在途、快照或审批预算 |
| `SHUTTING_DOWN` | 宿主停机中 |
| `TRUST_REQUIRED` / `CONFIG_REQUIRED` | 项目未信任或缺模型密钥，先用直接 CLI 完成配置 |
| `SESSION_NOT_FOUND` / `RUN_NOT_FOUND` | 标识不存在或前缀不唯一 |
| `OPERATION_CONFLICT` | 同 `clientOperationId` 携带不同参数 |
| `MCP_CONFIG_INVALID` | MCP 配置非法 |
| `WORKSPACE_ROOT_REQUIRED` | 未显式提供绝对工作区根 |
| `SESSION_CLEANUP_FAILED` | 会话仍在清理，可重试关闭；不代表任务已停止 |
| `INVALID_PARAMS` / `INVALID_REQUEST` / `METHOD_NOT_FOUND` / `PARSE_ERROR` / `INTERNAL_ERROR` | JSON-RPC 层错误，`INTERNAL_ERROR` 只用于未知内部异常 |

响应错误只暴露分类，不回显原始输入、凭证或堆栈。Core 的稳定 code 按固定映射收敛（如 `SESSION_LOCKED` → `SESSION_BUSY`、`CONFIG_INVALID` → `INVALID_PARAMS`、`WORKTREE_MISSING` → `INVALID_REQUEST`；v0.1.16 的协作错误同样收敛：`COLLABORATION_RUN_NOT_FOUND` → `RUN_NOT_FOUND`，`COLLABORATION_VERSION_CONFLICT` 与 `COLLABORATION_SNAPSHOT_STALE` → `OPERATION_CONFLICT`，`COLLABORATION_ZERO_CHANGES` 与 `COLLABORATION_INVALID_STATE` → `INVALID_REQUEST`，`COLLABORATION_INVALID_INPUT` 与 `COLLABORATION_REPORT_NOT_FOUND` → `INVALID_PARAMS`），历史遗留的 message 前缀仅作为保守兜底，主路径不得依赖。

## 9. 生命周期与文件状态

`session/close` 在清理未收敛时返回 `SESSION_CLEANUP_FAILED` 并保留存储锁，清理完成后才允许其它写者重新打开；关闭清理失败不会报告"干净停止"。daemon 运行目录默认是本机临时目录下的用户私有短路径，`daemon.json` 与子进程 stderr 日志为 0600、目录 0700；`daemon status` 返回日志路径并区分无实例、锁残留、元数据损坏、不可达与运行中。启动时若锁或元数据残留且无法完成实例握手则安全失败，不根据 PID 自动杀进程或删除 socket；活跃实例上不要删除运行目录。

交互式连接退出保留 idle 会话供重连（上限 `maxOpenSessions`），用 `/close` 或 `session/close` 显式回收；一次性 `connect -p` 结束会自动回收本次创建的会话。控制连接断线会取消运行与该容器后台子代理，等待清理完成后才允许重新接管。

## 10. 相关门禁

```sh
pnpm check-protocol-contract   # wire 契约冻结比较（只读）
pnpm verify:compat             # v0.0.9 tarball 与候选构建的 4 组合 × 2 传输真实进程比较
pnpm verify:platform           # 当前 OS 真实进程：stdio、daemon 鉴权、进程树取消、MCP 生命周期、三包隔离安装
pnpm verify:soak               # 分档资源验收（PR 10 / nightly 100 / release 1000 且 ≥30 分钟；PR 档随 verify 必跑，nightly/release 档为定时或手动趋势运行，不阻断发布）
```

已验证范围与仍未取得的平台门禁见 [验收记录](verification/v0.0.10.md)。
