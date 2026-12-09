import { useEffect, useRef, useState, type ComponentType } from 'react';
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
 * 1. Syncs the live active page title to Paseo's workspace tab via `tab.setTitle` (reusing the overview cache).
 * 2. Navigates when opened with an explicit `params.url` (e.g. `/server-browser https://...`).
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
  const lastTitleRef = useRef<string | null | undefined>(undefined);
  const lastHandledUrlRef = useRef<string | null>(null);

  useEffect(() => {
    const syncFromCache = () => {
      const cached = findCachedSession(queryClient, host.id, workspaceId);
      if (cached) setSession(cached);
    };
    syncFromCache();
    return queryClient.getQueryCache().subscribe((event) => {
      const key = event?.query?.queryKey;
      if (Array.isArray(key) && key[0] === 'server-browser' && key[1] === host.id && key[2] === 'overview') {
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
    const nextTitle = formatWorkspaceTabTitle(session);
    if (lastTitleRef.current === nextTitle) return;
    lastTitleRef.current = nextTitle;
    tab.setTitle(nextTitle);
  }, [tab, session]);

  useEffect(() => {
    const targetUrl = params?.url?.trim();
    if (!targetUrl) return;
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
  }, [params?.url, revision, readState, startBrowser, runAction, workspaceId]);

  return <WorkspaceComponent {...panelProps} chunkLifetime={chunkLifetime} />;
}
