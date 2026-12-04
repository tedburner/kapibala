/**
 * @fileoverview 轻量 LSP 语言服务注册表与启动摘要。
 *
 * 设计取舍：
 * - 只登记 10 个常见语言，命令固定、参数固定，避免从模型或配置注入任意可执行命令。
 * - 启动摘要绑定「命令 + 参数 + 项目真实路径」，同一项目内批准一次即可复用；
 *   项目路径或命令变化都会产生新摘要，必须重新批准。
 * - 服务器可执行文件缺失只标记 unavailable，不抛错、不自动安装。
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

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
  /** 启动摘要（命令 + 参数 + 项目路径）的 sha256。 */
  digest: string;
  /** 可执行文件是否在 PATH 中；缺失时诊断跳过。 */
  available: boolean;
}

/** 支持的 10 个语言服务器定义；顺序即展示顺序。 */
const DEFINITIONS: ReadonlyArray<Omit<LanguageServer, 'digest' | 'available'>> = [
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

/** 在 PATH 中查找可执行文件；Windows 兼容 .cmd/.exe 后缀。 */
function findCommand(command: string): string | undefined {
  const pathValue = process.env.PATH ?? '';
  const separator = process.platform === 'win32' ? ';' : ':';
  const suffixes = process.platform === 'win32' ? ['', '.cmd', '.exe', '.bat'] : [''];
  for (const directory of pathValue.split(separator)) {
    if (!directory) continue;
    for (const suffix of suffixes) {
      const candidate = path.join(directory, `${command}${suffix}`);
      try {
        const stat = fs.statSync(candidate);
        if (stat.isFile()) return candidate;
      } catch {
        /* 继续搜索。 */
      }
    }
  }
  return undefined;
}

/** 计算启动摘要；路径由调用方先做 realpath 归一。 */
export function languageServerDigest(
  command: string,
  args: readonly string[],
  projectRoot: string,
): string {
  return createHash('sha256')
    .update(`${command}\0${args.join('\0')}\0${projectRoot}`)
    .digest('hex');
}

/** 构造完整注册表；`projectRoot` 必须是已归一真实路径。 */
export function listLanguageServers(projectRoot: string): LanguageServer[] {
  return DEFINITIONS.map((definition) => ({
    ...definition,
    digest: languageServerDigest(definition.command, definition.args, projectRoot),
    available: findCommand(definition.command) !== undefined,
  }));
}

/** 按文件扩展名解析语言服务器；未知扩展返回 undefined。 */
export function resolveLanguageServer(
  filePath: string,
  projectRoot: string,
): LanguageServer | undefined {
  const extension = path.extname(filePath).toLowerCase();
  const definition = DEFINITIONS.find((entry) => entry.extensions.includes(extension));
  if (!definition) return undefined;
  return {
    ...definition,
    digest: languageServerDigest(definition.command, definition.args, projectRoot),
    available: findCommand(definition.command) !== undefined,
  };
}

/** 解析到的可执行文件绝对路径；缺失返回 undefined。 */
export function resolveServerBinary(server: LanguageServer): string | undefined {
  return findCommand(server.command);
}

/** 文件路径转 `file://` URI；编码空格与非 ASCII。 */
export function toFileUri(filePath: string): string {
  const normalized = filePath.split(path.sep).join('/');
  return `file://${normalized.startsWith('/') ? '' : '/'}${encodeURI(normalized)}`;
}
