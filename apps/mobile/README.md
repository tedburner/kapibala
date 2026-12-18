# Kapibala Remote（iOS / Android）

远程访问的移动端访问器（支持 LAN / Tailscale / 自部署 Relay 三线路与远程协议 v2）：扫码配对、浏览主机共享工作区的会话、续发文字、选择本轮模型、处理单次审批。所有身份与授权由主机侧判定，本应用只持有自己的设备私钥与已配对主机的公钥。

## 为什么不在根工作区

本目录被 [`pnpm-workspace.yaml`](../../pnpm-workspace.yaml) 的 `!apps/mobile` 排除。原因是 Expo / React Native 的依赖体量与原生工程（`ios/`、`android/`）必须独立安装与构建，纳入根工作区会让根门禁被迫解析它们。因此：

- 根目录的 `pnpm verify` 只覆盖无需原生依赖的手机端逻辑测试。`tsconfig.json` 在本地声明 Expo SDK 54 的编译选项，升级 SDK 时需同步核对。
- 本应用在 `apps/mobile` 内单独安装、单独 typecheck；
- 协议包与共享客户端通过 `file:../../packages/protocol`、`file:../../packages/client` 依赖安装，改动这两个包后需要先在仓库根重新构建。

## 安装与运行

```bash
# 1) 仓库根：先构建协议包与共享客户端（移动端依赖它们的 dist）
pnpm --filter @kiturone/kapibala-protocol build
pnpm --filter @kiturone/kapibala-client build

# 2) 本目录：安装依赖（需要网络；首次安装 Expo 依赖体积较大）
cd apps/mobile
pnpm install

# 独立检查类型并导出 Android 与 iOS 应用包
pnpm verify

# 3) 生成原生工程并跑真机 development build（iOS 需 Xcode，Android 需 Android Studio）
pnpm exec expo prebuild
pnpm ios
pnpm android
```

本应用包含 Android 局域网原生模块（`modules/kapibala-lan`）与 iOS / Android 双端原生 WSS 模块（`modules/kapibala-wss`，提供结构化网络/TLS 故障分类）。旧开发包需重新生成并编译，Expo Go 无法使用这些原生模块。Android 调试包通过 USB 连接 Metro 时可执行 `adb reverse tcp:8081 tcp:8081` 并使用本机地址。

版本对齐：`app.json` 只声明权限与插件；`expo install --fix` 会把 `expo-*` 依赖对齐到当前 SDK 的推荐版本。

## 配对与连接

1. 在作为主机的桌面上打开「设置 → 远程访问」，选择共享工作区，开启共享并签发邀请。共享默认为只读，发送和审批权限需分别打开。共享开关状态持久化，桌面重启后按已启用线路自动恢复。
2. 移动端点「扫描或粘贴邀请链接」，扫二维码或粘贴 `kapibala://pair?...`；
3. 主机侧出现待确认设备，核对名称与指纹后批准。确认窗口最长 120 秒，且不得超过签发后 5 分钟的邀请有效期。
4. 首次配对成功后写入系统凭据存储（Keychain / Keystore），之后从列表一键连接。

邀请链接和二维码携带主机静态公钥与一次性凭据，请勿转发。局域网直连只接受规范的 RFC 1918 私网 IPv4 地址和显式端口。

跨网访问支持 Tailscale HTTPS 入口与自部署 Relay，且支持 `LAN > Tailscale > Relay` 多线路共存与自动回退（`kapibala://pair?v=2` 三线路邀请，兼容无版本旧邀请）。配置 Tailscale 时，在主机将 WebSocket 升级请求连同路径转发到 `http://127.0.0.1:47831`，在关闭共享时填入 `wss://host.tailnet.ts.net/kapibala`（可选同时保留 LAN 监听）。配置 Relay 时，移动端仅以访问端身份连接，不持有主机注册密钥。

平台权限：

- iOS：`NSCameraUsageDescription`、`NSLocalNetworkUsageDescription`，并开启 `NSAllowsLocalNetworking`；
- Android 申请相机和网络权限。网络安全配置默认禁用明文流量，调试包仅为 Metro 放行本机和模拟器回环地址。局域网 WS 使用单独校验私网地址、端口和路径的原生模块，业务数据使用 Noise 加密。

## 行为边界

- **仅前台**：系统没有推送通道，切到后台或锁屏会立即关闭连接；回到前台需要重新进入主机。
- **审批时效**：审批卡片按主机下发的 `expiresAt` 倒计时；过期或已完成时按钮禁用。拒绝远程审批的操作只显示「只能在主机本机处理」。
- **列表与历史** 工作区摘要变化时自动刷新当前页的会话和审批数。会话可向前加载更早的消息，历史切换分支或游标失效时重新取首屏。
- **刷新粒度**：移动端不合并宿主增量，改为按节流重新附着取权威快照（1.5 秒上限一次）。流式更新比桌面粗，但不会出现与主机不一致的中间状态。
- **无附件与命令**：首版只承诺续发文字与单次审批，不提供文件、终端、技能或工作台入口。

## 已知限制

- 未在真实 iOS / Android 真机上完成验收：本仓库交付源码与配置，签名与商店发布走独立流程。
- `expo-camera` 的扫码需要真机摄像头；模拟器请使用粘贴链接路径。
