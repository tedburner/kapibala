import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { SessionManager, resolveSessionProject } from '@kiturone/kapibala';
import { isProjectTrusted, loadSettings, trustProject } from '@kiturone/kapibala-host/host';
import { LIMITS, ProjectNameSchema, type Workspace } from '../shared/contracts.js';

/** Host 的空间登记簿；页面只能使用不透明 ID，路径仅来自 Main 原生选择或固定默认位置。 */
export class Workspaces {
  private readonly records = new Map<string, Workspace>();
  /** 文件夹选择器会预登记物理根，取消创建的候选目录不得进入远程授权。 */
  private readonly candidates = new Set<string>();
  /** 全局配置文件的轻量元数据缓存，避免高频流式事件逐片同步读盘解析。 */
  private trustCache?: {
    signature: string;
    settings: ReturnType<typeof loadSettings>['settings'];
  };
  readonly home: string;
  constructor(
    home: string,
    private readonly onWorkspaceChanged?: (id: string) => void,
  ) {
    if (!path.isAbsolute(home)) throw new Error('HOME_UNAVAILABLE');
    this.home = fs.realpathSync.native(home);
  }
  /** 按约定位置创建默认根，逐层拒绝向外重定向，不在其它目录降级执行。 */
  openDefault(): Workspace {
    try {
      return this.createDefault();
    } catch {
      throw new Error('DEFAULT_WORKSPACE_UNAVAILABLE');
    }
  }
  private createDefault(): Workspace {
    const basePath = path.join(this.home, '.kapibala');
    fs.mkdirSync(basePath, { recursive: true, mode: 0o700 });
    const base = fs.realpathSync.native(basePath);
    // 配置目录本身也属于边界，不能以重定向后的路径作为可信基准。
    if (!same(base, basePath) || !fs.statSync(base).isDirectory())
      throw new Error('DEFAULT_WORKSPACE_UNAVAILABLE');
    let current = base;
    for (const name of ['workspaces', 'default']) {
      const expected = path.join(current, name);
      if (!fs.existsSync(expected)) fs.mkdirSync(expected, { mode: 0o700 });
      const actual = fs.realpathSync.native(expected);
      if (!same(actual, expected) || !fs.statSync(actual).isDirectory())
        throw new Error('DEFAULT_WORKSPACE_UNAVAILABLE');
      current = actual;
    }
    fs.accessSync(current, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
    // 默认空间由应用自身创建并独占使用，视为可信根：首次启动把信任写入全局记录，
    // 与 CLI 共用同一份 trustedProjects，之后不再向用户重复确认。
    // 持久化失败（如配置锁遗留）时退回既有的确认流程，不阻断默认空间可用。
    try {
      const settings = loadSettings({ homeDir: this.home, includeProject: false }).settings;
      if (!isProjectTrusted(settings, current)) {
        trustProject(settings, current, { homeDir: this.home });
        this.trustCache = undefined;
      }
    } catch {
      /* 信任持久化失败保留用户确认流程。 */
    }
    return this.register(current, 'default');
  }
  /** 仅 Main 已确认的选择路径可调用；默认目录命中优先于祖先 Git 探测。 */
  registerProject(selection: string, candidate = false): Workspace {
    if (!path.isAbsolute(selection)) throw new Error('WORKSPACE_UNAVAILABLE');
    const actual = fs.realpathSync.native(selection);
    const expected = path.join(this.home, '.kapibala/workspaces/default');
    if (fs.existsSync(expected) && same(actual, fs.realpathSync.native(expected)))
      return this.openDefault();
    return this.register(resolveSessionProject(actual).projectRoot, 'project', candidate);
  }
  /** 每次信任、打开和运行前复核登记物理根；失效不能切换到其它空间。 */
  get(id: string, requireTrust = false): Workspace {
    const workspace = this.records.get(id);
    if (!workspace) throw new Error('WORKSPACE_NOT_FOUND');
    if (
      !same(fs.realpathSync.native(workspace.root), workspace.root) ||
      workspaceId(workspace.root) !== id
    )
      throw new Error('PATH_IDENTITY_CHANGED');
    if (workspace.kind === 'default') {
      const base = path.join(this.home, '.kapibala');
      if (!same(fs.realpathSync.native(base), base)) throw new Error('PATH_IDENTITY_CHANGED');
      const expected = path.join(base, 'workspaces/default');
      if (!same(fs.realpathSync.native(expected), expected) || !same(expected, workspace.root))
        throw new Error('PATH_IDENTITY_CHANGED');
    }
    workspace.trusted = isProjectTrusted(this.globalSettings(), workspace.root);
    if (requireTrust && !workspace.trusted) throw new Error('TRUST_REQUIRED');
    return { ...workspace };
  }
  /** 信任只能针对当前登记根和确认令牌；拒绝不会读取项目配置或启动工具。 */
  confirm(id: string, token: string, accept: boolean): Workspace {
    const workspace = this.get(id);
    if (token !== workspace.trustToken) throw new Error('SETTINGS_CONFLICT');
    if (!accept) return workspace;
    const settings = loadSettings({ homeDir: this.home, includeProject: false }).settings;
    trustProject(settings, workspace.root, { homeDir: this.home });
    this.trustCache = undefined;
    const confirmed = this.get(id);
    if (!this.candidates.has(id)) this.onWorkspaceChanged?.(id);
    return confirmed;
  }
  /** 创建仅登记显示名与已确认信任，不创建目录或会话；旧的已信任 UI 状态不能自动重新授信。 */
  addProject(id: string, name: string, token: string, acceptTrust: boolean): Workspace {
    name = ProjectNameSchema.parse(name);
    let workspace = this.get(id);
    if (workspace.kind !== 'project') throw new Error('WORKSPACE_KIND_INVALID');
    if (workspace.trustToken !== token) throw new Error('SETTINGS_CONFLICT');
    if (!workspace.trusted) {
      if (!acceptTrust) throw new Error('TRUST_REQUIRED');
      workspace = this.confirm(id, token, true);
    }
    this.records.get(id)!.name = name;
    const added = this.get(id, true);
    this.candidates.delete(id);
    this.onWorkspaceChanged?.(id);
    return added;
  }
  /** 仅已完成登记且仍可信的工作区可进入远程业务，失效路径统一视为不可用。 */
  isShareable(id: string): boolean {
    if (this.candidates.has(id)) return false;
    try {
      return this.get(id).trusted;
    } catch {
      return false;
    }
  }

  /** 按全局配置文件元数据缓存读取信任列表；文件变更、替换或删除时立即重新解析。 */
  private globalSettings(): ReturnType<typeof loadSettings>['settings'] {
    const file = path.join(this.home, '.kapibala', 'settings.json');
    let signature = 'missing';
    try {
      const stat = fs.statSync(file);
      signature = `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
    } catch {
      signature = 'missing';
    }
    if (this.trustCache?.signature === signature) return this.trustCache.settings;
    const settings = loadSettings({ homeDir: this.home, includeProject: false }).settings;
    this.trustCache = { signature, settings };
    return settings;
  }
  /** 列表与父子会话统一 exact 桶，不在恢复历史时提升工作区根。 */
  manager(id: string): SessionManager {
    const workspace = this.get(id, true);
    return new SessionManager({
      workspaceRoot: workspace.root,
      homeDirectory: this.home,
      projectRootMode: 'exact',
      maxReadBytes: LIMITS.history,
    });
  }
  /**
   * 已登记工作区的只读投影，按显示名与 ID 稳定排序。
   * 前置约束：只返回仍可通过物理根校验的条目；路径被替换或失效的工作区直接跳过，而不是让整表失败。
   * 设计取舍：不在这里做信任过滤——信任是准入条件而不是可见性条件，调用方按用途自行要求。
   */
  list(): Workspace[] {
    const items: Workspace[] = [];
    for (const id of this.records.keys()) {
      if (this.candidates.has(id)) continue;
      try {
        items.push(this.get(id));
      } catch {
        /* 单个工作区失效不影响其余条目。 */
      }
    }
    return items.sort(
      (a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN') || (a.id < b.id ? -1 : 1),
    );
  }

  /** 按物理根目录反查已登记的工作区 ID（供外部会话通知精准归属侧栏分组）。 */
  findIdByRoot(root: string): string | undefined {
    let actual = root;
    try {
      actual = fs.realpathSync.native(root);
    } catch {
      /* keep root */
    }
    for (const item of this.records.values()) {
      if (same(item.root, actual)) return item.id;
    }
    return undefined;
  }
  private register(root: string, kind: Workspace['kind'], candidate = false): Workspace {
    root = fs.realpathSync.native(root);
    if (!fs.statSync(root).isDirectory()) throw new Error('WORKSPACE_UNAVAILABLE');
    const known = [...this.records.values()].find((item) => same(item.root, root));
    if (known) {
      const current = this.get(known.id);
      if (!candidate && this.candidates.delete(known.id)) this.onWorkspaceChanged?.(known.id);
      return current;
    }
    const workspace: Workspace = {
      id: workspaceId(root),
      kind,
      root,
      name: kind === 'default' ? '默认空间' : path.basename(root),
      trusted: false,
      trustToken: randomUUID(),
    };
    this.records.set(workspace.id, workspace);
    if (candidate) this.candidates.add(workspace.id);
    const current = this.get(workspace.id);
    if (!candidate && current.trusted) this.onWorkspaceChanged?.(current.id);
    return current;
  }
}
function same(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** 仅对已解析的物理目录生成稳定标识；路径被替换或移动后要求重新授权，绝不传输原路径。 */
function workspaceId(root: string): string {
  const stat = fs.statSync(root, { bigint: true });
  const digest = createHash('sha256')
    .update(
      JSON.stringify([
        process.platform === 'win32' ? root.toLowerCase() : root,
        String(stat.dev),
        String(stat.ino),
        String(stat.birthtimeNs),
      ]),
    )
    .digest('hex');
  return [
    digest.slice(0, 8),
    digest.slice(8, 12),
    `8${digest.slice(13, 16)}`,
    `a${digest.slice(17, 20)}`,
    digest.slice(20, 32),
  ].join('-');
}
