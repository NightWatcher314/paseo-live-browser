import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  compactTabTitle,
  formatWorkspaceTabTitle,
  normalizeSlashBrowserUrl,
  workspacePanelIdentity,
  workspacePanelParamsSchema,
} from '../shared/workspace-tabs';
import {
  contributeBrowserHeaderButtons,
  openNewWorkspaceBrowserTab,
  openWorkspaceBrowserPanel,
  type ClientWithWorkspaceTabs,
  type HeaderButtonConfig,
} from '../client/workspace-tabs-model';

test('workspacePanelParamsSchema accepts empty object and tabId/url/title params', () => {
  assert.deepEqual(workspacePanelParamsSchema.parse({}), {});
  assert.deepEqual(
    workspacePanelParamsSchema.parse({ tabId: 'TAB_1', url: 'https://example.com', title: 'Example' }),
    { tabId: 'TAB_1', url: 'https://example.com', title: 'Example' },
  );
  assert.equal(workspacePanelIdentity({}), 'main');
  assert.equal(workspacePanelIdentity(undefined), 'main');
  assert.equal(workspacePanelIdentity({ tabId: 'TAB_1' }), 'tab:TAB_1');
});

test('formatWorkspaceTabTitle syncs active tab title, pinned tabId title, and falls back to null when idle', () => {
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

  assert.equal(formatWorkspaceTabTitle(runningSession, {}), 'Active Title');
  assert.equal(formatWorkspaceTabTitle(runningSession, { tabId: 't2' }), 'feishu.cn');
  assert.equal(formatWorkspaceTabTitle(runningSession, { tabId: 'missing', title: 'Saved Title' }), 'Saved Title');
  assert.equal(formatWorkspaceTabTitle({ ...runningSession, status: 'idle' }, {}), null);
  assert.equal(compactTabTitle('A very long page title that exceeds twenty eight characters easily', 12), 'A very long…');
});

test('normalizeSlashBrowserUrl normalizes full URLs, bare domains, and localhost', () => {
  assert.equal(normalizeSlashBrowserUrl(''), null);
  assert.equal(normalizeSlashBrowserUrl('https://paseo.sh/docs'), 'https://paseo.sh/docs');
  assert.equal(normalizeSlashBrowserUrl('http://127.0.0.1:3000/app'), 'http://127.0.0.1:3000/app');
  assert.equal(normalizeSlashBrowserUrl('example.com/path'), 'https://example.com/path');
  assert.equal(normalizeSlashBrowserUrl('localhost:8080'), 'https://localhost:8080');
  assert.equal(normalizeSlashBrowserUrl('not a url with spaces'), null);
});

test('openWorkspaceBrowserPanel routes to workspaceLayout explorer/focused and falls back cleanly', () => {
  const calls: Array<{ workspaceId: string; target: unknown; options: unknown }> = [];
  const client = {
    workspaceLayout: (workspaceId: string) => ({
      open(target: unknown, options: unknown) {
        calls.push({ workspaceId, target, options });
        return { tabId: 'layout-1', paneId: 'pane-1' };
      },
    }),
  } as unknown as ClientWithWorkspaceTabs;

  openWorkspaceBrowserPanel(client, 'ws-1', { location: 'explorer' });
  openWorkspaceBrowserPanel(client, 'ws-1', { location: 'workspace', intent: 'new', params: { tabId: 'chrome-2' } });

  assert.deepEqual(calls, [
    { workspaceId: 'ws-1', target: { panelId: 'server-browser' }, options: { placement: { type: 'explorer' }, intent: 'reveal' } },
    { workspaceId: 'ws-1', target: { panelId: 'server-browser', params: { tabId: 'chrome-2' } }, options: { placement: { type: 'focused' }, intent: 'new' } },
  ]);
});

test('openNewWorkspaceBrowserTab starts idle browser, creates Chrome tab, and opens independent Paseo tab', async () => {
  const rpcLog: Array<{ name: string; input: unknown }> = [];
  const layoutCalls: Array<{ target: unknown; options: unknown }> = [];
  const client = {
    rpc: async (contract: { name: string }, input: unknown) => {
      rpcLog.push({ name: contract.name, input });
      if (contract.name === 'browser.state') {
        return { workspaceId: 'ws-1', status: 'idle', title: '', url: '', mode: 'agent', width: 1280, height: 800, tabs: [], agentId: null, error: null, agentBusy: false };
      }
      if (contract.name === 'browser.start') {
        return { workspaceId: 'ws-1', status: 'running', title: 'Demo', url: 'about:blank', mode: 'agent', width: 1280, height: 800, tabs: [{ id: 't1', title: 'Demo', url: 'about:blank', active: true, pinned: false }], activeTabId: 't1', agentId: null, error: null, agentBusy: false };
      }
      if (contract.name === 'browser.action') {
        return {
          workspaceId: 'ws-1', status: 'running', title: 'Example', url: 'https://example.com', mode: 'agent', width: 1280, height: 800,
          tabs: [
            { id: 't1', title: 'Demo', url: 'about:blank', active: false, pinned: false },
            { id: 't2', title: 'Example', url: 'https://example.com', active: true, pinned: false },
          ],
          activeTabId: 't2', agentId: null, error: null, agentBusy: false,
        };
      }
      throw new Error(`unexpected rpc ${contract.name}`);
    },
    workspaceLayout: () => ({
      open(target: unknown, options: unknown) {
        layoutCalls.push({ target, options });
        return { tabId: 'paseo-tab-2', paneId: 'pane-main' };
      },
    }),
  } as unknown as ClientWithWorkspaceTabs;

  await openNewWorkspaceBrowserTab(client, 'ws-1', { url: 'https://example.com' });

  assert.deepEqual(rpcLog.map((item) => item.name), ['browser.state', 'browser.start', 'browser.action']);
  assert.deepEqual(layoutCalls, [{
    target: { panelId: 'server-browser', params: { tabId: 't2', title: 'Example' } },
    options: { placement: { type: 'focused' }, intent: 'new' },
  }]);
});

test('contributeBrowserHeaderButtons registers workspace header menu buttons and cleans up on removal/dispose', async () => {
  const registered = new Map<string, { config: HeaderButtonConfig; removed: boolean }>();
  let snapshotHandler: ((payload: { entries: Array<{ id: string }> }) => void) | undefined;
  let updateHandler: ((message: { type: string; payload: { kind: string; workspace?: { id: string }; id?: string } }) => void) | undefined;
  let released = false;
  const opened: Array<{ workspaceId: string; placement: unknown }> = [];

  const client = {
    addHeaderButton: ({ workspaceId, button }: { id: string; workspaceId: string; button: HeaderButtonConfig }) => {
      const record = { config: button, removed: false };
      registered.set(workspaceId, record);
      return {
        update(patch: Partial<HeaderButtonConfig>) { record.config = { ...record.config, ...patch }; },
        remove() { record.removed = true; },
      };
    },
    workspaceLayout: (workspaceId: string) => ({
      open(_target: unknown, options?: { placement?: unknown }) {
        opened.push({ workspaceId, placement: options?.placement });
        return { tabId: 'tab-x', paneId: 'pane-x' };
      },
    }),
    paseo: {
      workspaces: {
        list: async () => ({
          entries: [{ id: 'ws-a' }],
          subscription: {
            subscribe(handlers: { snapshot?: typeof snapshotHandler; update?: typeof updateHandler }) {
              snapshotHandler = handlers.snapshot;
              updateHandler = handlers.update;
              return () => {};
            },
            release() { released = true; },
          },
        }),
      },
    },
  } as unknown as ClientWithWorkspaceTabs;

  const dispose = contributeBrowserHeaderButtons(client);
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(registered.has('ws-a'), true);
  assert.equal(registered.get('ws-a')?.config.behavior.kind, 'menu');
  const menu = registered.get('ws-a')?.config.behavior;
  assert.equal(menu?.kind, 'menu');
  if (menu?.kind === 'menu') {
    assert.deepEqual(menu.items.map((item) => item.id), ['open-explorer', 'open-workspace', 'new-browser-tab']);
    menu.items[0].behavior.onPress();
  }
  assert.deepEqual(opened, [{ workspaceId: 'ws-a', placement: { type: 'explorer' } }]);

  updateHandler?.({ type: 'workspace_update', payload: { kind: 'upsert', workspace: { id: 'ws-b' } } });
  assert.equal(registered.has('ws-b'), true);

  snapshotHandler?.({ entries: [{ id: 'ws-b' }] });
  assert.equal(registered.get('ws-a')?.removed, true);
  assert.equal(registered.get('ws-b')?.removed, false);

  dispose();
  assert.equal(registered.get('ws-b')?.removed, true);
  assert.equal(released, true);
});
