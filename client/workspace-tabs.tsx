import { useEffect, useRef, useState, type ComponentType } from 'react';
import { View } from 'react-native';
import { useQueryClient } from '@tanstack/react-query';
import { useRpc, type PluginWorkspacePanelProps } from '@getpaseo/plugin/client';
import { actionRpc, startRpc, stateRpc, type BrowserOverviewItem, type BrowserSession } from '../shared/browser';
import { formatWorkspaceTabTitle, type WorkspacePanelParams } from '../shared/workspace-tabs';

export type WorkspacePanelTabHandle = {
  id?: string;
  setTitle?: (title: string | null) => void;
};

export type WorkspacePanelPropsV2 = PluginWorkspacePanelProps & {
  tab?: WorkspacePanelTabHandle;
  params?: WorkspacePanelParams;
  revision?: number;
};

function findCachedSession(
  queryClient: ReturnType<typeof useQueryClient>,
  hostId: string,
  workspaceId: string,
): BrowserSession | null {
  const queries = queryClient.getQueriesData<{ items?: BrowserOverviewItem[] }>({
    queryKey: ['server-browser', hostId, 'overview'],
  });
  for (const [, data] of queries) {
    const matched = data?.items?.find((item) => item.workspace.id === workspaceId);
    if (matched?.session) return matched.session;
  }
  return null;
}

/**
 * Thin wrapper around the lazy-loaded Workspace browser component:
 * 1. Syncs the live page title to the Paseo workspace tab via `tab.setTitle` (reusing the overview query cache).
 * 2. When a tab is bound to a specific Chrome `params.tabId`, switches Chrome to that tab whenever this Paseo tab is shown.
 * 3. When opened with `params.url` (without a pre-created `tabId`), navigates the shared browser to that URL.
 */
export function WorkspaceBrowserTabHost({
  WorkspaceComponent,
  chunkLifetime,
  ...panelProps
}: WorkspacePanelPropsV2 & { WorkspaceComponent: ComponentType<any>; chunkLifetime: unknown }) {
  const queryClient = useQueryClient();
  const readState = useRpc(stateRpc);
  const startBrowser = useRpc(startRpc);
  const runAction = useRpc(actionRpc);
  const { host, workspaceId, tab, params } = panelProps;
  const revision = panelProps.revision ?? 0;

  const [session, setSession] = useState<BrowserSession | null>(() => findCachedSession(queryClient, host.id, workspaceId));
  const [visible, setVisible] = useState(true);
  const lastTitleRef = useRef<string | null | undefined>(undefined);
  const lastSyncedTabRef = useRef<string | null>(null);
  const lastHandledUrlRef = useRef<string | null>(null);

  // Piggyback on the overview query cache that BrowserShell already maintains — zero extra polling RPCs.
  useEffect(() => {
    const syncFromCache = () => {
      const cached = findCachedSession(queryClient, host.id, workspaceId);
      if (cached) setSession(cached);
    };
    syncFromCache();
    const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
      const key = event?.query?.queryKey;
      if (Array.isArray(key) && key[0] === 'server-browser' && key[1] === host.id && key[2] === 'overview') {
        syncFromCache();
      }
    });
    return unsubscribe;
  }, [queryClient, host.id, workspaceId]);

  // One-shot initial state fetch on mount so the tab label updates immediately before the first overview tick.
  useEffect(() => {
    let active = true;
    void readState({ workspaceId }).then((next) => {
      if (active) setSession(next);
    }, () => {});
    return () => { active = false; };
  }, [readState, workspaceId]);

  // Keep Paseo's workspace tab title in sync with the live page title.
  useEffect(() => {
    if (typeof tab?.setTitle !== 'function') return;
    const nextTitle = formatWorkspaceTabTitle(session, params);
    if (lastTitleRef.current === nextTitle) return;
    lastTitleRef.current = nextTitle;
    tab.setTitle(nextTitle);
  }, [tab, session, params?.tabId, params?.title]);

  // When this independent Paseo tab becomes visible (or receives a new revision), focus its bound Chrome tab.
  useEffect(() => {
    if (!visible) {
      lastSyncedTabRef.current = null;
      return;
    }
    const targetTabId = params?.tabId?.trim();
    if (!targetTabId) return;
    const syncKey = `${targetTabId}:${revision}`;
    if (lastSyncedTabRef.current === syncKey) return;
    if (session?.status === 'running' && session.activeTabId === targetTabId) {
      lastSyncedTabRef.current = syncKey;
      return;
    }
    if (session && session.status === 'running' && !session.tabs.some((item) => item.id === targetTabId)) {
      return;
    }
    lastSyncedTabRef.current = syncKey;
    void runAction({ workspaceId, action: { kind: 'tab', tabId: targetTabId } }).then((next) => {
      setSession(next);
    }, () => {
      lastSyncedTabRef.current = null;
    });
  }, [visible, params?.tabId, revision, session, runAction, workspaceId]);

  // If opened directly with a `url` parameter (and no pre-created `tabId`), start & navigate once per revision.
  useEffect(() => {
    const targetUrl = params?.url?.trim();
    if (!targetUrl || params?.tabId?.trim()) return;
    const urlKey = `${revision}:${targetUrl}`;
    if (lastHandledUrlRef.current === urlKey) return;
    lastHandledUrlRef.current = urlKey;
    void (async () => {
      try {
        const current = await readState({ workspaceId });
        if (current.status !== 'running') await startBrowser({ workspaceId });
        const next = await runAction({ workspaceId, action: { kind: 'navigate', url: targetUrl } });
        setSession(next);
      } catch {
        // Leave error display to BrowserShell.
      }
    })();
  }, [params?.url, params?.tabId, revision, readState, startBrowser, runAction, workspaceId]);

  return (
    <View
      style={{ flex: 1, minHeight: 0 }}
      onLayout={(event) => {
        const { width, height } = event.nativeEvent.layout;
        const nextVisible = width > 0 && height > 0;
        setVisible((current) => (current === nextVisible ? current : nextVisible));
      }}
    >
      <WorkspaceComponent {...panelProps} chunkLifetime={chunkLifetime} />
    </View>
  );
}
