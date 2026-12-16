# Kapibala v0.1.11 远程访问开发计划

实施状态：**A + B 已完成，C 已接入桌面两端，待实际部署验收，D 部分完成**（详见文末「实施记录」）。本计划以[详细设计](../../design/022-v0.1.11-remote-access-design.md)为接口、权限和预算的依据。所有实现从 `v0.1.11` 版本分支开展。首版 Relay 由用户或组织自行部署到 Cloudflare Workers，无官方托管，CLI 本地协议是回归边界。

## 1. 实施顺序

| 批次 | 任务 | 交付与依赖 |
| --- | --- | --- |
| A · 桌面直连 | 0、1A、2、3 | 最低发布范围。两台桌面经 LAN 和用户配置的 Tailscale WSS 配对、查看会话、选模型、续聊和单次审批。共享默认关闭。 |
| B · 手机 | 1B、4 | 依赖 A。iOS 和 Android 通过相同端点完成前台查看、发送与审批。1B 可在 1A 的向量可用后提前开展。 |
| C · 自部署 Relay | 5 | 依赖 A。桌面经 Cloudflare Relay 连接，独立于 B 构建和验收。 |
| D · 集成与回滚 | 6 | 所有发布组合必做。以同一候选 SHA 验证实际交付范围和回滚路径。 |

首选 A+B+C。手机或 Relay 延期时允许 A、A+B、A+C。确定候选范围后，关闭未交付能力的入口及协议协商，发布说明列出实际支持的客户端和路径。所有组合保留仓库、桌面、安全和兼容性门禁。

### 任务 0 Workspace、门禁与接线准备

- 在 `pnpm-workspace.yaml` 纳入 `apps/*`。远程协议和两个应用均标记为私有包。根 [构建脚本](../../../scripts/build.mjs) 使用现有发布包与其必需的内部依赖的明确筛选，包含协议构建并隔离 Expo、Wrangler。根 `tsconfig.check.json` 与 Vitest 收录协议、桌面与授权的快测。Biome 对受控源码继续检查，生成的原生产物和 Wrangler 输出在各应用隔离。现有 [npm 发布清单](../../../scripts/release.ts) 和 `pnpm release` 入口继续服务原发布包。
- 按设计 §2.1 提取窗口创建、聚焦、关闭、托盘和通知处理器。从 [DesktopHost](../../../packages/desktop/src/agent-host/desktop-host.ts) 提取 `DesktopSessionKernel`，管理已打开和正在打开的会话、审批和回执，统一处理运行启动、事件发布、订阅失效和会话关闭。先跑原桌面 E2E 和不变量检查，确认单窗口行为与本地控制生命周期不变。
- **P1 服务代际**。修改 HostSupervisor 和 [agent-host 入口](../../../packages/desktop/src/agent-host/index.ts)，单次 attach 交付本地与远程两个端口，共用唯一 DesktopHost。建立 `main/remote/`、`agent-host/remote/`、`shared/remote-contracts.ts`。测试重复 attach 被拒、远程端口失联不影响本地、渲染器重载换代、主机重启和恢复态拒绝接入。
- **P1 容量与所有权**。建立按工作区与 conversationId 的统一准入、正在打开的预占和本地接管机制。把观察订阅和回执从 Slot 生命周期分离。先用并发测试证明同一会话不会重复创建，清理失败不会提前释放名额。
- **P1 单轮模型绑定**。按设计 §5.4 提取 ManagedSession 参数组装与 Core 主任务绑定解析，在现有行数上限内打通 `turnModelBinding` 到执行器和循环的最小路径。以两个模拟 provider 验证实际调用、预算、重试、历史模型 ID、子代理及摘要策略，覆盖异常和取消后的本地下一轮。公开声明、本地 wire 和行数门禁通过后再接入远程发送。
- 新增远程子系统时同步登记 `LOG_DOMAINS`、`HOST_SUBSYSTEM_LOG_MANIFEST` 与审计事件，两个远程目录共用[额外扫描路径](../../../scripts/check-observability.ts#L258)中的同一子系统键。主进程使用 `recordMainEvent`，由 agent-host 在授权和写入结算点执行真实 `EventLogger.recordAudit`。扫描配置与真实调用同批生效，日志严禁明文密钥与裸绝对路径。导出符号和复杂私有逻辑使用简体中文 JSDoc。

### 任务 1A 私有协议包与桌面端点认证

- 新增 `packages/protocol`，定义远程应用消息和 Relay 帧的独立入口，补正常、边界和未知字段契约用例。建立版本 1 测试向量。远程方法的输入、输出和事件都执行运行时校验。保持 CLI 包导出和本地协议快照。
- 新增桌面连接适配器与受控 IPC。实现邀请、固定主机公钥、设备证明以及 10 秒握手和 120 秒人工确认的独立状态。主机端在拒绝、撤销或超时后立即关闭对应连接。先用 loopback 集成测试，再验证 LAN WS + Noise 与 Tailscale WSS + Noise。
- 在 Electron/Node 验证随机源、握手哈希、错误公钥与设备证明、密文帧校验，固定经审阅的桌面依赖并导出跨端测试向量。验证远程端口只接受白名单方法，身份由主进程从已认证连接注入，伪造设备、授权代际和本地管理调用均被拒绝。
- 验收包括错公钥、错证书、已用或过期邀请、并发确认、人工等待超过 10 秒仍可完成、超过 120 秒释放、在新握手中复用旧证明和授权撤销。用中文 Windows 环境检查 SID 和 DACL 测例。隔离存储校验失败时远程功能关闭，本机仍可启动。

### 任务 1B 移动端互操作与真机预验（仅 B）

- 在 `apps/mobile` 建立最小 Hermes development build，复用 1A 的向量，在 iOS 和 Android 对照同一握手、证明与密文结果，验证平台随机源。兼容性问题在 B 发布前解决，任何共用协议调整须重跑 1A。
- 真机验证 iOS ATS、本地网络权限和 Android 私网专用适配器，覆盖允许、拒绝和撤回，确认私网地址能连、公网 WS 和重定向被拒绝。A 和 A+C 的验收无需移动签名或真机。

### 任务 2 agent-host 远程会话与模型

- 接入 `DesktopSessionKernel`，按授权复核工作区和会话，排除外部 Harness。请求、快照、通知、增量和回执均校验 `(hostInstanceId, controlEpoch)`。重载时发送 `service.invalidated`，测试失效通知丢失、旧代响应晚到、重新认证和新快照安装前禁止写入。
- 从 [SettingsService](../../../packages/desktop/src/agent-host/settings-service.ts) 派生授权模型目录与规范化 SHA-256 修订号，接入任务 0 的单轮绑定。验证模型下架、目录过期和鉴权失败均不追加消息，草稿保留。选定模型只用于该轮主任务。
- 按设计 §5.3 验证全局 8 个会话和 4 个运行，远程独占会话与远程发起运行各最多 2 个。连续浏览超过 8 个历史会话不占槽，首次发送才按需打开。模拟 60 秒空闲、满额提前回收、回收与本地接管竞争、待交互保护、运行中断线及预占失败回滚。
- 主进程跨路径合计最多 8 条已认证入站连接，agent-host 每连接最多 1 个活跃会话订阅。验证本地 `slot.view` 与远程快照、水位和队列隔离，Slot 打开和回收期间无丢失或重复。审批共用 128 个名额，回执全局 1024 条、远程最多 256 条。测试跨设备同 ID 隔离、在途保护、远程不淘汰本地回执、回收后仍能查重及换代后禁止自动重发。
- 在既有本地历史投影上实现最近 40 条、512 KiB 首屏及分页，补稳定锚点、历史代际和过期错误。覆盖多字节消息截断、分片重组、历史替换与旧游标、大条目和分页。转发 `workspace.summaryChanged` 使首页在未附着会话时也能更新审批状态。
- 远程与本机审批共用主机下发的 `expiresAt`，首个有效回复生效，120 秒超时按 `deny_once` 结算。验证重连不续期、已处理与迟到回复、撤销后禁止写入、脱敏不完整时仅限本机审批。提问只投影「等待主机回答」，拒绝远程回答。
- 验收包括读取 v0.1.10 会话、快照与增量竞争、分片失败、订阅隔离、慢端、无授权模型目录、跨工作区访问、操作冲突、发送后丢回执、主机重启和本地远程并发审批。

### 任务 3 桌面「远程访问」与远程窗口

- 在 [SettingsStageContent](../../../packages/desktop/src/renderer/surfaces/settings/SettingsStageContent.tsx) 接入设置页。实现入站共享和已配对设备管理、出站链接配对、连接状态及失败原因。支持关闭共享和撤销后的明确反馈。
- 独立远程窗口绑定一台主机，复用桌面会话列表、消息视图、输入区和 [ModelHarnessPicker](../../../packages/desktop/src/renderer/surfaces/composer/ModelHarnessPicker.tsx) 的选择能力。专用 preload 经 `remote:*` 绑定窗口并交接独立 RPC 端口，渲染层适配器将远程 DTO 映射为组件视图。窗口关闭注销 sender 并释放连接与订阅，托盘和本机通知仍聚焦本地窗口。
- 验收包括两台桌面的双向共享、两个同名工作区、两个远程窗口、本地窗口同时与远程窗口开启、取消配对、恢复连接和共享关闭后的本地继续使用。补齐中英文标签与桌面 E2E 中的远程设置入口。

### 任务 4 iOS / Android App

- 在 `apps/mobile` 的 Hermes 验证入口上加入主机选择、扫码、工作区会话分组、详情、文本输入、模型选择与审批。配对记录使用系统凭据存储。前台运行端点心跳，前后台切换、地址失效与授权变动后刷新当前主机状态。
- 通过真机 development build 验证扫码、局域网权限和受限 WS。分别跑 iOS 与 Android 的 Tailscale WSS 直连，校验移动网络切换后重新认证和附着。App 开发与签名配置放在应用目录，签名材料走独立的受控流水线。 [Expo monorepo 构建指引](https://docs.expo.dev/build-reference/build-with-monorepos/)
- 验收包括初次安装、扫码失败和过期、重新打开上次使用的主机、切换设备、弱网下发送时断线、断线时旧审批禁用和主机撤销。界面明确提示需前台在线、无系统推送。验证锁屏期间超时、前台恢复倒计时和本地先行结算。真机观察能读到另一台电脑的历史、模型和回复，当前主机的模型选择实际进入宿主运行。

### 任务 5 Cloudflare Relay

- 交付 Worker 源码、Wrangler 配置、部署命令、密钥生成与分发说明，以及共享主机的 Relay URL、注册凭据和连通性检测设置。确认默认无公共地址，安装包、邀请和访问端均不携带注册密钥。
- 创建 `apps/relay`，新增 Worker、Tunnel Durable Object 和 `wrangler.jsonc` 绑定及迁移。实现主机注册、来源限流、三类槽位、主机踢出、路由重置、批量流控确认和健康检查。到期回收覆盖无数据且未注册的连接。休眠唤醒按 WebSocket attachment 重建空闲连接，带在途标记的子连接关闭并重新附着。参考 [alma-relay](https://github.com/yetone/alma-relay) 的 Worker 和端到端用例。
- 在测试环境以两台桌面验证直连与 Relay 混合接入共用主机配额。实际部署并检查 `/healthz`、直连不可达后切 Relay、主机注册冲突、错误注册凭据、握手与待确认槽位耗尽时已认证连接继续、路由重置、超帧、慢客户端隔离和 Worker 更新。真实休眠测试使用静默连接、唤醒后触发转发，并验证在途标记触发重连。确保路由和凭证字段在 Worker 访问日志及应用日志中脱敏。
- 在独立的 Relay CI 作业跑协议测试、Worker 集成测试和 Wrangler 打包预检。Relay 发布从明确选择的候选 SHA 部署到对应 Cloudflare 环境。与 App 构建互不依赖，并在整体验收中记录 Worker 部署版本和客户端版本。

### 任务 6 集成、发布与回滚证据

- 按实际范围交付桌面安装包、配对说明和回归记录。含 B 时附 iOS / Android 可安装测试包与构建 ID，含 C 时附 Worker 部署材料和测试部署 ID。核对未交付能力的入口、邀请字段、能力协商和发布说明。
- 所有组合演练关闭共享、撤销设备、恢复连接和重新附着。确认原有本机会话和审批可用，旧设备撤销不会被重连或重启清除。含 C 时另演练回滚 Worker 与主机重新注册，记录各平台、传输路径、版本、可见结果和环境限制。

## 2. 验证与发布门槛

| 检查 | 命令或人工验收 |
| --- | --- |
| 仓库门禁 | `pnpm verify`。其中包含现有协议、公钥、可观测和不变量检查。新增远程模块路径与桌面行数上限一起纳入检查。 |
| 桌面打包与 E2E | `pnpm verify:desktop`。覆盖设置中新增入口、远程窗口、授权和本地原有路径，并在真实桌面包上确认密钥初始化不阻塞启动。 |
| CLI 保护 | `pnpm check-protocol-contract` 与 `pnpm verify:compat`。确认 `packages/cli/` 无功能差异、现有本地 wire v2 fixture 与公开子路径继续通过门禁。 |
| 远程契约 | `pnpm exec vitest run packages/protocol/tests`，覆盖错误版本、字段白名单、权限、服务与会话代际、帧超限和快照水位。 |
| 桌面双机与安全回退 | 所有组合分别验证 macOS / Windows 桌面经 LAN 和 Tailscale 配对、选模型、发送、同步与单次审批。验证错公钥、跨工作区、撤销、服务换代、关闭共享与本机恢复。 |
| 移动端（含 B） | iOS 与 Android 真机分别与双桌面观察同一已有会话。验证扫码、选模型、发送、前台审批、锁屏回前台与重连，三端看到同轮消息和结算结果。 |
| Worker（含 C） | 在 `apps/relay` 跑集成测试和 `pnpm exec wrangler deploy --dry-run`。双桌面经测试 Worker 验证休眠唤醒、断线、重连与回滚。 |
| 三端经 Relay（同时含 B、C） | 手机经自部署 Relay 发送，主机和访问端桌面同步消息与审批。断开 Relay 后重新附着并补读历史。 |

所有已交付路径都测试发送后丢失回执，在同一服务和会话代际、回执有效时确认同一操作只受理一次。回执淘汰或换代时显示「结果待确认」。验收证据以候选 SHA 为准，逐项注明实测平台和路径。

## 3. 实施所需环境

- 仅批次 C 需要 Cloudflare 测试环境、Workers 与 Durable Objects 权限。后续 CI 部署使用受限的 Cloudflare API Token 与账号 ID。中继注册密钥是 Worker 运行时 secret，仅分发给部署方授权的共享主机。 [Cloudflare CI 鉴权](https://developers.cloudflare.com/workers/ci-cd/external-cicd/github-actions/)
- 局域网测试使用可互通的私有 IPv4 网络和对应桌面系统权限。Tailscale 需要双方加入测试 tailnet 并启用有效 HTTPS 入口。只使用测试主机和测试工作区。
- 批次 B 另需至少一台 iOS 真机和一台 Android 真机，以及对应的局域网与相机权限。移动分发需要对应开发者签名或 EAS 凭据，放在独立密钥托管里。正式商店上线沿独立移动发布流程。

## 4. 实施记录（2026-12-12）

### 已交付

| 批次 | 交付内容 |
| --- | --- |
| A · 协议 | `packages/protocol`：Noise NK（`initiateChannel` / `respondChannel` / `sealRecord` / `openRecord` / `RecordParser` / 设备证明与指纹）、`remote` 契约（方法白名单、快照与事件、限额）、`relay` 帧与槽位常量。修正握手默认随机源与访问端分帧。 |
| A · agent-host | `agent-host/remote/`：9 个业务方法、快照与增量投影、40 条 / 512 KiB 历史分页（HMAC 游标）、模型目录与单轮绑定、授权镜像、宿主端点（bind/unbind/call/grants 四类请求）。订阅与本地 `slot.view` 完全独立。 |
| A · 主进程 | `main/remote/`：身份文件（0700/0600）、持久授权（默认关闭）、单次邀请配对（5 min / 120 s）、自实现 RFC6455 服务端、私网地址选取、`RemoteAccessService`、宿主链路端口、出站 `RemoteHostClient`、配对记录、远程窗口管理器与受信 IPC。 |
| A · 渲染层 | 设置中心「远程访问」（共享开关、邀请、待确认、设备与撤销）与「连接其他电脑」（配对、阶段、重连、打开窗口、移除）；独立远程窗口（工作区/会话/消息/输入/模型/审批）与专用 preload + `MessageChannelMain` RPC。 |
| B · 移动端 | `apps/mobile` 完整 Expo / Hermes 源码：扫码或粘贴配对、系统凭据存储、会话列表、文字发送、模型选择、前台审批。排除在根 pnpm 工作区外，需单独安装构建。 |
| C · Relay | `apps/relay`：Worker（`/healthz`、`/v1/host|connect`、来源限流、路由摘要）、Tunnel Durable Object（注册、三类槽位、信用流控、休眠恢复、超时清理）、Wrangler 配置、部署与回滚说明。桌面主机等待注册回执，按子连接流控并检查心跳。访问端支持直连不可达时回退和认证后路由更新。 |
| D · 门禁 | `pnpm verify`（typecheck → test → lint，含不变量与可观测门禁）、`pnpm build:desktop` / `typecheck:desktop` / `check-desktop --artifacts` 通过；新增 `remote-*.test.ts` 覆盖配对、授权、链接解析、握手与撤销；桌面 Electron E2E 45 条通过，含新增 `e2e/remote-settings.spec.ts`（默认不监听、无效链接与公网地址被拒、不写配对记录）。 |

### 审核修复与验收边界

- 授权持久化失败即停止共享，Windows 密钥使用前复核 DACL。邀请按原始截止时间确认，桌面在本地生成二维码。两个访问端共用地址校验，Tailscale 模式仅监听回环地址，依赖已有 HTTPS 入口。
- 回收空闲会话时主动通知访问端重新附着。消息按序列化后的总字节数截断，手机支持会话摘要自动刷新和历史翻页。
- Android 局域网连接由专用原生模块处理。Android ARM64 调试和 Release 构建、iOS 和 Android Hermes 导出、Wrangler 打包预检均已通过。临时 Android 模拟器使用调试密钥签名的 Release 包，经模拟器网关连到桌面测试主机，以样例数据验证了配对、摘要刷新和历史翻页。
- 双机 LAN、实际 tailnet、Windows DACL 和 iOS/Android 真机验收仍待执行。桌面端 Relay 已覆盖进程内协议和异常路径测试。Cloudflare 部署、跨网双机、真实休眠与回滚待验收。移动端 Relay 尚未接入，三端中继验收随之延期。
