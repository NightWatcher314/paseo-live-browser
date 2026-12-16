import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PluginServerContext } from '@getpaseo/plugin/server';
import contributeServer from '../index.server';
import type { BrowserManager } from '../server/browser-manager';
import {
  browserActivitySubscription,
  compactTabTitle,
  formatWorkspaceTabTitle,
  normalizeSlashBrowserUrl,
  workspacePanelParamsSchema,
  type BrowserActivityEvent,
} from '../shared/workspace-tabs';
import {
  contributeWorkspaceBrowserAutomation,
  createNavigationGuard,
  isBrowserPanelId,
  openWorkspaceBrowserPanel,
  type ClientWithWorkspaceTabs,
  type HeaderButtonConfig,
  type WorkspaceLayoutTab,
} from '../client/workspace-tabs-model';

test('workspacePanelParamsSchema, formatWorkspaceTabTitle, and normalizeSlashBrowserUrl', () => {
  assert.deepEqual(workspacePanelParamsSchema.parse({}), {});
  assert.deepEqual(workspacePanelParamsSchema.parse({ url: 'https://example.com' }), { url: 'https://example.com' });

  const runningSession = {
    status: 'running' as const,
    title: 'Active Title',
    url: 'https://docs.example.com/guide',
    activeTabId: 't1',
    tabs: [
      { id: 't1', title: 'Active Title', url: 'https://docs.example.com/guide', active: true, pinned: false },
      { id: 't2', title: '', url: 'https://feishu.cn/approval/admin', active: false, pinned: false },
    ],
  };

  assert.equal(formatWorkspaceTabTitle(runningSession), 'Active Title');
  assert.equal(formatWorkspaceTabTitle({ ...runningSession, activeTabId: 't2', title: '' }), 'feishu.cn');
  assert.equal(formatWorkspaceTabTitle({ ...runningSession, status: 'idle' }), null);
  assert.equal(compactTabTitle('A very long page title that exceeds twenty eight characters easily', 12), 'A very long…');

  assert.equal(normalizeSlashBrowserUrl(''), null);
  assert.equal(normalizeSlashBrowserUrl('https://paseo.sh/docs'), 'https://paseo.sh/docs');
  assert.equal(normalizeSlashBrowserUrl('example.com/path'), 'https://example.com/path');
  assert.equal(normalizeSlashBrowserUrl('localhost:8080'), 'https://localhost:8080');
  assert.equal(normalizeSlashBrowserUrl('not a url with spaces'), null);

  assert.equal(isBrowserPanelId('live-browser'), true);
  assert.equal(isBrowserPanelId('live-browser/live-browser'), true);
  assert.equal(isBrowserPanelId('paseo/agent'), false);
});

test('a restored tab never replays an old URL, but a fresh slash command works even for the same URL', () => {
  const claim = createNavigationGuard();
  assert.equal(claim('one', 'browser', 0), false, 'persisted params on app reload');
  assert.equal(claim('one', 'browser', 1), true);
  assert.equal(claim('one', 'browser', 1), false, 'remount after unarchive');
  assert.equal(claim('two', 'browser', 1), true, 'tab IDs can repeat in another workspace');
  assert.equal(claim('one', 'other', 1), true);
  assert.equal(claim('one', 'browser', 2), true);
  assert.equal(claim('one', 'browser', 1), false, 'out-of-order delivery');
});

test('openWorkspaceBrowserPanel routes explorer/focused/background via workspaceLayout', () => {
  const calls: Array<{ workspaceId: string; target: unknown; options: unknown }> = [];
  const client = {
    workspaceLayout: (workspaceId: string) => ({
      get: () => ({ tabs: [] }),
      subscribe: () => () => {},
      open(target: unknown, options: unknown) {
        calls.push({ workspaceId, target, options });
        return { tabId: 'layout-1', paneId: 'pane-1' };
      },
    }),
  } as unknown as ClientWithWorkspaceTabs;

  openWorkspaceBrowserPanel(client, 'ws-1', { location: 'workspace', intent: 'background' });
  openWorkspaceBrowserPanel(client, 'ws-1', { location: 'explorer', intent: 'reveal' });
  openWorkspaceBrowserPanel(client, 'ws-1', { location: 'workspace', params: { url: 'https://paseo.sh' } });

  assert.deepEqual(calls, [
    { workspaceId: 'ws-1', target: { panelId: 'live-browser' }, options: { placement: { type: 'focused' }, intent: 'background' } },
    { workspaceId: 'ws-1', target: { panelId: 'live-browser' }, options: { placement: { type: 'explorer' }, intent: 'reveal' } },
    { workspaceId: 'ws-1', target: { panelId: 'live-browser', params: { url: 'https://paseo.sh' } }, options: { placement: { type: 'focused' }, intent: 'reveal' } },
  ]);
});

test('contributeWorkspaceBrowserAutomation auto-opens in background, respects manual close, and supports one-click header button', async () => {
  const buttons = new Map<string, { config: HeaderButtonConfig; removed: boolean }>();
  const openCalls: Array<{ workspaceId: string; placement: unknown; intent: unknown }> = [];
  const layoutTabs = new Map<string, WorkspaceLayoutTab[]>();
  const layoutListeners = new Map<string, Set<() => void>>();
  let onActivity: ((event: BrowserActivityEvent) => void) | undefined;
  let activityUnsubscribed = false;
  let workspaceReleased = false;

  const notifyLayout = (workspaceId: string) => {
    for (const listener of [...(layoutListeners.get(workspaceId) ?? [])]) listener();
  };

  const client = {
    addHeaderButton: ({ workspaceId, button }: { id: string; workspaceId: string; button: HeaderButtonConfig }) => {
      const record = { config: button, removed: false };
      buttons.set(workspaceId, record);
      return {
        update(patch: Partial<HeaderButtonConfig>) { record.config = { ...record.config, ...patch }; },
        remove() { record.removed = true; },
      };
    },
    subscribe: (_contract: unknown, _input: unknown, handler: (event: BrowserActivityEvent) => void) => {
      onActivity = handler;
      const stop = () => { activityUnsubscribed = true; };
      return Object.assign(stop, { ready: Promise.resolve() });
    },
    workspaceLayout: (workspaceId: string) => ({
      get: () => ({ tabs: layoutTabs.get(workspaceId) ?? [] }),
      subscribe: (listener: () => void) => {
        const set = layoutListeners.get(workspaceId) ?? new Set<() => void>();
        set.add(listener);
        layoutListeners.set(workspaceId, set);
        return () => { set.delete(listener); };
      },
      open(_target: unknown, options?: { placement?: unknown; intent?: unknown }) {
        openCalls.push({ workspaceId, placement: options?.placement, intent: options?.intent });
        layoutTabs.set(workspaceId, [{ id: 'tab-browser', panelId: 'live-browser/live-browser' }]);
        notifyLayout(workspaceId);
        return { tabId: 'tab-browser', paneId: 'pane-main' };
      },
    }),
    paseo: {
      workspaces: {
        list: async () => ({
          entries: [{ id: 'ws-1' }],
          subscription: {
            subscribe: () => () => {},
            release: () => { workspaceReleased = true; },
          },
        }),
      },
    },
  } as unknown as ClientWithWorkspaceTabs;

  const automation = contributeWorkspaceBrowserAutomation(client);
  await new Promise((resolve) => setTimeout(resolve, 0));

  // Header button is a single direct click (not a dropdown menu).
  assert.equal(buttons.get('ws-1')?.config.behavior.kind, 'action');

  // 1. Agent activity on generation 1 auto-opens the workspace tab in background.
  onActivity?.({ workspaceId: 'ws-1', generation: 1, autoOpenTab: 'background' });
  assert.deepEqual(openCalls, [{ workspaceId: 'ws-1', placement: { type: 'focused' }, intent: 'background' }]);

  // 2. Subsequent agent tool calls while tab is already open do NOT duplicate open().
  onActivity?.({ workspaceId: 'ws-1', generation: 1, autoOpenTab: 'background' });
  assert.equal(openCalls.length, 1);

  // 3. User manually closes the browser tab -> suppressed for the rest of generation 1.
  layoutTabs.set('ws-1', []);
  notifyLayout('ws-1');
  onActivity?.({ workspaceId: 'ws-1', generation: 1, autoOpenTab: 'background' });
  assert.equal(openCalls.length, 1);

  // 4. New browser generation (restart) auto-opens again, honoring Explorer mode when selected.
  onActivity?.({ workspaceId: 'ws-1', generation: 2, autoOpenTab: 'explorer' });
  assert.equal(openCalls.length, 2);
  assert.deepEqual(openCalls[1], { workspaceId: 'ws-1', placement: { type: 'explorer' }, intent: 'reveal' });

  // 5. Closing again then clicking header button manually clears dismissal and reveals the tab.
  layoutTabs.set('ws-1', []);
  notifyLayout('ws-1');
  buttons.get('ws-1')?.config.behavior.onPress();
  assert.equal(openCalls.length, 3);
  assert.deepEqual(openCalls[2], { workspaceId: 'ws-1', placement: { type: 'focused' }, intent: 'reveal' });

  // 6. autoOpenTab: 'off' does nothing even on a fresh workspace.
  onActivity?.({ workspaceId: 'ws-2', generation: 1, autoOpenTab: 'off' });
  assert.equal(openCalls.length, 3);

  automation.dispose();
  assert.equal(activityUnsubscribed, true);
  assert.equal(workspaceReleased, true);
  assert.equal(buttons.get('ws-1')?.removed, true);
});

test('restored browser tabs are closed once when their browser is not running', async () => {
  const tabs = new Map<string, WorkspaceLayoutTab[]>([
    ['idle', [{ id: 'chat', panelId: 'paseo/agent' }, { id: 'stale', panelId: 'live-browser/live-browser' }]],
    ['running', [{ id: 'live', panelId: 'live-browser/live-browser' }]],
    ['later', []],
  ]);
  const listeners = new Map<string, () => void>();
  const closed: string[] = [];
  const asked: string[] = [];
  const client = {
    rpc: async (_contract: unknown, { workspaceId }: { workspaceId: string }) => {
      asked.push(workspaceId);
      return { status: workspaceId === 'running' ? 'running' : 'idle' };
    },
    workspaceLayout: (workspaceId: string) => ({
      get: () => ({ tabs: tabs.get(workspaceId) ?? [] }),
      subscribe: (listener: () => void) => { listeners.set(workspaceId, listener); return () => { listeners.delete(workspaceId); }; },
      close: (tabId: string) => { closed.push(tabId); tabs.set(workspaceId, (tabs.get(workspaceId) ?? []).filter((tab) => tab.id !== tabId)); },
      open: () => ({ tabId: 'x', paneId: null }),
    }),
    paseo: { workspaces: { list: async () => ({ entries: [{ id: 'idle' }, { id: 'running' }, { id: 'later' }], subscription: { subscribe: () => () => {}, release: () => {} } }) } },
  } as unknown as ClientWithWorkspaceTabs;

  const automation = contributeWorkspaceBrowserAutomation(client);
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(closed, ['stale']);
  assert.deepEqual(asked.sort(), ['idle', 'running']);
  assert.equal(listeners.has('idle'), false, 'a checked workspace is not watched any longer');

  // A layout that hydrates later is checked when its tabs arrive.
  tabs.set('later', [{ id: 'late-stale', panelId: 'live-browser/live-browser' }]);
  listeners.get('later')?.();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(closed, ['stale', 'late-stale']);

  // A tab opened in this run is never swept.
  tabs.set('idle', [{ id: 'fresh', panelId: 'live-browser/live-browser' }]);
  automation.clearDismissal('idle');
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(closed, ['stale', 'late-stale']);
  automation.dispose();
});

test('Live Browser.agent_activity subscription pushes events, respects autoOpenTab=off, and cleans up on abort', async () => {
  let settingsValues = {
    attachToWorkspaceAgents: true,
    attachSubagents: false,
    autoOpenTab: 'background' as 'background' | 'explorer' | 'off',
    browserEngine: 'system-chrome' as const,
    profileMode: 'isolated' as const,
  };
  let settingsListener: ((state: { status: 'ready'; values: typeof settingsValues }) => void) | undefined;
  let subscriptionHandler: ((input: Record<string, never>, ctx: { push: (event: BrowserActivityEvent) => Promise<void>; signal: AbortSignal }) => void) | undefined;
  const listeners = new Set<(event: { workspaceId: string; generation: number }) => void>();

  const server = {
    handle: (contract: { name: string }, handler: unknown) => {
      if (contract.name === browserActivitySubscription.name) {
        subscriptionHandler = handler as typeof subscriptionHandler;
      }
    },
    on: () => () => {},
    registerSettings: (def: { id: string }) => ({
      read: async () => ({ status: 'ready', revision: 'r1', values: def.id === 'live-browser-runtime' ? settingsValues : { language: 'zh-CN' } }),
      subscribe: (listener: (state: any) => void) => {
        if (def.id === 'live-browser-runtime') settingsListener = listener;
        return () => {};
      },
    }),
    registerProvider: () => {},
  } as unknown as PluginServerContext;

  const manager = {
    onAgentActivity: (listener: (event: { workspaceId: string; generation: number }) => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    setRuntimeConfig: () => {},
    close: async () => {},
  } as unknown as BrowserManager;

  const cleanup = contributeServer(server, { manager });
  try {
    assert.ok(subscriptionHandler, 'browser.agent_activity subscription should be registered');
    const pushed: BrowserActivityEvent[] = [];
    const controller = new AbortController();
    subscriptionHandler({}, {
      push: async (event) => { pushed.push(event); },
      signal: controller.signal,
    });
    assert.equal(listeners.size, 1);

    for (const listener of listeners) listener({ workspaceId: 'ws-1', generation: 3 });
    assert.deepEqual(pushed, [{ workspaceId: 'ws-1', generation: 3, autoOpenTab: 'background' }]);

    // Switching autoOpenTab to 'off' suppresses server pushes.
    settingsValues = { ...settingsValues, autoOpenTab: 'off' };
    settingsListener?.({ status: 'ready', values: settingsValues });
    for (const listener of listeners) listener({ workspaceId: 'ws-1', generation: 4 });
    assert.equal(pushed.length, 1);

    // Aborting unsubscribes listener cleanly.
    controller.abort();
    assert.equal(listeners.size, 0);
  } finally {
    await cleanup();
  }
});
