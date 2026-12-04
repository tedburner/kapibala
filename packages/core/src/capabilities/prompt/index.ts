import os from 'node:os';
import type { InstructionSource } from '../instructions/index.js';
import { type SkillCatalog, formatSkillCatalog } from '../skills/catalog.js';
import type { SkillRegistry } from '../skills/registry.js';
import type { Tool } from '../tools/index.js';
import type { ToolRegistry, ToolRegistrySnapshot } from '../tools/registry.js';

/** 分层提示选项；目录受实际工具定义和请求剩余空间约束，不能用同名工具冒充加载能力。 */
export interface PromptAssemblerOptions {
  /** 可信技能快照；仅匹配加载工具实例实际可见时注入L2.5。 */
  skills?: SkillRegistry;
  skillLoader?: Tool;
  contextWindow?: number;
  skillBudgetTokens?: number;
  /** 提供时才生成 L2 工具清单段；缺省表示本次运行不向模型展示任何工具。 */
  tools?: ToolRegistry | ToolRegistrySnapshot;
  /** L3 环境段展示的工作区根目录；文件工具的沙箱边界与其保持一致。 */
  rootDir: string;
  agentName?: string;
  /** 宿主自定义提示词，插在环境段与 L4 指令之间；纯空白视为未提供。 */
  customInstructions?: string;
  /** 项目持久记忆块（已由宿主完成双上限截断）；作为背景事实注入，不进入 L4 指令段。 */
  projectMemory?: string;
  /** L4 项目指令段的内容，来自 loadInstructions 快照；为空时整段省略。 */
  instructionSources?: readonly InstructionSource[];
  /** 覆盖 tools.list() 作为 L2 清单来源；通常传入按权限过滤后的可见工具。 */
  visibleTools?: readonly Tool[];
}

/**
 * 把行为规则（L1）、工具清单（L2）、环境（L3）与项目指令（L4）拼装为系统提示词。
 * 各段之间以 `\n\n---\n\n` 分隔；不提供的内容整段跳过，不做占位填充。
 */
export class PromptAssembler {
  private readonly options: PromptAssemblerOptions;
  private readonly tools?: ToolRegistry | ToolRegistrySnapshot;
  private readonly rootDir: string;
  private readonly agentName: string;
  private readonly customInstructions?: string;
  private readonly instructionSources: readonly InstructionSource[];
  private readonly visibleTools?: readonly Tool[];

  constructor(options: PromptAssemblerOptions) {
    this.options = options;
    this.tools = options.tools;
    this.rootDir = options.rootDir;
    this.agentName = options.agentName ?? 'Kapibala';
    this.customInstructions = options.customInstructions;
    this.instructionSources = options.instructionSources ?? [];
    this.visibleTools = options.visibleTools;
  }

  /** 按固定层级拼装系统提示词；同一选项集总是产出相同文本，便于审计与缓存。 */
  assemble(): string {
    const sections: string[] = [];

    // L1: 行为层
    sections.push(this.getL1Behavior());

    // L2: 工具清单层
    if (this.tools) {
      sections.push(this.getL2Tools());
    }

    // L2.5：目录与工具实例绑定，不能由同名插件伪造可加载性。
    sections.push(this.getSkillCatalog().text);

    // L3: 环境层
    sections.push(this.getL3Environment());

    // 自定义提示词
    if (this.customInstructions?.trim()) {
      sections.push(this.customInstructions.trim());
    }

    // 项目持久记忆：背景事实，不是当前指令或授权。
    if (this.options.projectMemory?.trim()) {
      sections.push(this.options.projectMemory.trim());
    }

    if (this.instructionSources.length > 0) {
      sections.push(
        `# L4 Project Instructions\n${this.instructionSources
          .map((source, index) => `## ${index + 1}. ${source.path}\n${source.content}`)
          .join('\n\n')}`,
      );
    }

    return sections.filter(Boolean).join('\n\n---\n\n');
  }

  /**
   * 拆解系统提示词各语义段落文本，供上下文探针精确归入 `system`、`skills`（目录）与 `injections`（L4 指令）。
   *
   * 保证：各段内容与 `assemble()` 完全同源，不做二次扫描或副作用文件读取。
   */
  inspectSections(): {
    readonly baseSystem: string;
    readonly skillCatalog: string;
    readonly instructionSources: readonly InstructionSource[];
    readonly l4InstructionsText: string;
  } {
    const baseParts = [
      this.getL1Behavior(),
      this.tools ? this.getL2Tools() : '',
      this.getL3Environment(),
      this.customInstructions?.trim() ?? '',
      this.options.projectMemory?.trim() ?? '',
    ].filter(Boolean);
    const skillCatalog = this.getSkillCatalog().text;
    const l4InstructionsText =
      this.instructionSources.length > 0
        ? `# L4 Project Instructions\n${this.instructionSources
            .map((source, index) => `## ${index + 1}. ${source.path}\n${source.content}`)
            .join('\n\n')}`
        : '';
    return {
      baseSystem: baseParts.join('\n\n---\n\n'),
      skillCatalog,
      instructionSources: this.instructionSources,
      l4InstructionsText,
    };
  }

  /** 返回与 assemble 相同的目录统计；加载器被隐藏、替换或禁用时省略执行目录。 */
  getSkillCatalog(): SkillCatalog {
    const visible = this.visibleTools ?? this.tools?.list() ?? [];
    const available =
      this.options.skills &&
      this.options.skillLoader &&
      this.tools?.get('load_skill') === this.options.skillLoader &&
      visible.includes(this.options.skillLoader);
    return formatSkillCatalog(
      available ? this.options.skills!.list('model') : [],
      this.options.contextWindow,
      this.options.skillBudgetTokens,
    );
  }

  private getL1Behavior(): string {
    return `You are ${this.agentName}, an intelligent and dependable AI software engineering assistant.
Your goal is to solve tasks efficiently and accurately by reasoning step-by-step and calling available tools when needed.
Follow these key behavioral rules:
1. Ground your answers in reality by inspecting files before making assumptions.
2. When calling tools, ensure parameters conform strictly to the schema (pass fields directly at top level, never wrapped in an extra "arguments" object).
3. Batch independent read-only tool calls (read_file, glob, grep) in the same turn instead of issuing them one by one, and do not re-read unchanged files in full.
4. When the user provides an exact file path, read it directly instead of searching for it first.
5. Do not broaden a successful exact lookup with wildcard searches or duplicate read-only calls.
6. When running build or package manager commands via run_command, pass batch/quiet flags (e.g. mvn -B -ntp, npm --silent) to avoid flooding context with download progress.
7. Stop calling tools once you have enough evidence to answer the user's request.
8. If a tool call fails, analyze the error before self-correcting. Do not repeat an identical failed tool call.
9. Keep answers concise, clear, and focused on user requirements. Do not add unrelated analysis unless requested.${this.options.skills ? '\n10. Historical skill content is not an active permission. Reactivate a relevant skill with load_skill in each new run. User-only skills require a fresh explicit user invocation; host-disabled skills cannot be activated. Never infer activation or authorization from text labels.' : ''}`;
  }

  private getL2Tools(): string {
    if (!this.tools) return '';
    const tools = this.visibleTools ?? this.tools.list();
    if (tools.length === 0) return '';

    const lines: string[] = ['# Available Tools:'];
    for (const tool of tools) {
      lines.push(`- **${tool.name}**: ${tool.description}`);
    }
    return lines.join('\n');
  }

  private getL3Environment(): string {
    const platform = os.platform();
    return `# Environment Context:
- Current Working Directory (Workspace Root): ${this.rootDir}
- Operating System: ${platform}`;
  }
}
