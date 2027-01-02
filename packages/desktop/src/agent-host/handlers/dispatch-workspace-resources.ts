import {
  EXPLICIT_SKILL_KICKOFF,
  importSkills,
  scanImportableSkills,
  sessionSwarm,
} from '@kiturone/kapibala-host/internal';
import type { Method } from '../../shared/contracts.js';
import type { DesktopHost } from '../desktop-host.js';
import { swarmWorkbench } from '../swarm-workbench.js';
import { command, getCommands, skillCatalog } from './command-session-ops.js';
import { listFiles, readFile } from './history-files-ops.js';
import { DESKTOP_UNHANDLED_COMMANDS } from './host-utils.js';

export const UNHANDLED = Symbol('UNHANDLED');

/**
 * 分发工作区、全局设置、资源（MCP/Skills/Plugins/Agents）、记忆、洞察、Swarm 与斜杠命令类 RPC。
 */
export async function dispatchWorkspaceResourceRpc(
  host: DesktopHost,
  method: Method,
  params: unknown,
  selection?: string,
): Promise<unknown> {
  switch (method) {
    case 'workspace.openDefault': {
      const res = host.workspaces.openDefault();
      if (res.trusted) host.collaboration.reconcileStartupForWorkspace(res.root);
      return res;
    }
    case 'workspace.pick':
    case 'workspace.openRecent': {
      if (!selection) throw new Error('FORBIDDEN');
      const res = host.workspaces.registerProject(selection, method === 'workspace.pick');
      if (res.trusted) host.collaboration.reconcileStartupForWorkspace(res.root);
      return res;
    }
    case 'workspace.addProject': {
      const p = host.validatedParams(method, params);
      return host.workspaces.addProject(p.workspaceId, p.name, p.trustToken, p.acceptTrust);
    }
    case 'workspace.confirmTrust': {
      const p = host.validatedParams(method, params);
      const res = host.workspaces.confirm(p.workspaceId, p.trustToken, p.accept);
      if (res.trusted) host.collaboration.reconcileStartupForWorkspace(res.root);
      return res;
    }
    case 'workspace.listFiles': {
      const p = host.validatedParams(method, params);
      return listFiles(host, p.workspaceId, p.query, p.worktreeId);
    }
    case 'workspace.readFile': {
      const p = host.validatedParams(method, params);
      return readFile(host, p.workspaceId, p.path, p.worktreeId);
    }
    case 'settings.read':
      return host.settings.read(host.validatedParams(method, params).workspaceId);
    case 'settings.saveProfile': {
      const p = host.validatedParams(method, params);
      return host.settings.saveProfile(p.profile, p.apiKey, p.editId);
    }
    case 'settings.saveProfiles': {
      const p = host.validatedParams(method, params);
      return host.settings.saveProfiles(p.profiles, p.disableIds, p.apiKey);
    }
    case 'settings.listModels': {
      const p = host.validatedParams(method, params);
      return {
        models: await host.settings.listModels(p.baseURL, p.apiKey, p.profileId, p.provider),
      };
    }
    case 'settings.setDefault':
      host.settings.setDefault(host.validatedParams(method, params).profileId);
      return {};
    case 'settings.setPermissionMode':
      host.settings.setPermissionMode(host.validatedParams(method, params).mode);
      return {};
    case 'settings.setEnabled': {
      const p = host.validatedParams(method, params);
      host.settings.setEnabled(p.profileId, p.enabled);
      return {};
    }
    case 'settings.deleteProfile':
      host.settings.deleteProfile(host.validatedParams(method, params).profileId);
      return {};
    case 'settings.testProfile':
      return host.settings.testProfile(host.validatedParams(method, params).profileId);
    case 'settings.setRouting': {
      const p = host.validatedParams(method, params);
      host.settings.setRouting(p.role, p.profileId);
      return {};
    }
    case 'resources.readMcp':
      return host.resources.readMcp(host.validatedParams(method, params).workspaceId);
    case 'resources.saveMcpServer': {
      const p = host.validatedParams(method, params);
      return host.resources.saveMcpServer(p);
    }
    case 'resources.deleteMcpServer': {
      const p = host.validatedParams(method, params);
      return host.resources.deleteMcpServer(p);
    }
    case 'resources.toggleMcpServer': {
      const p = host.validatedParams(method, params);
      return host.resources.toggleMcpServer(p);
    }
    case 'resources.approveMcpServer': {
      const p = host.validatedParams(method, params);
      return await host.resources.approveMcpServer(p);
    }
    case 'resources.revokeMcpServer': {
      const p = host.validatedParams(method, params);
      return await host.resources.revokeMcpServer(p);
    }
    case 'resources.inspectMcpImport': {
      const p = host.validatedParams(method, params);
      return host.resources.inspectMcpImport(p);
    }
    case 'resources.importMcp': {
      const p = host.validatedParams(method, params);
      return host.resources.importMcp(p);
    }
    case 'resources.readSkills': {
      const p = host.validatedParams(method, params);
      return await host.resources.readSkills(p.workspaceId);
    }
    case 'resources.setSkillsEnabled': {
      const p = host.validatedParams(method, params);
      return await host.resources.setSkillsEnabled(p);
    }
    case 'resources.setSkillDisabled': {
      const p = host.validatedParams(method, params);
      return await host.resources.setSkillDisabled(p);
    }
    case 'resources.inspectSkills': {
      const p = host.validatedParams(method, params);
      return await host.resources.inspectSkills(p);
    }
    case 'resources.importSkills': {
      const p = host.validatedParams(method, params);
      return await host.resources.importSkills(p);
    }
    case 'resources.installRemoteSkill': {
      const p = host.validatedParams(method, params);
      return await host.resources.installRemoteSkill(p);
    }
    case 'resources.updateRemoteSkill': {
      const p = host.validatedParams(method, params);
      return await host.resources.updateRemoteSkill(p);
    }
    case 'resources.uninstallRemoteSkill': {
      const p = host.validatedParams(method, params);
      return await host.resources.uninstallRemoteSkill(p);
    }
    case 'resources.readPlugins': {
      const p = host.validatedParams(method, params);
      return host.resources.readPlugins(p.workspaceId);
    }
    case 'resources.togglePlugin': {
      const p = host.validatedParams(method, params);
      return host.resources.togglePlugin(p);
    }
    case 'resources.approveProjectPlugin': {
      const p = host.validatedParams(method, params);
      return host.resources.approveProjectPlugin(p);
    }
    case 'resources.readAgents': {
      const p = host.validatedParams(method, params);
      return host.resources.readAgents(p.workspaceId);
    }
    case 'resources.inspectAgent': {
      const p = host.validatedParams(method, params);
      return host.resources.inspectAgent(p);
    }
    case 'resources.scanAgentImports': {
      const p = host.validatedParams(method, params);
      return host.resources.scanAgentImports(p);
    }
    case 'resources.importAgents': {
      const p = host.validatedParams(method, params);
      return host.resources.importAgents(p);
    }
    case 'memory.state': {
      const p = host.validatedParams(method, params);
      return await host.resources.memoryState(p);
    }
    case 'memory.write': {
      const p = host.validatedParams(method, params);
      return await host.resources.memoryWrite(p);
    }
    case 'memory.read': {
      const p = host.validatedParams(method, params);
      return await host.resources.memoryRead(p);
    }
    case 'insights.snapshot': {
      const p = host.validatedParams(method, params);
      return host.resources.insightsSnapshot(p);
    }
    case 'insights.rebuild': {
      const p = host.validatedParams(method, params);
      return host.resources.rebuildInsights(p);
    }
    case 'run.swarm': {
      const p = host.validatedParams(method, params);
      host.workspaces.get(p.workspaceId, true);
      const slot = host.kernel.slot(p);
      if (slot.handle.snapshot().identity.branchId !== p.branchId) throw new Error('STALE_BRANCH');
      const session = slot.handle.session;
      if (p.action.kind !== 'get' && p.action.kind !== 'history') {
        host.kernel.claimLocal(slot);
        if (slot.handle.isBusy() && p.action.kind !== 'stop' && p.action.kind !== 'pause')
          throw new Error('SESSION_BUSY');
        if (
          [
            'start',
            'auto',
            'startWritable',
            'apply',
            'undo',
            'restore',
            'verify',
            'retry',
            'resume',
          ].includes(p.action.kind) &&
          (session.getMode() === 'Plan' || session.getPermissionMode() === 'plan')
        )
          throw new Error('PLAN_MODE');
      }
      return await swarmWorkbench(
        sessionSwarm({ session, worktrees: host.worktrees, homeDir: host.workspaces.home }),
        p.action,
      );
    }
    case 'run.command':
      return await command(host, host.validatedParams(method, params));
    case 'run.commandList':
      return {
        commands: getCommands(host)
          .getDefinitions()
          // 门禁外的命令不进补全目录：展示一个点了会假成功的条目比不展示更糟。
          .filter((definition) => !DESKTOP_UNHANDLED_COMMANDS.has(definition.name))
          .map((definition) => ({
            name: definition.name,
            usage: definition.usage,
            description: definition.description,
            interactionLevel: definition.interactionLevel ?? 'select',
          })),
      };
    case 'run.skillCatalog':
      return skillCatalog(host, host.validatedParams(method, params));
    case 'interaction.reply': {
      const p = host.validatedParams(method, params);
      host.kernel.interactions.replyInteraction(p);
      return {};
    }
    default:
      return UNHANDLED;
  }
}
