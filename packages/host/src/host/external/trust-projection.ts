import fs from 'node:fs';
import path from 'node:path';
import type { SessionWorktreeBinding } from '@kiturone/kapibala';
import type {
  ViewContextInspection,
  ViewDiffSummary,
  ViewExternalSession,
  ViewExternalSnapshot,
  ViewTurnMeta,
} from '../../view-model/index.js';
import type { CheckpointRecord } from '../checkpoint/index.js';
import { inspectExternalSessionContext } from '../context/index.js';
import { loadCredentialSecrets } from '../managed-session.js';
import { redactText } from '../redaction.js';
import { normalizeProjectRoot } from '../resource/mcp-approval.js';
import { isProjectTrusted, loadSettings } from '../settings.js';
import { verifyManagedWorktreeLink } from '../worktree/index.js';
import { computeHarnessConfigDigest, listResolvedExternalHarnesses } from './config.js';
import { buildViewExternalSession } from './harness-cache.js';
import type { ExternalSessionRecord } from './registry.js';
import type { ExternalSessionService } from './service.js';
import type { LiveSessionSlot } from './slot-runtime.js';
import {
  type ExternalHarnessDefinition,
  type ExternalHarnessDriver,
  ExternalHarnessError,
  type ExternalTransportKind,
} from './types.js';

export function canContinueRecord(
  svc: ExternalSessionService,
  record: ExternalSessionRecord,
  harnessMap?: ReadonlyMap<string, ExternalHarnessDefinition>,
): boolean {
  if (record.archived) return false;
  const def = harnessMap
    ? harnessMap.get(record.harnessId)
    : svc.buildResolvedHarnessMap().get(record.harnessId);
  if (!def || !def.enabled) return false;
  if (!svc.drivers[def.transport]) return false;
  if (computeHarnessConfigDigest(def) !== record.configDigest) return false;

  const live = svc.liveSlots.get(record.id);
  if (live) return !live.closing;
  if (record.owner) return false;
  if (record.worktree) {
    const projectRoot = recordProjectRootOf(svc, record);
    if (
      !fs.existsSync(record.worktree.worktreePath) ||
      !verifyManagedWorktreeLink({
        worktreesRoot: svc.worktreesRoot,
        projectRoot,
        worktreePath: record.worktree.worktreePath,
      })
    ) {
      return false;
    }
  }
  return Boolean(record.resumable && record.nativeSessionId);
}

export function toViewSession(
  svc: ExternalSessionService,
  record: ExternalSessionRecord,
  harnessMap?: ReadonlyMap<string, ExternalHarnessDefinition>,
): ViewExternalSession {
  const live = svc.liveSlots.get(record.id);
  const effective = live ? live.record : record;
  return buildViewExternalSession({
    record: effective,
    canContinue: canContinueRecord(svc, effective, harnessMap),
    hasArchive: Boolean(
      (live && live.projector.getMessages().length > 0) || svc.registry.hasArchive(effective.id),
    ),
    pendingApprovalCount: live ? live.approvals.size : 0,
  });
}

export function recordProjectRootOf(
  svc: ExternalSessionService,
  record: Pick<ExternalSessionRecord, 'projectRoot' | 'workspaceRoot' | 'worktree'>,
): string {
  return record.projectRoot ?? record.worktree?.projectRoot ?? record.workspaceRoot;
}

export function recordExecutionRootOf(
  svc: ExternalSessionService,
  record: Pick<ExternalSessionRecord, 'workspaceRoot' | 'worktree'>,
): string {
  return record.worktree?.worktreePath ?? record.workspaceRoot;
}

export async function computeRecordDiffSummary(
  svc: ExternalSessionService,
  record: Pick<ExternalSessionRecord, 'id' | 'projectRoot' | 'workspaceRoot' | 'worktree'>,
): Promise<ViewDiffSummary | undefined> {
  if (!svc.checkpoints) return undefined;
  const projectRoot = recordProjectRootOf(svc, record);
  const executionRoot = recordExecutionRootOf(svc, record);
  const records: readonly CheckpointRecord[] = await svc.checkpoints.listCheckpoints({
    projectRoot,
    executionRoot,
    sessionId: record.id,
  });
  if (records.length === 0) return { additions: 0, deletions: 0 };
  if (records.length === 1) {
    return { additions: records[0]!.additions, deletions: records[0]!.deletions };
  }
  const totalChanged = records.reduce((sum, item) => sum + item.changedFiles.length, 0);
  if (totalChanged === 0) return { additions: 0, deletions: 0 };
  const diffRes = await svc.checkpoints.diff({
    projectRoot,
    executionRoot,
    sessionId: record.id,
  });
  if (!diffRes.available) return undefined;
  return { additions: diffRes.additions, deletions: diffRes.deletions };
}

export function resolveTrustedOpenTarget(
  svc: ExternalSessionService,
  projectRootInput: string | undefined,
  workspaceRootInput: string,
  worktreeInput: SessionWorktreeBinding | undefined,
): {
  readonly projectRoot: string;
  readonly executionRoot: string;
  readonly worktree?: SessionWorktreeBinding;
} {
  if (!worktreeInput) {
    const trustedExec = requireTrustedWorkspace(svc, workspaceRootInput);
    const trustedProject = projectRootInput
      ? requireTrustedWorkspace(svc, projectRootInput)
      : trustedExec;
    if (normalizeProjectRoot(trustedProject) !== normalizeProjectRoot(trustedExec)) {
      throw new ExternalHarnessError(
        'EXTERNAL_CONFIG_INVALID',
        '未提供受管工作树绑定时，projectRoot 与 workspaceRoot 必须指向同一物理目录',
      );
    }
    return { projectRoot: trustedProject, executionRoot: trustedExec };
  }

  const trustedProject = requireTrustedWorkspace(
    svc,
    projectRootInput ?? worktreeInput.projectRoot,
  );
  if (normalizeProjectRoot(worktreeInput.projectRoot) !== normalizeProjectRoot(trustedProject)) {
    throw new ExternalHarnessError(
      'EXTERNAL_UNTRUSTED_WORKSPACE',
      '受管工作树绑定的 projectRoot 与目标项目根不匹配',
    );
  }
  const linkOk = verifyManagedWorktreeLink({
    worktreesRoot: svc.worktreesRoot,
    projectRoot: trustedProject,
    worktreePath: worktreeInput.worktreePath,
  });
  if (!linkOk) {
    throw new ExternalHarnessError(
      'EXTERNAL_UNTRUSTED_WORKSPACE',
      `受管工作树 '${worktreeInput.worktreePath}' 未通过四步双向 Git 回链校验`,
    );
  }
  const canonicalWorktreePath = fs.realpathSync.native(worktreeInput.worktreePath);
  if (workspaceRootInput) {
    if (!path.isAbsolute(workspaceRootInput)) {
      throw new ExternalHarnessError(
        'EXTERNAL_UNTRUSTED_WORKSPACE',
        '必须提供绝对路径的工作区根目录',
      );
    }
    let canonicalWorkspaceInput: string;
    try {
      canonicalWorkspaceInput = fs.realpathSync.native(workspaceRootInput);
    } catch {
      throw new ExternalHarnessError(
        'EXTERNAL_UNTRUSTED_WORKSPACE',
        `工作区目录不存在或无法解析物理身份: '${workspaceRootInput}'`,
      );
    }
    const inputNorm = normalizeProjectRoot(canonicalWorkspaceInput);
    if (
      inputNorm !== normalizeProjectRoot(trustedProject) &&
      inputNorm !== normalizeProjectRoot(canonicalWorktreePath)
    ) {
      throw new ExternalHarnessError(
        'EXTERNAL_CONFIG_INVALID',
        'workspaceRoot 必须匹配所属主项目根或受管工作树路径',
      );
    }
  }
  return {
    projectRoot: trustedProject,
    executionRoot: canonicalWorktreePath,
    worktree: {
      ...worktreeInput,
      projectRoot: trustedProject,
      worktreePath: canonicalWorktreePath,
    },
  };
}

export function requireTrustedRecord(
  svc: ExternalSessionService,
  record: Pick<ExternalSessionRecord, 'projectRoot' | 'workspaceRoot' | 'worktree'>,
  options?: {
    readonly allowRemovedWorktreeForReadOnly?: boolean;
    readonly trustedProjectRoot?: string;
  },
): { readonly projectRoot: string; readonly executionRoot: string } {
  const trustedProject =
    options?.trustedProjectRoot ?? requireTrustedWorkspace(svc, recordProjectRootOf(svc, record));
  if (!record.worktree) {
    const trustedExec = requireTrustedWorkspace(svc, record.workspaceRoot);
    return { projectRoot: trustedProject, executionRoot: trustedExec };
  }
  if (normalizeProjectRoot(record.worktree.projectRoot) !== normalizeProjectRoot(trustedProject)) {
    throw new ExternalHarnessError(
      'EXTERNAL_UNTRUSTED_WORKSPACE',
      '外部会话绑定的工作树项目根与当前信任根不匹配',
    );
  }
  const rawExecPath = record.worktree.worktreePath;
  if (!fs.existsSync(rawExecPath)) {
    if (options?.allowRemovedWorktreeForReadOnly) {
      return { projectRoot: trustedProject, executionRoot: rawExecPath };
    }
    throw new ExternalHarnessError(
      'EXTERNAL_UNTRUSTED_WORKSPACE',
      `受管工作树目录已不存在: '${rawExecPath}'`,
    );
  }
  const linkOk = verifyManagedWorktreeLink({
    worktreesRoot: svc.worktreesRoot,
    projectRoot: trustedProject,
    worktreePath: rawExecPath,
  });
  if (!linkOk) {
    throw new ExternalHarnessError(
      'EXTERNAL_UNTRUSTED_WORKSPACE',
      `受管工作树 '${rawExecPath}' 双向 Git 回链校验失败，拒绝继承项目信任`,
    );
  }
  return {
    projectRoot: trustedProject,
    executionRoot: fs.realpathSync.native(rawExecPath),
  };
}

export function verifyExpectedWorkspace(
  svc: ExternalSessionService,
  recordWorkspaceRoot: string,
  expectedWorkspaceRoot?: string,
): void {
  if (!expectedWorkspaceRoot) return;
  const expectedNative = requireTrustedWorkspace(svc, expectedWorkspaceRoot);
  if (normalizeProjectRoot(recordWorkspaceRoot) !== normalizeProjectRoot(expectedNative)) {
    throw new ExternalHarnessError(
      'EXTERNAL_CONFIG_INVALID',
      `外部会话不属于当前工作区 '${expectedNative}'`,
    );
  }
}

export function requireTrustedWorkspace(
  svc: ExternalSessionService,
  workspaceRoot: string,
): string {
  if (!workspaceRoot || !path.isAbsolute(workspaceRoot)) {
    throw new ExternalHarnessError(
      'EXTERNAL_UNTRUSTED_WORKSPACE',
      '必须提供绝对路径的工作区根目录',
    );
  }
  let nativeRoot: string;
  try {
    nativeRoot = fs.realpathSync.native(workspaceRoot);
    if (!fs.statSync(nativeRoot).isDirectory()) {
      throw new Error('NOT_DIRECTORY');
    }
  } catch {
    throw new ExternalHarnessError(
      'EXTERNAL_UNTRUSTED_WORKSPACE',
      `工作区目录不存在或无法解析物理身份: '${workspaceRoot}'`,
    );
  }
  const trusted = svc.options.isWorkspaceTrusted
    ? svc.options.isWorkspaceTrusted(nativeRoot)
    : isProjectTrusted(
        loadSettings({ cwd: nativeRoot, homeDir: svc.homeDir, includeProject: false }).settings,
        nativeRoot,
      );
  if (!trusted) {
    throw new ExternalHarnessError(
      'EXTERNAL_UNTRUSTED_WORKSPACE',
      `工作区 '${nativeRoot}' 尚未被信任，拒绝执行外部代理`,
    );
  }
  return nativeRoot;
}

export function requireHarnessDefinition(
  svc: ExternalSessionService,
  id: string,
): ExternalHarnessDefinition {
  const hit = listResolvedExternalHarnesses({
    homeDir: svc.homeDir,
    hostEnv: svc.options.hostEnv,
  }).find((item) => item.definition.id === id);
  if (!hit) {
    throw new ExternalHarnessError('EXTERNAL_CONFIG_INVALID', `未找到外部代理 '${id}'`);
  }
  return hit.definition;
}

export function requireEnabledHarnessDefinition(
  svc: ExternalSessionService,
  id: string,
): ExternalHarnessDefinition {
  const def = requireHarnessDefinition(svc, id);
  if (!def.enabled) {
    throw new ExternalHarnessError(
      'EXTERNAL_HARNESS_DISABLED',
      `外部代理 '${def.name}' 当前已停用，请先在设置中启用`,
    );
  }
  return def;
}

export function requireDriver(
  svc: ExternalSessionService,
  transport: ExternalTransportKind,
): ExternalHarnessDriver {
  const driver = svc.drivers[transport];
  if (!driver) {
    throw new ExternalHarnessError(
      'EXTERNAL_PROTOCOL_ERROR',
      `外部代理传输驱动 '${transport}' 暂不可用`,
    );
  }
  return driver;
}

export function ensureProcessCapacity(svc: ExternalSessionService): void {
  if (svc.liveSlots.size + svc.openingSessions.size >= svc.maxActiveProcesses) {
    throw new ExternalHarnessError(
      'EXTERNAL_CAPACITY',
      `并发活跃外部代理进程数已达上限（${svc.maxActiveProcesses} 个），请先关闭空闲外部会话`,
    );
  }
}

export function ensureWorkspaceNotRunning(
  svc: ExternalSessionService,
  executionRoot: string,
  currentSessionId: string,
): void {
  const targetNorm = normalizeProjectRoot(executionRoot);
  for (const [id, opening] of svc.openingSessions) {
    if (id === currentSessionId) continue;
    if (normalizeProjectRoot(opening.executionRoot) !== targetNorm) continue;
    throw new ExternalHarnessError(
      'EXTERNAL_WORKSPACE_BUSY',
      `同一工作目录已有正在启动的外部代理会话（${opening.title}），请等待其完成或取消后再试`,
    );
  }
  for (const [id, slot] of svc.liveSlots) {
    if (id === currentSessionId) continue;
    if (normalizeProjectRoot(recordExecutionRootOf(svc, slot.record)) !== targetNorm) continue;
    if (
      slot.launching ||
      slot.record.status === 'starting' ||
      slot.record.status === 'running' ||
      slot.record.status === 'waiting_approval' ||
      slot.record.status === 'cancelling'
    ) {
      throw new ExternalHarnessError(
        'EXTERNAL_WORKSPACE_BUSY',
        `同一工作目录已有运行中的外部代理会话（${slot.record.title}），请等待其完成或取消后再试`,
      );
    }
  }
}

/**
 * 为外部代理会话生成优雅降级的只读上下文探针视图（不伪造外部未公开的系统提示词与工具 Schema）。
 */
export function inspectContext(
  svc: ExternalSessionService,
  sessionId: string,
): ViewContextInspection {
  const snap = svc.getSnapshot(sessionId);
  const record =
    svc.liveSlots.get(snap.session.id)?.record ?? svc.registry.getRecord(snap.session.id);
  const projectRoot = record
    ? recordProjectRootOf(svc, record)
    : (snap.session.worktree?.projectRoot ?? snap.session.workspaceRoot);
  const secrets = loadCredentialSecrets(projectRoot, svc.homeDir);
  return inspectExternalSessionContext({
    sessionId: snap.session.id,
    harnessName: snap.session.harnessName,
    modelLabel: snap.session.modelLabel,
    messages: snap.messages,
    redact: (text) => redactText(text, secrets),
  });
}

/** 构造外部代理单轮结束后的紧凑元信息标签（模型、推理档位与非默认模式）。 */
export function buildSlotTurnMeta(
  _svc: ExternalSessionService,
  slot: LiveSessionSlot,
): ViewTurnMeta {
  const rawModel = slot.record.modelLabel?.trim();
  let compactModel = rawModel;
  if (rawModel) {
    const candidates = [
      `${slot.record.harnessId.toLowerCase()}/`,
      `${slot.record.harnessName.toLowerCase().replace(/\s+/g, '')}/`,
    ];
    for (const prefix of candidates) {
      if (rawModel.toLowerCase().startsWith(prefix) && rawModel.length > prefix.length) {
        compactModel = rawModel.slice(prefix.length);
        break;
      }
    }
  }
  const modeOpt = slot.configOptions?.find((opt) => opt.category === 'mode');
  const matchedMode = modeOpt?.options.find(
    (c) => c.name === slot.record.modeLabel || c.value === slot.record.modeLabel,
  );
  const modeCheck = (matchedMode?.value ?? slot.record.modeLabel ?? '').trim();
  const nonDefaultMode =
    slot.record.modeLabel &&
    modeCheck &&
    !/^(build|code|ask|default|standard|auto|workspacewrite|workspace-write)$/i.test(modeCheck)
      ? slot.record.modeLabel
      : undefined;
  return {
    agentName: slot.record.harnessName,
    ...(compactModel ? { modelLabel: compactModel } : {}),
    ...(slot.record.thoughtLevelLabel ? { effortLabel: slot.record.thoughtLevelLabel } : {}),
    ...(nonDefaultMode ? { modeLabel: nonDefaultMode } : {}),
  };
}

/** 将活跃外部代理槽位投影为有界脱敏的实时快照。 */
export function buildLiveSnapshot(
  svc: ExternalSessionService,
  slot: LiveSessionSlot,
): ViewExternalSnapshot {
  const truncated = slot.truncatedArchive || slot.projector.wasTruncated();
  const viewSession = toViewSession(svc, slot.record, svc.buildResolvedHarnessMap());
  return {
    session: viewSession,
    sequence: slot.sequence,
    ...(truncated ? { truncatedArchive: true } : {}),
    messages: slot.projector.getMessages(),
    ...(slot.operation ? { operation: slot.operation } : {}),
    approvals: [...slot.approvals.values()].map((a) => a.view),
    ...(slot.projector.getPlan() ? { plan: slot.projector.getPlan() } : {}),
    notices: [...slot.notices],
    ...(slot.configOptions && slot.configOptions.length > 0
      ? { configOptions: slot.configOptions }
      : {}),
    ...(viewSession.worktree ? { worktree: viewSession.worktree } : {}),
    ...(viewSession.diffSummary ? { diffSummary: viewSession.diffSummary } : {}),
  };
}
