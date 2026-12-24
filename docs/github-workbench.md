# GitHub 工作台（`gh` CLI）

`v0.1.15` 在桌面右侧工作台提供基于本机 `gh` CLI 的 GitHub Issue / Pull Request 工作台：只读浏览直接可用，所有写操作必须经过草稿与人工二次确认。

## 前置条件

1. 本机安装 GitHub CLI：`gh --version`。
2. 完成登录授权：`gh auth login`。
3. 当前工作区是一个 Git 仓库，且已配置 GitHub remote（`origin` 指向 GitHub）。

工作台通过 `github.probe` 检查 `gh` 是否已安装、已登录以及是否存在 GitHub remote；缺少任一项时面板会给出明确提示而不是报错退出。`gh` 以 `shell: false` 和固定参数数组执行，不拼接 shell 字符串，带 20 秒超时与 2 MiB 输出上限，错误输出中的 URL 凭据、Token、`Authorization` 头与绝对路径会被清理。

## 使用入口

1. 选中一个工作区（或其受管 Worktree）并打开右侧工作台。
2. 进入 **变更** 标签，点击工具栏中的 **GitHub** 按钮展开面板。
3. 面板以两组列表展示当前仓库的 **Issues** 与 **Pull Requests**（默认各拉取 `state: open` 的前 30 条，接口上限 100 条）。

## 只读能力

| 操作 | 说明 |
|---|---|
| 查看 Issues | 编号、标题、状态、作者、标签与更新时间等摘要 |
| 查看 Pull Requests | 编号、标题、状态、作者、`head → base` 分支与草稿标记 |
| 查看 PR Diff | 按文件边界截断：单文件 ≤ 16 KiB、整份 PR 总计 ≤ 64 KiB；截断时返回 `truncated: true`，不会因大 PR 拖垮界面 |
| 一键插入输入框 | 把选中的 Issue / PR 包成 `<github-issue>` / `<github-pr>` 引用块插入当前输入框草稿，由主会话或外部代理继续分析，不会自动提交评论 |

## 写操作与两步确认

写操作绝不会由模型或面板自动执行：

1. 在 Issue 行点击「起草评论」，或在 PR 行点击「起草评审」，在草稿区输入内容。
2. 点击 **预览并确认**，进入二次确认状态；若在确认后继续修改正文，确认态会自动撤销，需重新确认。
3. 点击 **确认提交到 GitHub**，此时才会以 `confirmedByUser: true` 调用宿主写入接口并执行对应 `gh` 命令。

宿主侧（`GitHubWorkbenchService`）再次强制校验 `confirmedByUser === true`：未确认请求直接拒绝并记录 `github.write_rejected` 审计事件；确认成功后记录 `github.write_confirmed`。审计字段仅包含仓库目录摘要 `repoDigest`、动作 `ghAction`、条目编号与 `confirmed` 状态，不记录评论正文。

宿主 RPC 契约支持以下写动作：

| 动作 | 对应 `gh` 操作 | 说明 |
|---|---|---|
| `comment_issue` | `gh issue comment` | 对指定 Issue 发表评论 |
| `review_pr` | `gh pr review` | PR 评审（`comment` / `approve` / `request-changes`） |
| `create_pr` | `gh pr create` | 新建 PR（支持 `base` 与 `draft`） |

当前桌面面板直接暴露 Issue 评论与 PR 评审的草稿流程；`create_pr` 通过宿主服务与 IPC 契约提供，供调用方按同一人工确认约束接入。切换工作区或 Worktree 时，未提交草稿与列表状态会立即清空，避免跨仓库误提交。

## 安全与边界

- 只读查询和写操作都使用当前工作区（或 Worktree）作为 `gh` 工作目录，并受宿主工作区根校验约束。
- 工作台不保存 GitHub 登录态；认证完全复用本机 `gh` 配置。
- 当前面板默认只展示 open 状态的 Issue/PR，更多状态可通过宿主接口参数（`open` / `closed` / `merged` / `all`）查询。
- 本轮限制：不提供 CI 状态合并视图与多仓库聚合，不自动生成或自动提交评论草稿。
