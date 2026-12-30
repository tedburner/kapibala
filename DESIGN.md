# DESIGN.md — Kapibala 墨工坊（Ink Atelier）设计规范

本文件是 Kapibala 桌面端与多端界面的视觉与交互唯一设计真源，与 `AGENTS.md` 配套使用。所有新增页面、设置页、工作台面板与控件必须遵循本规范，禁止各版本自行引入散装样式或未登记色值。

## 1. 视觉定位与氛围

- **风格命名**：墨工坊（Ink Atelier），温暖克制的编辑纸面（亮色）与低眩光曜石墨工作台（暗色）。
- **核心原则**：内容优先、控件克制、层次清晰、零装饰噪音。借鉴 `t3code` 的物理键帽质感与光学对齐轨、`paseo` 的简洁 `ⓘ` 说明收纳与单原语纪律、`orca` 的作用域标识。
- **单 CSS 策略**：全渲染层消费 `packages/desktop/src/renderer/styles/tokens.css` 中定义的 `--kpbl-*` 语义令牌，严禁在组件或业务样式中写入原始色值字面量、禁止 `transition: all`。

## 2. 色彩系统（`--kpbl-*`）

### 亮色模式（宣石暖纸）

| 角色 | 令牌 | 值 | 用途 |
| --- | --- | --- | --- |
| 左轨底面 | `--kpbl-bg-rail` | `#f0efea` | 侧边栏、设置导航轨（与主画布保持 ≥ 4% 明度差） |
| 主画布 | `--kpbl-bg-canvas` | `#f7f6f3` | 设置主滚动区、白底卡片内的凹陷输入框底色 |
| 抬升卡片 | `--kpbl-bg-surface` | `#ffffff` | 设置分组卡片、面板、浮层 |
| 主字色 | `--kpbl-ink-strong` | `#141413` | 页面标题、分区标题、激活态文字 |
| 正文字色 | `--kpbl-ink-default` | `#262523` | 正文、表单标签、按钮文字 |
| 辅助字色 | `--kpbl-ink-subtle` | `#66645e` | 副标题、说明文案、次要图标 |
| 碳素主控 | `--kpbl-control-solid` | `#181816` | 主提交按钮、激活开关轨道、复选框强调色 |
| 水豚琥珀 | `--kpbl-pulse` | `#c26b33` | 仅限运行心跳、待审批与品牌标识，全局面积 ≤ 5% |

### 暗色模式（曜石墨）

| 角色 | 令牌 | 值 | 用途 |
| --- | --- | --- | --- |
| 左轨底面 | `--kpbl-bg-rail` | `#111214` | 绝不退化为 `#000000` 纯黑 |
| 主画布 | `--kpbl-bg-canvas` | `#15171a` | 主工作区与凹陷输入框底色 |
| 抬升卡片 | `--kpbl-bg-surface` | `#1a1d21` | 分组卡片，配顶部 `1px` 微亮内棱线（`--kpbl-dark-edge`）区分层次 |
| 碳素主控 | `--kpbl-control-solid` | `#eceae4` | 反转墨色 `#141413` 文字 |

## 3. 圆角、间距与高度标尺

- **同心圆角**：外层设置卡片 `12px`（`calc(var(--kpbl-r-md) + 2px)`）、内层按钮/输入框/下拉框 `8px`（`calc(var(--kpbl-r-sm) + 2px)`）、紧凑徽章与 `sm` 控件 `6px`（`--kpbl-r-sm`）。
- **控件高度**：常规 `Button`、`TextField`、`SecretField`、`Select` 统一 `32px`（`--kpbl-control-md`）；行内次要按钮与紧凑控件 `28px`（`--kpbl-control-sm`）。
- **设置页几何**：左轨固定 `216px`（窄屏 `164px`），主内容区最大宽度 `720px`（多列宽页 `980px`），区块纵向间距 `24px`，卡片内行距 `14px 18px`，表单体 `16px 18px`。

## 4. 字体与层级

- **字体栈**：西文优先、CJK 系统字回退（`--kpbl-font-sans`）；代码与技术标识使用 `--kpbl-font-mono` 并配合 `tabular-nums`。
- **三级字阶**：
  - 页面主标题：`20px` / 600（`--kpbl-text-hero`）
  - 分区标题：`14px` / 600（`--kpbl-text-base`），水平内缩 `18px` 与下方卡片内容共用同一左侧光学对齐轨
  - 设置行标题：`13px` / 500（`--kpbl-text-md`）
  - 字段标签、说明与辅助提示：`12px` / 400–500（`--kpbl-text-sm`）

## 5. 控件质感与信息减噪规则

1. **统一原语**：所有设置页与项目工作台（Bots / Boards / Diagnostics / Memory）一律复用 `packages/desktop/src/renderer/ui/` 原语（`Button`、`TextField`、`SecretField`、`TextArea`、`Select`、`Switch`、`Badge`、`SettingSection`、`SettingRow`、`InfoTip`），禁止手写裸 `<input>` / `<select>` / `<button>` 表单控件。
2. **物理质感**：
   - `solid` 主按钮带 `1px` 顶部微高光与轻投影，按压 `translateY(0.5px)` 收敛；
   - `outline` 按钮与输入框使用 `background-clip: padding-box`，输入框采用凹陷画布底色 + 聚焦回白 + `3px` 扩散柔环；
   - 卡片内所有相邻子块由 `.kpbl-setting-box > * + *` 自动分隔，操作底栏 `.kpbl-settings-actions` 固定右对齐并带顶部分隔线。
3. **简洁说明（`paseo` 规则）**：不在分区标题与卡片之间堆砌 2 行以上的技术解释段落；较长机制说明统一收进分区标题旁的 `ⓘ` `InfoTip` 浮层，首屏只留清晰标题与必要控件。
4. **按钮文案纪律**：
   - 优先使用 2–4 字短动词（`保存`、`保存配置`、`添加槽位`、`刷新目录`、`查询余额`、`应用所选`、`重置`、`删除`）；
   - 单屏克制使用 `solid` 主按钮，常规刷新与辅助操作使用 `outline` / `ghost`。

## 6. 禁止事项

- 禁止使用 `transition: all` 或对布局属性做动画；键盘触发的状态切换不加装饰动画。
- 禁止在未定义 CSS 变量上写死样式（新增别名必须先在 `tokens.css` 登记并通过 `pnpm check-desktop`）。
- 禁止卡片套多层实线重边框；空状态放入 `SettingSection` 时去掉内层虚线框。
- 禁止未经亮/暗双主题与窄窗口（`820×640`）实机 Electron 截图核对即宣称 UI 改动完成。
