import type { PluginClientContext } from '@getpaseo/plugin/client';
import { onTextChange } from '../shared/i18n';
import { t } from '../shared/text';
import { stateRpc } from '../shared/browser';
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
  close?(tabId: string): void;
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

/**
 * Paseo persists panel params but resets the revision to zero on layout restore.
 * A remount in the same client can also deliver a previously handled revision.
 * Keep only revision numbers, never URLs, for the lifetime of this plugin client.
 */
export function createNavigationGuard() {
  const handled = new Map<string, number>();
  return (workspaceId: string, tabId: string, revision: number): boolean => {
    const key = JSON.stringify([workspaceId, tabId]);
    if (revision <= (handled.get(key) ?? 0)) return false;
    handled.set(key, revision);
    return true;
  };
}

export function isBrowserPanelId(panelId: string | null | undefined): boolean {
  return panelId === 'live-browser' || Boolean(panelId && panelId.endsWith('/live-browser'));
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
        { panelId: 'live-browser', ...(params ? { params } : {}) },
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
    client.openPanel('live-browser', {
      workspaceId,
      ...(location === 'explorer' ? { location: 'explorer' } : {}),
      ...(params ? { params } : {}),
    });
    return;
  }
  options.fallbackOpenPanel?.('live-browser');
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
  // Workspaces whose restored tabs were already checked, or where a browser tab was opened in this run.
  const swept = new Set<string>();
  const sweepWatchers = new Map<string, () => void>();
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

  const markSwept = (workspaceId: string) => {
    swept.add(workspaceId);
    sweepWatchers.get(workspaceId)?.();
    sweepWatchers.delete(workspaceId);
  };

  const clearDismissal = (workspaceId: string) => {
    markSwept(workspaceId);
    dismissedGeneration.delete(workspaceId);
    clearCloseWatcher(workspaceId);
  };

  /**
   * A browser tab restored with the workspace layout whose browser is not running is left over from earlier use:
   * close it. Runs once per workspace, when its layout first has tabs.
   */
  const sweepWorkspace = (workspaceId: string, layout: WorkspaceLayoutHandle) => {
    if (stopped || swept.has(workspaceId) || typeof layout.close !== 'function') return;
    let tabs: readonly WorkspaceLayoutTab[];
    try { tabs = layout.get().tabs; } catch { return; }
    if (!tabs.length) return;
    markSwept(workspaceId);
    const browserTabs = tabs.filter((tab) => isBrowserPanelId(tab.panelId));
    if (!browserTabs.length || typeof client.rpc !== 'function') return;
    void client.rpc(stateRpc, { workspaceId }).then((session) => {
      if (stopped || session.status === 'running' || session.status === 'starting' || session.status === 'recovering' || session.hibernated) return;
      for (const tab of browserTabs) layout.close?.(tab.id);
    }, () => {});
  };

  const watchForSweep = (workspaceId: string) => {
    if (stopped || swept.has(workspaceId) || sweepWatchers.has(workspaceId) || typeof client.workspaceLayout !== 'function') return;
    let layout: WorkspaceLayoutHandle;
    try { layout = client.workspaceLayout(workspaceId); } catch { return; }
    sweepWatchers.set(workspaceId, layout.subscribe(() => sweepWorkspace(workspaceId, layout)));
    sweepWorkspace(workspaceId, layout);
  };

  const handleAgentActivity = ({ workspaceId, generation, autoOpenTab }: BrowserActivityEvent) => {
    if (stopped) return;
    markSwept(workspaceId);
    if (autoOpenTab === 'off') return;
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
    watchForSweep(workspaceId);
    if (stopped || buttons.has(workspaceId) || typeof client.addHeaderButton !== 'function') return;
    buttons.set(workspaceId, client.addHeaderButton({
      id: 'live-browser',
      workspaceId,
      button: buildButton(workspaceId),
    }));
  };

  const dropWorkspace = (workspaceId: string) => {
    sweepWatchers.get(workspaceId)?.();
    sweepWatchers.delete(workspaceId);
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

  if (typeof client.paseo?.workspaces?.list === 'function') {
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
      for (const unsubscribe of sweepWatchers.values()) unsubscribe();
      sweepWatchers.clear();
      for (const id of [...buttons.keys()]) dropWorkspace(id);
    },
  };
}
