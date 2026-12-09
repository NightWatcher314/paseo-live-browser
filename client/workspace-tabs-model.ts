import type { PluginClientContext } from '@getpaseo/plugin/client';
import { onTextChange } from '../shared/i18n';
import { t } from '../shared/text';
import {
  browserActivitySubscription,
  type BrowserActivityEvent,
  type WorkspacePanelParams,
} from '../shared/workspace-tabs';

export type WorkspaceLayoutPlacement =
  | { type: 'focused' }
  | { type: 'explorer' };

export type WorkspaceLayoutOpenOptions = {
  placement?: WorkspaceLayoutPlacement;
  intent?: 'reveal' | 'background' | 'new';
};

export type WorkspaceLayoutTab = {
  id: string;
  panelId: string;
};

export type WorkspaceLayoutSnapshot = {
  tabs: readonly WorkspaceLayoutTab[];
};

export type WorkspaceLayoutHandle = {
  get(): WorkspaceLayoutSnapshot;
  subscribe(listener: () => void): () => void;
  open(
    target: { panelId: string; params?: Record<string, string | number | undefined> },
    options?: WorkspaceLayoutOpenOptions,
  ): { tabId: string; paneId: string | null };
};

export type HeaderButtonConfig = {
  title: string;
  icon: string;
  label?: string;
  visible?: boolean;
  behavior: { kind: 'action'; onPress(): void };
};

export type HeaderButtonRegistration = {
  update(patch: Partial<HeaderButtonConfig>): void;
  remove(): void;
};

type WorkspaceListSubscription = {
  subscribe(handlers: {
    snapshot?: (payload: { entries: Array<{ id: string }> }) => void;
    update?: (message: { type: string; payload: unknown }) => void;
  }): () => void;
  release(): Promise<void> | void;
};

type SubscriptionHandle = (() => void) & {
  ready?: Promise<void>;
  release?: () => Promise<void> | void;
};

export type ClientWithWorkspaceTabs = PluginClientContext & {
  workspaceLayout?: (workspaceId: string) => WorkspaceLayoutHandle;
  openPanel?: (
    panelId: string,
    options?: { workspaceId?: string; location?: 'workspace' | 'explorer'; params?: Record<string, string | number | undefined> },
  ) => void;
  addHeaderButton?: (contribution: { id: string; workspaceId: string; button: HeaderButtonConfig }) => HeaderButtonRegistration;
  subscribe?: (
    contract: typeof browserActivitySubscription,
    input: Record<string, never>,
    onEvent: (event: BrowserActivityEvent) => void,
  ) => SubscriptionHandle;
  paseo?: {
    workspaces?: {
      list?: (options: { subscribe: Record<string, never> }) => Promise<{ entries?: Array<{ id: string }>; subscription: WorkspaceListSubscription }>;
    };
  };
};

export function isBrowserPanelId(panelId: string | null | undefined): boolean {
  return panelId === 'server-browser' || Boolean(panelId && panelId.endsWith('/server-browser'));
}

export function hasOpenBrowserTab(layout: WorkspaceLayoutHandle): boolean {
  try {
    return layout.get().tabs.some((tab) => isBrowserPanelId(tab.panelId));
  } catch {
    return false;
  }
}

/** Open the workspace browser panel via Paseo 0.19+ workspaceLayout, falling back to openPanel on older hosts. */
export function openWorkspaceBrowserPanel(
  client: ClientWithWorkspaceTabs,
  workspaceId: string,
  options: {
    location?: 'workspace' | 'explorer';
    intent?: 'reveal' | 'background';
    params?: WorkspacePanelParams;
    fallbackOpenPanel?: (panelId: string) => void;
  } = {},
): void {
  const location = options.location ?? 'workspace';
  const params = options.params as Record<string, string | number | undefined> | undefined;
  if (typeof client.workspaceLayout === 'function') {
    try {
      client.workspaceLayout(workspaceId).open(
        { panelId: 'server-browser', ...(params ? { params } : {}) },
        {
          placement: location === 'explorer' ? { type: 'explorer' } : { type: 'focused' },
          intent: options.intent ?? 'reveal',
        },
      );
      return;
    } catch {
      // Fall through to legacy panel launcher if placement/API differs on host version.
    }
  }
  if (typeof client.openPanel === 'function') {
    client.openPanel('server-browser', {
      workspaceId,
      ...(location === 'explorer' ? { location: 'explorer' } : {}),
      ...(params ? { params } : {}),
    });
    return;
  }
  options.fallbackOpenPanel?.('server-browser');
}

/**
 * Unified workspace browser UX controller:
 * 1. One-click workspace header button that directly reveals/focuses the workspace browser (reusing its pane).
 * 2. Live daemon subscription (`browser.agent_activity`) that automatically opens the workspace browser tab
 *    in the background when an Agent starts or uses the browser, while respecting manual tab dismissal
 *    for the remainder of that browser generation.
 */
export function contributeWorkspaceBrowserAutomation(client: ClientWithWorkspaceTabs): {
  clearDismissal(workspaceId: string): void;
  dispose(): void;
} {
  const buttons = new Map<string, HeaderButtonRegistration>();
  const dismissedGeneration = new Map<string, number>();
  const closeWatchers = new Map<string, () => void>();
  let stopped = false;
  let stopWorkspaces = () => {};
  let stopActivity: SubscriptionHandle | undefined;

  const clearCloseWatcher = (workspaceId: string) => {
    closeWatchers.get(workspaceId)?.();
    closeWatchers.delete(workspaceId);
  };

  const watchForManualClose = (workspaceId: string, generation: number, layout: WorkspaceLayoutHandle) => {
    clearCloseWatcher(workspaceId);
    let sawOpen = hasOpenBrowserTab(layout);
    const unsub = layout.subscribe(() => {
      const openNow = hasOpenBrowserTab(layout);
      if (openNow) {
        sawOpen = true;
      } else if (sawOpen) {
        dismissedGeneration.set(workspaceId, generation);
        clearCloseWatcher(workspaceId);
      }
    });
    closeWatchers.set(workspaceId, unsub);
  };

  const clearDismissal = (workspaceId: string) => {
    dismissedGeneration.delete(workspaceId);
    clearCloseWatcher(workspaceId);
  };

  const handleAgentActivity = ({ workspaceId, generation, autoOpenTab }: BrowserActivityEvent) => {
    if (stopped || autoOpenTab === 'off') return;
    if (dismissedGeneration.get(workspaceId) === generation) return;
    if (typeof client.workspaceLayout !== 'function') {
      openWorkspaceBrowserPanel(client, workspaceId, {
        location: autoOpenTab === 'explorer' ? 'explorer' : 'workspace',
        intent: autoOpenTab === 'explorer' ? 'reveal' : 'background',
      });
      return;
    }
    const layout = client.workspaceLayout(workspaceId);
    if (hasOpenBrowserTab(layout)) {
      watchForManualClose(workspaceId, generation, layout);
      return;
    }
    openWorkspaceBrowserPanel(client, workspaceId, {
      location: autoOpenTab === 'explorer' ? 'explorer' : 'workspace',
      intent: autoOpenTab === 'explorer' ? 'reveal' : 'background',
    });
    watchForManualClose(workspaceId, generation, layout);
  };

  if (typeof client.subscribe === 'function') {
    stopActivity = client.subscribe(browserActivitySubscription, {}, handleAgentActivity);
    stopActivity.ready?.catch(() => {});
  }

  const buildButton = (workspaceId: string): HeaderButtonConfig => ({
    title: t('boot.name'),
    icon: 'MonitorSmartphone',
    behavior: {
      kind: 'action',
      onPress: () => {
        clearDismissal(workspaceId);
        openWorkspaceBrowserPanel(client, workspaceId, { location: 'workspace', intent: 'reveal' });
      },
    },
  });

  const addButton = (workspaceId: string) => {
    if (stopped || buttons.has(workspaceId) || typeof client.addHeaderButton !== 'function') return;
    buttons.set(workspaceId, client.addHeaderButton({
      id: 'server-browser',
      workspaceId,
      button: buildButton(workspaceId),
    }));
  };

  const dropWorkspace = (workspaceId: string) => {
    buttons.get(workspaceId)?.remove();
    buttons.delete(workspaceId);
    clearDismissal(workspaceId);
  };

  const stopText = onTextChange(() => {
    if (stopped) return;
    for (const [workspaceId, registration] of buttons) {
      registration.update(buildButton(workspaceId));
    }
  });

  if (typeof client.addHeaderButton === 'function' && typeof client.paseo?.workspaces?.list === 'function') {
    void client.paseo.workspaces.list({ subscribe: {} }).then(({ entries, subscription }) => {
      if (stopped) {
        void subscription.release();
        return;
      }
      for (const entry of entries ?? []) addButton(entry.id);
      const unsubscribe = subscription.subscribe({
        snapshot: ({ entries: nextEntries }) => {
          const ids = new Set(nextEntries.map((entry) => entry.id));
          for (const id of [...buttons.keys()]) if (!ids.has(id)) dropWorkspace(id);
          for (const id of ids) addButton(id);
        },
        update: (message) => {
          if (message.type !== 'workspace_update') return;
          const payload = message.payload as { kind?: string; workspace?: { id?: string }; id?: string };
          if (payload.kind === 'upsert' && payload.workspace?.id) addButton(payload.workspace.id);
          else if (payload.id) dropWorkspace(payload.id);
        },
      });
      stopWorkspaces = () => {
        unsubscribe();
        void subscription.release();
      };
    }).catch(() => {});
  }

  return {
    clearDismissal,
    dispose() {
      stopped = true;
      stopText();
      stopWorkspaces();
      stopActivity?.();
      for (const id of [...closeWatchers.keys()]) clearCloseWatcher(id);
      for (const id of [...buttons.keys()]) dropWorkspace(id);
    },
  };
}
