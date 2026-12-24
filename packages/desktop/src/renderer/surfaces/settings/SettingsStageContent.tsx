import type { Output, Workspace } from '../../../shared/contracts.js';
import type { Inspection, RuntimeSnapshot } from '../../../shared/observations.js';
import type { SettingsTabId, ThemeMode } from '../../stores/index.js';
import type { SessionTarget } from '../dialogs/index.js';
import { AgentsPage } from './AgentsPage.js';
import {
  type ArchivedWorkspaceGroup,
  ArchivesPage,
  type ManagedWorktreeSummary,
} from './ArchivesPage.js';
import { ChannelsPage } from './ChannelsPage.js';
import { DiagnosticsPage } from './DiagnosticsPage.js';
import { ExternalHarnessesPage } from './ExternalHarnessesPage.js';
import { ExternalHistoryImportSection } from './ExternalHistoryImportSection.js';
import { GeneralPage, type PreferredShellId } from './GeneralPage.js';
import { HooksPage } from './HooksPage.js';
import { LspPage } from './LspPage.js';
import { McpPage } from './McpPage.js';
import { MemoryPage } from './MemoryPage.js';
import { PermissionsPage } from './PermissionsPage.js';
import { PluginsPage } from './PluginsPage.js';
import { PoolVisionPage } from './PoolVisionPage.js';
import { PrivacyPage } from './PrivacyPage.js';
import { ProvidersPage } from './ProvidersPage.js';
import { RemoteAccessPage } from './RemoteAccessPage.js';
import { RoutingPage } from './RoutingPage.js';
import { SkillsPage } from './SkillsPage.js';
import type { ExternalHarnessItem, ExternalTemplateItem } from './external-helpers.js';
import type {
  McpCatalog,
  PluginsCatalog,
  SettingsCatalog,
  SkillsCatalog,
} from './settings-helpers.js';

/** `SettingsStageContent` 入参契约：按 `tab` 路由到对应设置子页面。 */
export interface SettingsStageContentProps {
  readonly tab: SettingsTabId;
  readonly appInfo?: Output<'app.getInfo'>;
  readonly initialTheme?: ThemeMode;
  readonly preferredShell?: PreferredShellId;
  readonly onPreferredShellChange?: (shell: PreferredShellId) => void;
  readonly report?: (message: string) => void;
  readonly catalog?: SettingsCatalog;
  readonly reloadCatalog?: () => Promise<void>;
  readonly hostDown: boolean;
  readonly workspaceId?: string;
  readonly policyWorkspaceId?: string;
  readonly spaces?: readonly Workspace[];
  readonly activeSessionScope?: { readonly workspaceId: string; readonly sessionId: string };
  readonly currentSessionMode?: 'Approval' | 'Plan' | 'Auto' | 'FullAccess';
  readonly onSpacesChanged?: (updated?: Workspace) => Promise<void> | void;
  readonly onEnableFullAccess?: () => Promise<void>;
  readonly archiveRevision?: number;
  readonly initialArchivedGroups?: readonly ArchivedWorkspaceGroup[];
  readonly managedWorktrees?: readonly ManagedWorktreeSummary[];
  readonly onArchivedChanged?: () => void;
  readonly onOpenRestoredConversation?: (space: Workspace, conversationId: string) => void;
  readonly onRequestDelete?: (target: SessionTarget) => void;
  readonly onPruneWorktrees?: () => Promise<number>;
  readonly runtime?: RuntimeSnapshot;
  readonly inspection?: Inspection;
  readonly activeTerminalsCount?: number;
  readonly initialHarnesses?: readonly ExternalHarnessItem[];
  readonly initialTemplates?: readonly ExternalTemplateItem[];
  readonly initialMcp?: McpCatalog;
  readonly initialSkills?: SkillsCatalog;
  readonly initialPlugins?: PluginsCatalog;
}

/** 根据激活的 `SettingsTabId` 渲染对应设置分页面。 */
export function SettingsStageContent(props: SettingsStageContentProps) {
  switch (props.tab) {
    case 'general':
      return (
        <GeneralPage
          active
          catalog={props.catalog}
          workspaceId={props.workspaceId}
          hostDown={props.hostDown}
          initialHarnesses={props.initialHarnesses}
          appInfo={props.appInfo}
          initialTheme={props.initialTheme}
          preferredShell={props.preferredShell}
          onPreferredShellChange={props.onPreferredShellChange}
          report={props.report}
        />
      );
    case 'providers':
      return (
        <ProvidersPage
          catalog={props.catalog}
          reload={props.reloadCatalog}
          report={props.report}
          hostDown={props.hostDown}
        />
      );
    case 'routing':
      return (
        <RoutingPage
          catalog={props.catalog}
          reload={props.reloadCatalog}
          report={props.report}
          hostDown={props.hostDown}
        />
      );
    case 'pool':
      return (
        <PoolVisionPage
          catalog={props.catalog}
          reloadCatalog={props.reloadCatalog}
          hostDown={props.hostDown}
          report={props.report}
        />
      );
    case 'channels':
      return <ChannelsPage hostDown={props.hostDown} report={props.report} />;
    case 'privacy':
      return <PrivacyPage hostDown={props.hostDown} report={props.report} />;
    case 'agents':
      return (
        <AgentsPage
          key={props.workspaceId ?? ''}
          active
          workspaceId={props.workspaceId}
          hostDown={props.hostDown}
          report={props.report}
        />
      );
    case 'skills':
      return (
        <SkillsPage
          key={props.workspaceId ?? ''}
          active
          workspaceId={props.workspaceId}
          hostDown={props.hostDown}
          report={props.report}
          initialMcp={props.initialMcp}
          initialSkills={props.initialSkills}
        />
      );
    case 'mcp':
      return (
        <McpPage
          key={props.workspaceId ?? ''}
          active
          workspaceId={props.workspaceId}
          inspection={props.inspection}
          hostDown={props.hostDown}
          report={props.report}
          initialMcp={props.initialMcp}
        />
      );
    case 'plugins':
      return (
        <PluginsPage
          key={props.workspaceId ?? ''}
          active
          workspaceId={props.workspaceId}
          hostDown={props.hostDown}
          report={props.report}
          initialPlugins={props.initialPlugins}
        />
      );
    case 'external':
      return (
        <ExternalHarnessesPage
          key={props.workspaceId ?? ''}
          active
          workspaceId={props.workspaceId}
          hostDown={props.hostDown}
          report={props.report}
          initialHarnesses={props.initialHarnesses}
          initialTemplates={props.initialTemplates}
        />
      );
    case 'memory': {
      const workspaceId = props.policyWorkspaceId ?? props.workspaceId;
      const workspace = props.spaces?.find((item) => item.id === workspaceId);
      return (
        <MemoryPage
          key={`${workspaceId ?? ''}:${workspace?.trusted !== false}`}
          workspaceId={workspaceId}
          workspaceName={workspace?.name}
          workspaceTrusted={workspace?.trusted}
          sessionId={
            props.activeSessionScope?.workspaceId === workspaceId
              ? props.activeSessionScope?.sessionId
              : undefined
          }
          hostDown={props.hostDown}
        />
      );
    }
    case 'hooks':
      return (
        <HooksPage
          key={props.policyWorkspaceId ?? props.workspaceId ?? ''}
          workspaceId={props.policyWorkspaceId ?? props.workspaceId}
          hostDown={props.hostDown}
          report={props.report}
        />
      );
    case 'lsp':
      return <LspPage workspaceId={props.workspaceId} />;
    case 'permissions':
      return (
        <PermissionsPage
          catalog={props.catalog}
          spaces={props.spaces}
          workspaceId={props.policyWorkspaceId ?? props.workspaceId}
          activeSessionScope={props.activeSessionScope}
          currentSessionMode={props.currentSessionMode}
          hostDown={props.hostDown}
          reload={props.reloadCatalog}
          onSpacesChanged={props.onSpacesChanged}
          onEnableFullAccess={props.onEnableFullAccess}
          report={props.report}
        />
      );
    case 'archives':
      return (
        <>
          <ArchivesPage
            active
            spaces={props.spaces}
            archiveRevision={props.archiveRevision}
            initialArchivedGroups={props.initialArchivedGroups}
            managedWorktrees={props.managedWorktrees}
            onArchivedChanged={props.onArchivedChanged}
            onOpenRestoredConversation={props.onOpenRestoredConversation}
            onRequestDelete={props.onRequestDelete}
            onPruneWorktrees={props.onPruneWorktrees}
            report={props.report}
          />
          <ExternalHistoryImportSection
            workspaceId={props.workspaceId}
            hostDown={props.hostDown}
            onImported={props.onArchivedChanged}
            report={props.report}
          />
        </>
      );
    case 'diagnostics':
      return (
        <DiagnosticsPage
          active
          appInfo={props.appInfo}
          runtime={props.runtime}
          inspection={props.inspection}
          activeTerminalsCount={props.activeTerminalsCount}
          hostDown={props.hostDown}
          report={props.report}
        />
      );
    case 'remote':
      return <RemoteAccessPage active spaces={props.spaces} />;
  }
}
