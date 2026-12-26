/**
 * Core 允许的受控运行时依赖白名单。
 *
 * 独立为纯 ESM 数据模块（`.mjs` + `.d.mts`），使原生 Node（发布工作流直接执行 `scripts/release.ts`）、
 * `tsx`、`tsc` 与 `vitest` 均可直接加载，避免 `.ts` 跨文件相对导入在原生 Node 类型擦除模式下因找不到 `.js` 而失败。
 * 准入约束：仅限纯 JS、零传递依赖、不耦合宿主 UI/终端的轻量算法包，避免 Core 依赖树失控。
 */
export const ALLOWED_CORE_RUNTIME_DEPENDENCIES = new Set(['webxtract']);
