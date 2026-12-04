# 桌面候选构建与发布

当前代码已接入签名、候选、附件校验及发布编排，尚未使用真实证书运行远端候选。不能据本地策略测试宣称签名、公证、跨平台安装或正式发布完成。桌面版本随工作区同步（以各包清单与 `CLI_VERSION` 为准）；desktop 保持 private，npm 发布集合仍是 Core、MCP、CLI 三包。

## 发布口径（2026-11-14，先读这一节）

维护者决定 v0.1.0 以**未签名个人自用版**交付：代码签名、公证、桌面人工安装证据与六类人工验收清单都不再是发布前置。未签名在 Electron 开源项目里是常规形态，Gatekeeper/SmartScreen 只是首次打开多一步，不构成发布门槛。

- `release.yml` 默认跳过 `verify:release-evidence`（只打印 workflow warning），把仓库变量 `KPBL_RELEASE_STRICT` 设为 `true` 即恢复六类专项的同 SHA 审核清单强制检查；
- 桌面附件默认不走签名候选（跳过 `desktop-candidate download`），需要时把仓库变量 `KPBL_DESKTOP_RELEASE` 设为 `true`；
- 未签名测试包由 `release.yml` 的 `desktop-unsigned` 作业在 `darwin-arm64 / darwin-x64 / win32-x64 / linux-x64` 四个原生 runner 上自动 `pnpm pack:desktop --no-verify` 生成并上传到同一次 GitHub Release：安装器本身已带 `os-arch`（如 `Kapibala-0.1.2-mac-arm64-test.dmg`），直接用原名；四个安装器的摘要由 `finalize-checksums` 作业与 npm tarball 合并成单份 `SHA256SUMS.txt`（2026-12-04 起不再上传分平台 `SHA256SUMS-*.txt`，`test-build.json` 只留在 Actions artifact 供审计；2026-11-15 起去掉 `desktop-<target>__` 前缀，见 v0.1.2 发布说明）。产物名带 `Test`、appId 为 `dev.kapibala.desktop.test`，`test-build.json` 的 `verification: skipped` 如实记录未重复跑桌面校验（自动门禁以同 SHA 的 Verify 工作流为准）。发布后个别平台打包失败可用 `workflow_dispatch` 的 `desktop_only` 入口补跑：跳过 verify/publish，向已存在的 Release 增量上传，构建脚本取自 dispatch 分支（工具链修复）且用 `packages/` diff 断言产品代码与 tag 一致；
- **自动化门禁一项没放宽**：`verify` 工作流的 ubuntu/macos/windows 矩阵（含 Windows ConPTY 与进程树断言）、Node 20 安装、compat、PR soak 冒烟（10 轮）、`verify:desktop` 的 mac/win e2e 与 registry 安装 smoke 仍然必须通过（release 档长跑自 2026-11-20 起仅在 Soak 工作流手动运行，不属于默认发布门禁）；
- 本文第 1 至 3 节描述的是**签名候选**的严格流程，仍然有效，但不是 v0.1.0 的阻塞项。

未签名包在 macOS 需右键打开或 `xattr -dr com.apple.quarantine`，Windows 会触发 SmartScreen。仓库不得据此宣称桌面正式发布、签名或跨平台安装验收完成。

### 本地验收与 tag 重试的坑（2026-11-15 补充）

- **本地分数缩放下 dev e2e 像素断言必红，不是回归**：Windows 显示缩放非 100%（如 124%，注册表 `AppliedDPI=119`）时，Chromium 计算样式出现分数像素——2px outline 实算 1.61345px、275px 宽度实算 274.99px，`verify:desktop` 的 dev e2e 像素/布局断言与部分点击用例会失败。CI runner 为 100% 缩放，同 SHA 全绿。本地验收请用 `pnpm pack:desktop --no-verify`（与 `desktop-unsigned` 作业同模式：只跑安装副本 smoke，不跑 dev e2e），不要为本地环境噪声放宽断言。
- **tag 前移重试只救得了桌面附件，救不了 npm**：npm 版本不可覆盖，`planPublication` 只在「已存版本 integrity 与候选 tarball 完全一致」时跳过；修复提交后前移 tag 重跑 Release，publish 会因 integrity mismatch 拒绝（或被上游 verify 挡住 skipped）。`desktop-unsigned` 作业只依赖 prepare（`if: always()`），可独立重建并覆盖上传安装包。因此「修桌面打包问题」可以 tag 前移 + 重建附件；**要让修复进 npm 必须升版本号发布**（v0.1.2 的 shell 兜底修复即按此随 v0.1.3 进 npm）。
- **verify 红灯先拉日志再定性**：windows runner 负载抖动会让 PowerShell 探针撞 15s 超时（vitest 单测 5s 超时先红），表现为与代码无关的偶发失败。下结论前取 job 日志核对失败用例耗时与报错，同 SHA 此前全绿时优先重跑，不要直接当回归修。

## 1. 受控候选

`.github/workflows/desktop-candidate.yml` 仅手动触发，不发布 npm 或 GitHub Release。首次需维护者审核并手动提交、推送到 main，使工作流可见。版本发布流程会同步根、Core、MCP、CLI、host、desktop 六份清单和 `CLI_VERSION`，版本计算仍只在 `scripts/release.ts`。

先完成发布文档，经维护者运行既有 `pnpm release 0.1.0` 交互升版，再手动推送 main 等待 Verify。以升版提交的完整 SHA 触发候选，暂不推送版本标签。入口要求分支为 main、输入 SHA 等于触发时 main HEAD，工作区干净；不能从任意 PR 或本机环境带入证书生成正式候选。main 后续变动时不能用变更后的工作流触发旧 SHA 构建，需明确重定候选或保留原冻结运行。

四个原生任务：macos-15/arm64、macos-15-intel/x64、windows-2025/x64、ubuntu-24.04/x64。每个任务核验 `process.platform/arch`，Linux 使用 xvfb，不加 `--no-sandbox`。runner 标签依据 [GitHub 官方清单](https://docs.github.com/en/actions/reference/runners/github-hosted-runners)，平台范围仍须实际安装验收。

配置 GitHub Environments，并限制为 main、启用所需人工保护：

| 环境 | 必需凭证 |
|---|---|
| `desktop-macos` | `CSC_LINK`（证书）、`CSC_KEY_PASSWORD`、`CSC_NAME`（完整 Developer ID Application 主体）、`APPLE_TEAM_ID`、`APPLE_API_KEY_BASE64`、`APPLE_API_KEY_ID`、`APPLE_API_ISSUER` |
| `desktop-windows` | `CSC_LINK`、`CSC_KEY_PASSWORD`、`KPBL_WINDOWS_SIGNER_THUMBPRINT`（审核的签名证书指纹） |
| `desktop-linux` | 无 OS 代码签名凭证，仍执行来源、验证与附件门禁 |

macOS API key 仅写入 runner 临时文件，结束后删除。候选子进程仅显式继承签名所需字段，不继承模型凭证或发布令牌；测试打包仍剥离签名字段。证书身份、公证配置参考 [electron-builder macOS](https://www.electron.build/v26/docs/mac/)及[公证文档](https://www.electron.build/v26/docs/notarization/)。

候选命令禁止 `--dir`、`--no-verify`、`--native-dmg`。CSC_NAME 保存完整审核主体；传给 builder 的 selector 单独去掉 Developer ID Application 类型前缀，最终 codesign Authority 仍核对完整主体，不要求维护者修改凭证展示名称。macOS 启用 hardened runtime、entitlements 和 Developer ID 签名，验证应用团队/主体、codesign、Gatekeeper 和装订；DMG 另提交 notarytool，要求 Accepted 后装订并验证。Windows 开启代码签名，核验应用和 NSIS 签名状态与预期指纹。缺凭证或验证失败均阻断，不能自动变成正式未签名包。

安装副本 smoke 使用标准 `HOME/USERPROFILE` 与 `--user-data-dir` 隔离，并断言实际 userData；不启用候选禁止的专用测试目录覆盖。它不代替 NSIS 安装/升级/卸载、Gatekeeper 下载隔离标志、通知权限或人工平台验收。

## 2. 不可变附件与审核

> 本节只在启用签名附件流程（`KPBL_DESKTOP_RELEASE=true`）时构成发布要求；未签名自用版跳过本节，改由 `release.yml` 的 `desktop-unsigned` 作业产出并上传测试包。

上传 artifact 名称固定 `desktop-<platform>-<arch>-<完整SHA>-<runAttempt>`，30 天保留，包含安装器、许可、哈希和 `candidate-build.json`。过期后不能重建替代已审核附件；应重新生成并审核候选。`candidate-build.json` 记录完整 SHA、dirty=false、验证状态、平台/架构、run ID/attempt、实际签名身份，以及缺失许可状态。生成许可不等于人工审核。

审核人先下载实际四个平台附件，执行安装、启动、升级、卸载、用户数据保留与原生交互验收，再向原 `KPBL_RELEASE_EVIDENCE` JSON 增加 `desktop` 对象：

- `schemaVersion: 1`、`commit`、`version`、`reviewer`、`reviewedAt`、`licenseReviewed: true`。
- `gates` 必须有 `FLOW / IPC / STATE / CONFIG / LIFECYCLE / RENDER / PACKAGE / SOAK`。每项要求 passed、同 SHA、四个目标 coverage、HTTPS logs、worktreeDirty=false、debugOverride=false；SOAK 至少 1000 轮/30 分钟。该要求不替代原六类专项。
- `artifacts` 恰好覆盖 `darwin-arm64 / darwin-x64 / win32-x64 / linux-x64`。每条有 `target / runId / runAttempt / artifactId / artifactName / artifactDigest`、`installationReviewed: true`、`signing: {verified:true, identity:<实际主体或指纹>}`；Linux 的 identity 为 `not-required`。
- 每条 `files` 列出 artifact 中所有普通文件的原始相对名称与 SHA256，包括 `candidate-build.json` 和许可附件；不可只列安装器。artifactDigest 使用上传结果的 `sha256:...`，不能用某个内部文件摘要代替整个 archive 摘要。

```sh
pnpm verify:release-evidence --sha <完整候选SHA> --desktop-version 0.1.0 --manifest <审核清单>
```

原六项不齐、任意桌面专项 pending、缺平台、未审许可或附件不匹配都阻断。本文不是通过清单，不提供默认通过的示例值。

## 3. 发布同一批字节

人工审核并设置证据变量后，维护者再手动推送同一标签。Release 在 prepare 与 publish 两次检查证据：默认跳过（个人自用版口径），`KPBL_RELEASE_STRICT=true` 时按六类原专项强制校验；`KPBL_DESKTOP_RELEASE=true` 时才下载审核的 artifact ID，核对仓库、工作流路径、workflow_dispatch、成功结论、SHA、run attempt、archive digest、候选元数据及逐文件哈希；拒绝额外文件、替换字节、目录逃逸或符号链接。

校验完成后才发布原三份 npm 包，桌面不重新构建、签名或上传新候选。GitHub Release 中桌面附件加 `desktop-<target>__` 前缀并将子目录分隔替换为 `__`，避免四平台的同名许可/清单冲突；只复制、改上传名称，字节和 SHA256 保持不变。命名映射须结合审核的原始 `files` 使用。artifact 的机制与生命周期参考 [GitHub 官方说明](https://docs.github.com/en/actions/tutorials/store-and-share-data)。

所有提交、推送、环境/凭证配置和最终发布仍由维护者执行。本地自动验证只证明实现拒绝了错误输入，不证明这些外部步骤已经完成。

## 4. 应用内更新（v0.1.4 U0.1 / U0.2）

桌面「设置 → 诊断 → 关于与更新」提供手动检查入口，只在用户点按钮时请求
`https://api.github.com/repos/tedburner/kapibala/releases/latest`，启动时**不自动联网**：

- 版本比较用 semver 口径（`v` 前缀忽略，预发布低于同号正式版）；非法 tag 视为「无法判断」。
- 资产按显式矩阵匹配：`darwin-arm64 → -mac-arm64.(dmg|zip)`、`darwin-x64 → -mac-x64.(dmg|zip)`、
  `win32-x64 → -win-x64.exe`、`linux-x64 → -linux-x64.AppImage`；未知 target 直接返回「无法判断」。
- 校验清单读取单份 `SHA256SUMS.txt`；为兼容旧 Release，仍先查同平台 `SHA256SUMS-<suffix>.txt`，缺失时回退通用清单；
  缺安装包或缺清单显示「没有匹配当前平台的安装包」，不做模糊猜测。
- 网络失败、HTTP 非 2xx、响应非法统一降级为「暂时无法检查更新」，不阻断启动与其它功能。

下载与手动安装（U0.2）只由同一区块的「下载安装包」按钮触发，**不自动下载、不静默安装**：

- 下载地址只来自主进程保存的上一次检查结果，页面不能指定 URL；下载与摘要请求都必须指向
  `https://github.com/`（发布资产域名），否则直接拒绝。
- 先取 `SHA256SUMS`，确认清单中存在目标安装包条目后才下载正文；清单缺失、条目缺失都拒绝，
  **不提供跳过校验的开关**。
- 正文流式写入系统下载目录（`app.getPath('downloads')`）的临时文件，计算 SHA256 与清单条目
  严格一致后才改为正式文件名并 `shell.openPath` 唤起安装；不一致立即删除并提示重试。
- 下载可取消（删除临时文件，不留半成品）与失败重试；同一时刻只允许一个下载。
- `SHA256SUMS` 与安装包同源，只证明文件完整，**不证明来源、不防替换**；更新包**未签名**，
  用户需手动完成安装。macOS 若仍拦截，需右键「打开」或执行
  `xattr -dr com.apple.quarantine <安装包>`；Windows 会触发 SmartScreen。

