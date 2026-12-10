import {
  HooksConfigService,
  type HostObservabilityHub,
  PermissionsConfigService,
} from '@kiturone/kapibala-host/internal';
import { PARAMS } from '../shared/contracts.js';

/** 桌面宿主权限与生命周期钩子 RPC 所需的最小会话槽视图。 */
export interface ConfigRpcSessionSlot {
  readonly scope: { readonly workspaceId: string };
  readonly handle: {
    readonly listPermissions?: () => unknown;
    readonly upsertPermission?: (scope: 'global' | 'project' | 'session', rule: never) => unknown;
    readonly removePermission?: (
      scope: 'global' | 'project' | 'session',
      ruleId: string,
    ) => unknown;
    readonly approveProjectPermissions?: (sha256: string) => unknown;
  };
}

/**
 * 处理桌面宿主 `permissions.*` 与 `hooks.*` 配置类 RPC。
 * 返回 `{ handled: false }` 表示非本模块负责的方法。
 */
export async function handleDesktopConfigRpc(
  method: string,
  params: unknown,
  context: {
    readonly homeDir: string;
    readonly observability: HostObservabilityHub;
    readonly getWorkspaceRoot: (workspaceId: string) => string;
    readonly getSession: (sessionId: string) => ConfigRpcSessionSlot | undefined;
  },
): Promise<{ readonly handled: true; readonly result: unknown } | { readonly handled: false }> {
  switch (method) {
    case 'permissions.list': {
      const p = PARAMS[method].parse(params);
      const activeSlot = p.workspaceId && p.sessionId ? context.getSession(p.sessionId) : undefined;
      if (
        activeSlot &&
        activeSlot.scope.workspaceId === p.workspaceId &&
        activeSlot.handle.listPermissions
      ) {
        return { handled: true, result: activeSlot.handle.listPermissions() };
      }
      const root = p.workspaceId ? context.getWorkspaceRoot(p.workspaceId) : undefined;
      const service = new PermissionsConfigService({
        homeDir: context.homeDir,
        ...(root ? { projectRoot: root } : {}),
        eventLogger: context.observability.forDomain('host.permission', 'desktop-host'),
        sessionId: 'desktop-host',
      });
      return { handled: true, result: service.getSnapshot() };
    }
    case 'permissions.upsert': {
      const p = PARAMS[method].parse(params);
      const activeSlot = p.workspaceId && p.sessionId ? context.getSession(p.sessionId) : undefined;
      if (
        activeSlot &&
        activeSlot.scope.workspaceId === p.workspaceId &&
        activeSlot.handle.upsertPermission
      ) {
        return {
          handled: true,
          result: activeSlot.handle.upsertPermission(p.scope, p.rule as never),
        };
      }
      if (p.scope === 'session') throw new Error('SESSION_NOT_FOUND');
      const root = p.workspaceId ? context.getWorkspaceRoot(p.workspaceId) : undefined;
      const service = new PermissionsConfigService({
        homeDir: context.homeDir,
        ...(root ? { projectRoot: root } : {}),
        eventLogger: context.observability.forDomain('host.permission', 'desktop-host'),
        sessionId: 'desktop-host',
      });
      await service.upsertRule(p.scope, p.rule);
      return { handled: true, result: service.getSnapshot() };
    }
    case 'permissions.remove': {
      const p = PARAMS[method].parse(params);
      const activeSlot = p.workspaceId && p.sessionId ? context.getSession(p.sessionId) : undefined;
      if (
        activeSlot &&
        activeSlot.scope.workspaceId === p.workspaceId &&
        activeSlot.handle.removePermission
      ) {
        return { handled: true, result: activeSlot.handle.removePermission(p.scope, p.ruleId) };
      }
      if (p.scope === 'session') throw new Error('SESSION_NOT_FOUND');
      const root = p.workspaceId ? context.getWorkspaceRoot(p.workspaceId) : undefined;
      const service = new PermissionsConfigService({
        homeDir: context.homeDir,
        ...(root ? { projectRoot: root } : {}),
        eventLogger: context.observability.forDomain('host.permission', 'desktop-host'),
        sessionId: 'desktop-host',
      });
      await service.removeRule(p.scope, p.ruleId);
      return { handled: true, result: service.getSnapshot() };
    }
    case 'permissions.approveProject': {
      const p = PARAMS[method].parse(params);
      const activeSlot = p.sessionId ? context.getSession(p.sessionId) : undefined;
      if (
        activeSlot &&
        activeSlot.scope.workspaceId === p.workspaceId &&
        activeSlot.handle.approveProjectPermissions
      ) {
        return { handled: true, result: activeSlot.handle.approveProjectPermissions(p.sha256) };
      }
      const root = context.getWorkspaceRoot(p.workspaceId);
      const service = new PermissionsConfigService({
        homeDir: context.homeDir,
        projectRoot: root,
        eventLogger: context.observability.forDomain('host.permission', 'desktop-host'),
        sessionId: 'desktop-host',
      });
      return { handled: true, result: service.approveProject(p.sha256) };
    }
    case 'hooks.list':
    case 'hooks.toggle':
    case 'hooks.approveProject': {
      const p = PARAMS[method].parse(params) as {
        workspaceId?: string;
        hookId?: string;
        enabled?: boolean;
        scope?: 'global' | 'project';
        sha256?: string;
      };
      const root = p.workspaceId ? context.getWorkspaceRoot(p.workspaceId) : undefined;
      const service = new HooksConfigService({
        homeDir: context.homeDir,
        ...(root ? { projectRoot: root } : {}),
        eventLogger: context.observability.forDomain('host.hook', 'desktop-host'),
        sessionId: 'desktop-host',
      });
      if (method === 'hooks.list') return { handled: true, result: service.getSnapshot() };
      return {
        handled: true,
        result:
          method === 'hooks.toggle'
            ? service.setHookEnabled(p.hookId!, p.enabled!, p.scope!)
            : service.approveProject(p.sha256!),
      };
    }
    default:
      return { handled: false };
  }
}
