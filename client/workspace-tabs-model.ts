import type { PluginClientContext } from '@getpaseo/plugin/client';
import { actionRpc, startRpc, stateRpc } from '../shared/browser';
import { onTextChange } from '../shared/i18n';
import { t } from '../shared/text';
import type { WorkspacePanelParams } from '../shared/workspace-tabs';

export type WorkspaceLayoutPlacement =
  | { type: 'focused' }
  | { type: 'explorer' }
  | { type: 'beside' };

export type WorkspaceLayoutOpenOptions = {
  placement?: WorkspaceLayoutPlacement;
  intent?: 'reveal' | 'background' | 'new';
};

export type WorkspaceLayoutHandle = {
  open(target: { panelId: string; params?: Record<string, string | number | undefined> }, options?: WorkspaceLayoutOpenOptions): { tabId: string; paneId: string | null };
};

export type HeaderButtonMenuItem = {
  kind: 'item';
  id: string;
  title: string;
  behavior: { kind: 'action'; onPress(): void };
};

export type HeaderButtonConfig = {
  title: string;
  icon: string;
  label?: string;
  visible?: boolean;
  behavior:
    | { kind: 'action'; onPress(): void }
    | { kind: 'menu'; items: HeaderButtonMenuItem[] };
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

export type ClientWithWorkspaceTabs = PluginClientContext & {
  workspaceLayout?: (workspaceId: string) => WorkspaceLayoutHandle;
  openPanel?: (panelId: string, options?: { workspaceId?: string; location?: 'workspace' | 'explorer'; params?: Record<string, string | number | undefined> }) => void;
  addHeaderButton?: (contribution: { id: string; workspaceId: string; button: HeaderButtonConfig }) => HeaderButtonRegistration;
  paseo?: {
    workspaces?: {
      list?: (options: { subscribe: Record<string, never> }) => Promise<{ entries?: Array<{ id: string }>; subscription: WorkspaceListSubscription }>;
    };
  };
};

/** Open the workspace browser panel via Paseo 0.19+ workspaceLayout, falling back to openPanel on older hosts. */
export function openWorkspaceBrowserPanel(
  client: ClientWithWorkspaceTabs,
  workspaceId: string,
  options: {
    location?: 'workspace' | 'explorer';
    intent?: 'reveal' | 'background' | 'new';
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
    client.openPanel('server-browser', { workspaceId, ...(location === 'explorer' ? { location: 'explorer' } : {}), ...(params ? { params } : {}) });
    return;
  }
  options.fallbackOpenPanel?.('server-browser');
}

/**
 * Create a new Chrome tab inside the workspace's shared browser (starting the browser first if idle),
 * then open it as its own independent Paseo workspace tab.
 */
export async function openNewWorkspaceBrowserTab(
  client: ClientWithWorkspaceTabs,
  workspaceId: string,
  options: { url?: string; location?: 'workspace' | 'explorer'; fallbackOpenPanel?: (panelId: string) => void } = {},
): Promise<void> {
  try {
    let session = await client.rpc(stateRpc, { workspaceId });
    if (session.status !== 'running') {
      session = await client.rpc(startRpc, { workspaceId });
    }
    const created = await client.rpc(actionRpc, {
      workspaceId,
      action: options.url ? { kind: 'newTab', url: options.url } : { kind: 'newTab' },
    });
    const createdTabId = created.activeTabId || created.tabs[created.tabs.length - 1]?.id;
    const createdTab = createdTabId ? created.tabs.find((item) => item.id === createdTabId) : undefined;
    openWorkspaceBrowserPanel(client, workspaceId, {
      location: options.location ?? 'workspace',
      intent: 'new',
      params: createdTabId
        ? { tabId: createdTabId, ...(createdTab?.title ? { title: createdTab.title } : {}) }
        : (options.url ? { url: options.url } : undefined),
      fallbackOpenPanel: options.fallbackOpenPanel,
    });
  } catch {
    openWorkspaceBrowserPanel(client, workspaceId, {
      location: options.location ?? 'workspace',
      intent: 'reveal',
      params: options.url ? { url: options.url } : undefined,
      fallbackOpenPanel: options.fallbackOpenPanel,
    });
  }
}

/**
 * Register a Server Browser quick menu button in the header of every workspace:
 * - Open in right-side Explorer (side-by-side with agent chat)
 * - Open as a main workspace tab
 * - New independent browser workspace tab
 */
export function contributeBrowserHeaderButtons(client: ClientWithWorkspaceTabs): () => void {
  if (typeof client.addHeaderButton !== 'function' || typeof client.paseo?.workspaces?.list !== 'function') {
    return () => {};
  }
  const buttons = new Map<string, HeaderButtonRegistration>();
  let stopped = false;
  let stopList = () => {};

  const buildButton = (workspaceId: string): HeaderButtonConfig => ({
    title: t('boot.name'),
    icon: 'MonitorSmartphone',
    behavior: {
      kind: 'menu',
      items: [
        {
          kind: 'item',
          id: 'open-explorer',
          title: t('boot.headerOpenExplorer'),
          behavior: {
            kind: 'action',
            onPress: () => openWorkspaceBrowserPanel(client, workspaceId, { location: 'explorer', intent: 'reveal' }),
          },
        },
        {
          kind: 'item',
          id: 'open-workspace',
          title: t('boot.headerOpenTab'),
          behavior: {
            kind: 'action',
            onPress: () => openWorkspaceBrowserPanel(client, workspaceId, { location: 'workspace', intent: 'reveal' }),
          },
        },
        {
          kind: 'item',
          id: 'new-browser-tab',
          title: t('boot.headerNewTab'),
          behavior: {
            kind: 'action',
            onPress: () => { void openNewWorkspaceBrowserTab(client, workspaceId); },
          },
        },
      ],
    },
  });

  const add = (workspaceId: string) => {
    if (stopped || buttons.has(workspaceId)) return;
    buttons.set(workspaceId, client.addHeaderButton!({
      id: 'server-browser',
      workspaceId,
      button: buildButton(workspaceId),
    }));
  };

  const drop = (workspaceId: string) => {
    buttons.get(workspaceId)?.remove();
    buttons.delete(workspaceId);
  };

  const stopText = onTextChange(() => {
    if (stopped) return;
    for (const [workspaceId, registration] of buttons) {
      registration.update(buildButton(workspaceId));
    }
  });

  void client.paseo.workspaces.list({ subscribe: {} }).then(({ entries, subscription }) => {
    if (stopped) {
      void subscription.release();
      return;
    }
    for (const entry of entries ?? []) add(entry.id);
    const unsubscribe = subscription.subscribe({
      snapshot: ({ entries: nextEntries }) => {
        const ids = new Set(nextEntries.map((entry) => entry.id));
        for (const id of [...buttons.keys()]) if (!ids.has(id)) drop(id);
        for (const id of ids) add(id);
      },
      update: (message) => {
        if (message.type !== 'workspace_update') return;
        const payload = message.payload as { kind?: string; workspace?: { id?: string }; id?: string };
        if (payload.kind === 'upsert' && payload.workspace?.id) add(payload.workspace.id);
        else if (payload.id) drop(payload.id);
      },
    });
    stopList = () => {
      unsubscribe();
      void subscription.release();
    };
  }).catch(() => {});

  return () => {
    stopped = true;
    stopText();
    stopList();
    for (const id of [...buttons.keys()]) drop(id);
  };
}
