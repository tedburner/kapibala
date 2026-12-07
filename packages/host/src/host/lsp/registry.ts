/**
 * @fileoverview 轻量 LSP 语言服务注册表与启动摘要。
 *
 * 设计取舍：
 * - 只登记 10 个常见语言，命令固定、参数固定，避免从模型或配置注入任意可执行命令。
 * - 启动摘要绑定声明命令、解析后的真实启动目标与项目真实路径；切换二进制须重新批准。
 * - 服务器可执行文件缺失只标记 unavailable，不抛错、不自动安装。
 */

import { createHash } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { type ResolvedExternalCommand, resolveExternalCommand } from '../external/process.js';

/** 语言标识与语言服务器启动描述的静态条目。 */
export interface LanguageServer {
  /** LSP `languageId`。 */
  languageId: string;
  /** 覆盖的扩展名（小写，含点）。 */
  extensions: readonly string[];
  /** 可执行文件名。 */
  command: string;
  /** 固定启动参数。 */
  args: readonly string[];
  /** 启动摘要，绑定项目、声明命令与解析后的真实目标。 */
  digest: string;
  /** 可执行文件是否在 PATH 中；缺失时诊断跳过。 */
  available: boolean;
  /** 已验证为可直接启动的命令；Windows 标准 npm/pnpm 垫片在此完成静态解包。 */
  launch?: ResolvedExternalCommand;
}

/** 支持的 10 个语言服务器定义；顺序即展示顺序。 */
type LanguageServerDefinition = Omit<LanguageServer, 'digest' | 'available' | 'launch'>;

const DEFINITIONS: ReadonlyArray<LanguageServerDefinition> = [
  {
    languageId: 'typescript',
    extensions: ['.ts', '.tsx', '.mts', '.cts'],
    command: 'typescript-language-server',
    args: ['--stdio'],
  },
  {
    languageId: 'javascript',
    extensions: ['.js', '.jsx', '.mjs', '.cjs'],
    command: 'typescript-language-server',
    args: ['--stdio'],
  },
  {
    languageId: 'python',
    extensions: ['.py', '.pyi'],
    command: 'pyright-langserver',
    args: ['--stdio'],
  },
  {
    languageId: 'rust',
    extensions: ['.rs'],
    command: 'rust-analyzer',
    args: [],
  },
  {
    languageId: 'go',
    extensions: ['.go'],
    command: 'gopls',
    args: ['serve'],
  },
  {
    languageId: 'java',
    extensions: ['.java'],
    command: 'jdtls',
    args: [],
  },
  {
    languageId: 'c',
    extensions: ['.c', '.h'],
    command: 'clangd',
    args: [],
  },
  {
    languageId: 'cpp',
    extensions: ['.cc', '.cpp', '.cxx', '.hpp', '.hh'],
    command: 'clangd',
    args: [],
  },
  {
    languageId: 'ruby',
    extensions: ['.rb'],
    command: 'solargraph',
    args: ['stdio'],
  },
  {
    languageId: 'php',
    extensions: ['.php'],
    command: 'intelephense',
    args: ['--stdio'],
  },
];

/** 计算启动摘要；路径由调用方先做 realpath 归一，纳入 `languageId` 防共用二进制的语言串权。 */
export function languageServerDigest(
  command: string,
  args: readonly string[],
  projectRoot: string,
  launch?: ResolvedExternalCommand,
  languageId?: string,
): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        languageId ?? '',
        command,
        args,
        projectRoot,
        launch?.executable,
        launch?.args,
      ]),
    )
    .digest('hex');
}

/** 解析失败只反映为不可用，避免一个缺失或无法安全解包的服务器阻断其他语言。 */
function resolveDefinition(
  definition: LanguageServerDefinition,
  projectRoot: string,
): LanguageServer {
  let launch: ResolvedExternalCommand | undefined;
  try {
    launch = resolveExternalCommand(definition);
  } catch {
    /* 不回传主机路径或平台解析细节。 */
  }
  return {
    ...definition,
    digest: languageServerDigest(
      definition.command,
      definition.args,
      projectRoot,
      launch,
      definition.languageId,
    ),
    available: Boolean(launch),
    ...(launch ? { launch } : {}),
  };
}

/** 构造完整注册表；`projectRoot` 必须是已归一真实路径。 */
export function listLanguageServers(projectRoot: string): LanguageServer[] {
  return DEFINITIONS.map((definition) => resolveDefinition(definition, projectRoot));
}

/** 按文件扩展名解析语言服务器；未知扩展返回 undefined。 */
export function resolveLanguageServer(
  filePath: string,
  projectRoot: string,
): LanguageServer | undefined {
  const definition = findDefinition(filePath);
  return definition ? resolveDefinition(definition, projectRoot) : undefined;
}

/** 不查找二进制即可筛出支持的扩展名，非代码文件不占用写后诊断预算。 */
export function supportsLanguageServer(filePath: string): boolean {
  return findDefinition(filePath) !== undefined;
}

/** 按扩展名查询静态语言定义，供诊断筛选与实际解析共同使用。 */
function findDefinition(filePath: string): LanguageServerDefinition | undefined {
  const extension = path.extname(filePath).toLowerCase();
  return DEFINITIONS.find((entry) => entry.extensions.includes(extension));
}

/** 文件路径转 `file://` URI；编码空格与非 ASCII。 */
export function toFileUri(filePath: string): string {
  return pathToFileURL(filePath).href;
}
