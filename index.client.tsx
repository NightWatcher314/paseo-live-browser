import type { PluginClientContext, PluginCommandCapabilities, PluginSidebarItemProps } from '@getpaseo/plugin/client';
import { SidebarRow } from '@getpaseo/plugin/client/ui';
import { lazySurfaces } from './client/lazy-chunk';
import { createChunkLifetime } from './client/chunk-lifetime';
import { getClientChunk } from './shared/ui-chunk';
import { UI_CHUNK } from './shared/generated/ui-chunk-manifest';
import { createClientI18n, useI18n } from './client/i18n-client';
import { RuntimeSettingsScreen } from './client/fork-settings';
import {
  contributeWorkspaceBrowserAutomation,
  createNavigationGuard,
  openWorkspaceBrowserPanel,
  type ClientWithWorkspaceTabs,
} from './client/workspace-tabs-model';
import { WorkspaceBrowserTabHost, type WorkspacePanelPropsV2 } from './client/workspace-tabs';
import { normalizeSlashBrowserUrl, workspacePanelParamsSchema } from './shared/workspace-tabs';
import { boot as bootEn } from './shared/locales/en.json';
import { boot as bootZh } from './shared/locales/zh-CN.json';
import { t } from './shared/text';

/** Keep older hosts usable while 0.11 owns the screen's Chinese title and URL. */
function openBrowser(host: Pick<PluginCommandCapabilities, 'openScreen' | 'openSurface'>) {
  if (typeof host.openScreen === 'function') host.openScreen({ screenId: 'live-browser' });
  else host.openSurface('live-browser');
}
function BrowserSidebar({ currentScreen, openScreen }: PluginSidebarItemProps) {
  useI18n();
  return <SidebarRow icon="MonitorSmartphone" label={t('boot.name')} active={currentScreen?.screenId === 'live-browser'} onPress={() => openScreen({ screenId: 'live-browser' })} />;
}
export default function contribute(client: PluginClientContext) {
  const cleanups: Array<() => void> = [];
  // Only views opened later need the full catalog; the resident stub draws boot text.
  const i18n = createClientI18n(client, { pluginId: 'live-browser', boot: { 'zh-CN': { boot: bootZh }, en: { boot: bootEn } }, load: 'lazy' });
  const lifetime = createChunkLifetime();
  const lazy = lazySurfaces(client, { rpc: getClientChunk, manifest: UI_CHUNK, label: () => t('boot.name'), text: i18n });
  const Browser = lazy('live-browser'), Workspace = lazy('workspace-browser');
  const LiveBrowserSurface = (props: any) => <Browser {...props} chunkLifetime={lifetime} />;
  const claimNavigation = createNavigationGuard();
  const WorkspacePanel = (props: WorkspacePanelPropsV2) => (
    <WorkspaceBrowserTabHost key={JSON.stringify([props.host.id, props.workspaceId, props.tab?.id])} {...props} claimNavigation={claimNavigation} WorkspaceComponent={Workspace} chunkLifetime={lifetime} />
  );
  const extendedClient = client as ClientWithWorkspaceTabs;
  cleanups.push(typeof client.addScreen === 'function'
    ? client.addScreen({ id: 'live-browser', title: () => t('boot.name'), Component: LiveBrowserSurface })
    : client.addSurface('live-browser', LiveBrowserSurface));
  cleanups.push(typeof client.addSidebarHeaderItem === 'function'
    ? client.addSidebarHeaderItem({ id: 'live-browser', title: t('boot.name'), Component: BrowserSidebar })
    : client.addSidebarItem({ id: 'live-browser', title: t('boot.name'), icon: 'MonitorSmartphone', surface: 'live-browser' }));
  const registerWorkspacePanel = client.addWorkspacePanel as unknown as (config: Record<string, unknown>) => () => void;
  cleanups.push(registerWorkspacePanel({
    id: 'live-browser',
    title: t('boot.name'),
    icon: 'MonitorSmartphone',
    locations: ['workspace', 'explorer'],
    minWidth: 420,
    params: workspacePanelParamsSchema,
    Component: WorkspacePanel,
  }));
  const automation = contributeWorkspaceBrowserAutomation(extendedClient);
  cleanups.push(() => automation.dispose());
  cleanups.push(client.addSettingsScreen({ id: 'runtime', title: t('boot.runtimeSettingsTitle'), icon: 'SlidersHorizontal', Component: (props) => <RuntimeSettingsScreen {...props} i18n={i18n} /> }));
  cleanups.push(client.addSettingsScreen({ id: 'language', title: t('boot.settingsTitle'), icon: 'Languages', Component: lazy('language') }));
  cleanups.push(i18n.localized(() => [client.addCommandCenterItem({
    id: 'open-live-browser', title: t('boot.openBrowser'), icon: 'MonitorSmartphone', context: 'global',
    keywords: t('boot.browserKeywords').split('|'),
    onSelect(context) { openBrowser(context); },
  }), client.addCommandCenterItem({
    id: 'open-workspace-browser', title: t('boot.openWorkspaceBrowser'), icon: 'MonitorSmartphone', context: 'workspace',
    keywords: t('boot.workspaceKeywords').split('|'),
    onSelect(context) {
      const workspaceId = (context as { workspaceId?: string }).workspaceId;
      if (workspaceId) {
        automation.clearDismissal(workspaceId);
        openWorkspaceBrowserPanel(extendedClient, workspaceId, { location: 'workspace', fallbackOpenPanel: context.openPanel });
      } else {
        context.openPanel('live-browser');
      }
    },
  }), client.addSlashCommand({
    name: 'live-browser', description: t('boot.slashDescription'), argumentHint: t('boot.slashHint'), context: 'workspace',
    onSubmit(context) {
      const { workspaceId, args, openPanel } = context as { workspaceId?: string; args?: string; openPanel: (id: string) => void };
      const targetUrl = normalizeSlashBrowserUrl(args);
      if (workspaceId) {
        automation.clearDismissal(workspaceId);
        openWorkspaceBrowserPanel(extendedClient, workspaceId, {
          location: 'workspace',
          ...(targetUrl ? { params: { url: targetUrl } } : {}),
          fallbackOpenPanel: openPanel,
        });
      } else {
        openPanel('live-browser');
      }
    },
  })]));
  return () => { lifetime.dispose(); for (const cleanup of cleanups.splice(0).reverse()) cleanup(); i18n.dispose(); };
}
