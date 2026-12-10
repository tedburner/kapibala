import minimist from 'minimist';
import { CLI_VERSION } from './version.js';

/** 使用统一选项表解析主入口 CLI 参数（含无头流与预算熔断标志）。 */
export function parseCliArgv(normalizedArgv: string[]): minimist.ParsedArgs {
  return minimist(normalizedArgv, {
    string: [
      'model',
      'role',
      'agent',
      'base-url',
      'api-key',
      'prompt',
      'permission',
      'shell',
      'resume',
      'output-detail',
      'output-format',
      'max-turns',
      'max-budget-usd',
      'on-approval-blocked',
    ],
    boolean: [
      'help',
      'version',
      'debug',
      'disable-shell',
      'continue',
      'mcp',
      'include-thinking',
      'dont-ask',
    ],
    default: { mcp: true },
    alias: { m: 'model', h: 'help', v: 'version', p: 'prompt' },
  });
}

/** 生成 CLI 帮助文本（含无头结构化流与预算熔断选项）。 */
export function buildCliHelpText(): string {
  return `
卡皮巴拉 (kpbl) v${CLI_VERSION} - AI Agent Harness

使用方式:
  kpbl [选项] [问题/指令]
  kpbl serve --stdio
  kpbl daemon start|status|stop
  kpbl connect [--workspace <path>] [--resume <id>] [-p <text>]
  kpbl acp [--cwd <dir>] [--model <id>] [--mode <approval|plan|auto>]

选项:
  -m, --model <id>              指定模型配置 ID
  --role <default|fast|review>  按模型角色选择配置
  --agent <name>                指定启动智能体
  --base-url <url>              覆盖服务端点地址
  --api-key <key>               覆盖 API Key
  -p, --prompt <text>           单次问答模式
  --permission <mode>           权限模式 (approval|plan|auto|full-access)
  --output-detail <level>       输出详略 (compact|detailed)
  --output-format <fmt>         无头输出格式 (text|json|stream-json)
  --include-thinking            stream-json 模式下包含 thinking 增量
  --max-turns <n>               单次运行最大步数上限
  --max-budget-usd <amount>     轮次间估算预算熔断阈值（需 USD 定价模型）
  --dont-ask                    非交互权限拒绝（遇审批绝不挂起）
  --on-approval-blocked <act>   非交互审批受阻行为 (abort|continue，默认 abort)
  --shell <pref>                指定 Shell 解释器
  --disable-shell               禁用 run_command 工具
  --no-mcp                      停用 MCP 生态服务与提示词
  --continue                    续答当前项目最近有内容的会话
  --resume <id>                 按完整 ID 或唯一前缀恢复会话
  -w, --worktree [branch]       在受管独立 Git Worktree 分支中启动会话
  -v, --version                 查看当前版本
  -h, --help                    查看帮助信息

提示:
  输入 /model 可浏览全部内置模型（DeepSeek / OpenAI / Claude / Gemini / Qwen / Kimi / GLM / Ollama）。
`;
}
