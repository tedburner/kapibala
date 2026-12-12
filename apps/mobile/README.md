# Kapibala Remote（iOS / Android）

v0.1.11 远程访问的移动端访问器：扫码配对、浏览主机共享工作区的会话、续发文字、选择本轮模型、处理单次审批。所有身份与授权由主机侧判定，本应用只持有自己的设备私钥与已配对主机的公钥。

## 为什么不在根工作区

本目录被 [`pnpm-workspace.yaml`](../../pnpm-workspace.yaml) 的 `!apps/mobile` 排除。原因是 Expo / React Native 的依赖体量与原生工程（`ios/`、`android/`）必须独立安装与构建，纳入根工作区会让根门禁被迫解析它们。因此：

- 根目录的 `pnpm verify` 不覆盖本应用；
- 本应用在 `apps/mobile` 内单独安装、单独 typecheck；
- 协议包通过 `file:../../packages/protocol` 依赖安装，改动协议后需要先在仓库根重新构建。

## 安装与运行

```bash
# 1) 仓库根：先构建协议包（移动端依赖它的 dist）
pnpm --filter @kiturone/kapibala-protocol build

# 2) 本目录：安装依赖（需要网络；首次安装 Expo 依赖体积较大）
cd apps/mobile
pnpm install

# 独立检查类型并导出 Android 与 iOS 应用包
pnpm verify

# 3) 生成原生工程并跑真机 development build（iOS 需 Xcode，Android 需 Android Studio）
pnpm ios
pnpm android
```

已安装过的环境可以直接 `pnpm start --dev-client` 复用 development build。

版本对齐：`app.json` 只声明权限与插件；`expo install --fix` 会把 `expo-*` 依赖对齐到当前 SDK 的推荐版本。

## 配对与连接

1. 在作为主机的桌面上打开「设置 → 远程访问」，选择共享工作区，开启共享并签发邀请。共享默认为只读，发送和审批权限需分别打开。桌面应用重启后需重新开启共享。
2. 移动端点「扫描或粘贴邀请链接」，扫二维码或粘贴 `kapibala://pair?...`；
3. 主机侧出现待确认设备，核对名称与指纹后批准（120 秒内）；
4. 首次配对成功后写入系统凭据存储（Keychain / Keystore），之后从列表一键连接。

邀请链接自带主机静态公钥与一次性凭据：主机地址必须是私网 IPv4 字面量，`ws://` 只在这类地址上被接受。

平台权限：

- iOS：`NSCameraUsageDescription`、`NSLocalNetworkUsageDescription`，并开启 `NSAllowsLocalNetworking`；
- Android：`CAMERA`，development build 通过 `expo-build-properties` 打开 `usesCleartextTraffic`（局域网明文 WS + Noise，Wi-Fi 段内使用）。

## 行为边界

- **仅前台**：系统没有推送通道，切到后台或锁屏会立即关闭连接；回到前台需要重新进入主机。
- **审批时效**：审批卡片按主机下发的 `expiresAt` 倒计时；过期或已完成时按钮禁用。拒绝远程审批的操作只显示「只能在主机本机处理」。
- **刷新粒度**：移动端不合并宿主增量，改为按节流重新附着取权威快照（1.5 秒上限一次）。流式更新比桌面粗，但不会出现与主机不一致的中间状态。
- **无附件与命令**：首版只承诺续发文字与单次审批，不提供文件、终端、技能或工作台入口。

## 已知限制

- 未在真实 iOS / Android 真机上完成验收：本仓库交付源码与配置，签名与商店发布走独立流程。
- 与 Relay 的组合同样未在真机验证；本应用当前只走局域网直连。
- `expo-camera` 的扫码需要真机摄像头；模拟器请使用粘贴链接路径。
