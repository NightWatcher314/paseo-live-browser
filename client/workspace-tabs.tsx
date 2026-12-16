import { useEffect, useRef, useState, type ComponentType } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useRpc, type PluginWorkspacePanelProps } from '@getpaseo/plugin/client';
import { actionRpc, startRpc, stateRpc, type BrowserOverviewItem, type BrowserSession } from '../shared/browser';
import type { createNavigationGuard } from './workspace-tabs-model';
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
  const queries = queryClient.getQueriesData<{ items: BrowserOverviewItem[]; checkedAt: number }>({
    queryKey: ['live-browser', hostId, 'overview'],
  });
  // Locale changes can leave a second, older list in the cache. A missing
  // entry in the newest list clears the page title after archive or stop.
  let latest: { items: BrowserOverviewItem[]; checkedAt: number } | undefined;
  for (const [, data] of queries) {
    if (data && (!latest || data.checkedAt > latest.checkedAt)) latest = data;
  }
  return latest?.items.find((item) => item.workspace.id === workspaceId && item.session.workspaceId === workspaceId)?.session ?? null;
}

/**
 * Thin wrapper around the lazy-loaded Workspace browser component:
 * 1. Syncs the live active page title to Paseo's workspace tab via `tab.setTitle` (reusing the overview cache).
 * 2. Navigates when opened with an explicit `params.url` (e.g. `/live-browser https://...`).
 */
export function WorkspaceBrowserTabHost({
  WorkspaceComponent,
  claimNavigation,
  chunkLifetime,
  ...panelProps
}: WorkspacePanelPropsV2 & { WorkspaceComponent: ComponentType<any>; claimNavigation: ReturnType<typeof createNavigationGuard>; chunkLifetime: unknown }) {
  const queryClient = useQueryClient();
  const readState = useRpc(stateRpc);
  const startBrowser = useRpc(startRpc);
  const runAction = useRpc(actionRpc);
  const { host, workspaceId, tab, params } = panelProps;
  const revision = panelProps.revision ?? 0;

  const [session, setSession] = useState<BrowserSession | null>(() => findCachedSession(queryClient, host.id, workspaceId));
  const lastTitleRef = useRef<string | null | undefined>(undefined);

  useEffect(() => {
    const syncFromCache = () => {
      setSession(findCachedSession(queryClient, host.id, workspaceId));
    };
    syncFromCache();
    return queryClient.getQueryCache().subscribe((event) => {
      const key = event?.query?.queryKey;
      if (Array.isArray(key) && key[0] === 'live-browser' && key[1] === host.id && key[2] === 'overview') {
        syncFromCache();
      }
    });
  }, [queryClient, host.id, workspaceId]);

  useEffect(() => {
    let active = true;
    void readState({ workspaceId }).then((next) => {
      if (active) setSession(next);
    }, () => {});
    return () => { active = false; };
  }, [readState, workspaceId]);

  useEffect(() => {
    if (typeof tab?.setTitle !== 'function') return;
    const nextTitle = formatWorkspaceTabTitle(session?.workspaceId === workspaceId ? session : null);
    if (lastTitleRef.current === nextTitle) return;
    lastTitleRef.current = nextTitle;
    tab.setTitle(nextTitle);
  }, [tab, session, workspaceId]);

  useEffect(() => {
    const targetUrl = params?.url?.trim();
    if (!targetUrl || !claimNavigation(workspaceId, tab?.id ?? '', revision)) return;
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
  }, [claimNavigation, tab?.id, params?.url, revision, readState, startBrowser, runAction, workspaceId]);

  return <WorkspaceComponent {...panelProps} chunkLifetime={chunkLifetime} />;
}
