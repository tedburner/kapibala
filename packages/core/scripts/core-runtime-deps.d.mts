/**
 * Core 允许的受控运行时依赖白名单。
 * 准入约束：仅限纯 JS、零传递依赖、不耦合宿主 UI/终端的轻量算法包，避免 Core 依赖树失控。
 */
export declare const ALLOWED_CORE_RUNTIME_DEPENDENCIES: ReadonlySet<string>;
