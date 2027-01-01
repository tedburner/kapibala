import { globTool, grepTool, readFileTool } from '../../capabilities/tools/builtin/fs.js';
import type { Tool } from '../../capabilities/tools/index.js';

/** 后台只读任务只信任内置实现的对象身份，同名插件、替换注册和权限缓存均不能扩权。 */
export class NonInteractiveReadOnlyGuard {
  private readonly reads = new Set<unknown>([readFileTool, globTool, grepTool]);

  /** 可见性和最终执行共用同一个判定，未识别的工具一律拒绝。 */
  allows(tool: Tool) {
    return this.reads.has(tool);
  }
}
