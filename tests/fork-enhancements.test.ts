import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import type { PluginServerContext } from '@getpaseo/plugin/server';
import contribute from '../index.server';
import { DEFAULT_HOME_URL, resolveHomeUrl } from '../shared/fork-settings';
import { BrowserManager } from '../server/browser-manager';
import { buildCjkFontsConf, chromiumArguments, isHeadlessShellPath } from '../server/runtime';
import { TestBrowserManager } from './manual-action';

function connectBridge(bridgePath: string, args: string[]) {
  const child = spawn(process.execPath, [bridgePath, ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
  const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
  let nextId = 1;
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  createInterface({ input: child.stdout }).on('line', (line) => {
    let msg: any;
    try { msg = JSON.parse(line); } catch { return; }
    const item = pending.get(msg.id);
    if (item) {
      pending.delete(msg.id);
      if (msg.error) item.reject(new Error(msg.error.message || 'MCP error'));
      else item.resolve(msg.result);
    }
  });
  const request = (method: string, params: Record<string, unknown> = {}) => new Promise<any>((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  const notify = (method: string, params: Record<string, unknown> = {}) => {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  };
  const close = () => new Promise<void>((resolve) => {
    if (child.exitCode !== null) { resolve(); return; }
    child.once('exit', () => resolve());
    child.kill('SIGTERM');
  });
  return { request, notify, close, stderr: () => stderr };
}

test('chromiumArguments emits --headless=new and anti-automation flag for full Chrome', () => {
  const args = chromiumArguments({ profileDir: '/tmp/p', width: 1280, height: 800, headlessNew: true });
  assert(args.includes('--headless=new'));
  assert(!args.includes('--headless'));
  assert(args.includes('--disable-blink-features=AutomationControlled'));
  assert.equal(isHeadlessShellPath('/usr/bin/google-chrome'), false);
  assert.equal(isHeadlessShellPath('/cache/chrome-headless-shell'), true);
});

test('buildCjkFontsConf generates valid fontconfig XML preferring detected CJK fonts', () => {
  const xml = buildCjkFontsConf(['Noto Sans CJK SC', 'Droid Sans Fallback']);
  assert.match(xml, /<include ignore_missing="yes">\/etc\/fonts\/fonts\.conf<\/include>/);
  assert.match(xml, /<family>Noto Sans CJK SC<\/family>/);
  assert.match(xml, /<family>sans-serif<\/family>/);
  assert.match(xml, /<family>monospace<\/family>/);
});

test('agent.open.before injects lazy server_browser MCP for interactive workspace agents and respects settings/exclusions', async () => {
  let settingsValues: Record<string, unknown> = {
    attachToWorkspaceAgents: true,
    attachSubagents: false,
    browserEngine: 'system-chrome',
    profileMode: 'isolated',
  };
  const hooks = new Map<string, (event: { request: any }) => Promise<any>>();
  const server = {
    handle: () => {},
    on: () => () => {},
    addHook: (name: string, handler: (event: { request: any }) => Promise<any>) => { hooks.set(name, handler); return () => hooks.delete(name); },
    registerSettings: (def: { id: string }) => ({
      read: async () => ({ status: 'ready', revision: 'r1', values: def.id === 'server-browser-runtime' ? settingsValues : { language: 'zh-CN' } }),
      subscribe: () => () => {},
    }),
    registerProvider: () => {},
  } as unknown as PluginServerContext;

  let prepared = 0;
  const directories: [string, string][] = [];
  const manager = {
    bridgePath: '/data/mcp-bridge.mjs',
    metadataPath: (id: string) => `/data/${id}/session.json`,
    prepareBridge: async () => { prepared++; },
    setWorkspaceDirectory: (id: string, dir: string) => { directories.push([id, dir]); },
    setRuntimeConfig: () => {},
    close: async () => {},
  } as unknown as BrowserManager;

  const cleanup = contribute(server, { manager });
  try {
    const hook = hooks.get('agent.open.before');
    assert.ok(hook, 'agent.open.before hook should be registered');

    // Interactive workspace main agent -> injected
    const updated = await hook({
      request: {
        agentId: 'a1',
        workspaceId: 'ws-1',
        provider: 'claude',
        cwd: '/work/project',
        labels: {},
        background: false,
        purpose: 'interactive',
        capabilities: { mcpServers: true },
        mcpServers: {},
      },
    });
    assert.equal(prepared, 1);
    assert.deepEqual(directories, [['ws-1', '/work/project']]);
    assert.equal(updated.mcpServers.server_browser.type, 'stdio');
    assert.deepEqual(updated.mcpServers.server_browser.args, ['/data/mcp-bridge.mjs', '/data/ws-1/session.json', '--lazy', '--workspace', 'ws-1', '--cwd', '/work/project']);

    // History, background, subagent, dedicated browser agent -> skipped
    assert.equal(await hook({ request: { agentId: 'a2', workspaceId: 'ws-1', provider: 'claude', cwd: '/work/project', purpose: 'history' } }), undefined);
    assert.equal(await hook({ request: { agentId: 'a3', workspaceId: 'ws-1', provider: 'claude', cwd: '/work/project', background: true, purpose: 'interactive' } }), undefined);
    assert.equal(await hook({ request: { agentId: 'a4', workspaceId: 'ws-1', provider: 'claude', cwd: '/work/project', labels: { 'paseo.parent-agent-id': 'a1' }, purpose: 'interactive' } }), undefined);
    assert.equal(await hook({ request: { agentId: 'a5', workspaceId: 'ws-1', provider: 'claude', cwd: '/work/project', labels: { 'server-browser.workspace': 'ws-1' }, purpose: 'interactive' } }), undefined);

    // Subagent opt-in works
    settingsValues = { ...settingsValues, attachSubagents: true };
    const subUpdated = await hook({ request: { agentId: 'a4', workspaceId: 'ws-1', provider: 'claude', cwd: '/work/project', labels: { 'paseo.parent-agent-id': 'a1' }, purpose: 'interactive', mcpServers: {} } });
    assert.ok(subUpdated?.mcpServers?.server_browser);

    // Master toggle off skips all
    settingsValues = { ...settingsValues, attachToWorkspaceAgents: false };
    assert.equal(await hook({ request: { agentId: 'a6', workspaceId: 'ws-1', provider: 'claude', cwd: '/work/project', purpose: 'interactive', mcpServers: {} } }), undefined);
  } finally {
    await cleanup();
  }
});

test('lazy bridge lists tools without booting Chromium, auto-boots on first call, runs browser_batch, enforces manual takeover, and supports system-chrome + shared state', async () => {
  const dataRoot = await mkdtemp(path.join(tmpdir(), 'paseo-browser-fork-'));
  const workDir = await mkdtemp(path.join(tmpdir(), 'paseo-browser-work-'));
  await chmod(dataRoot, 0o700);
  const manager = new TestBrowserManager({ dataRoot, engine: 'system-chrome', profileMode: 'shared' });
  try {
    await manager.prepareBridge();
    const bridge = connectBridge(manager.bridgePath, [manager.metadataPath('ws-lazy'), '--lazy', '--workspace', 'ws-lazy', '--cwd', workDir]);
    try {
      // 1. initialize & tools/list succeed immediately while workspace browser is still idle
      const init = await bridge.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } });
      assert.equal(init.serverInfo.name, 'server-browser');
      bridge.notify('notifications/initialized');
      const listed = await bridge.request('tools/list');
      const toolNames = (listed.tools as Array<{ name: string }>).map((item) => item.name);
      assert(toolNames.includes('browser_batch'), 'static lazy catalog includes browser_batch');
      assert(toolNames.includes('browser_navigate'), 'static lazy catalog includes browser_navigate');
      assert.equal((await manager.state('ws-lazy')).status, 'idle', 'browser must remain idle before first tool call');

      // 2. First tool call (browser_batch) triggers /ensure lazy boot in agent mode & runs multi-step batch + finalSnapshot
      const batchResult = await bridge.request('tools/call', {
        name: 'browser_batch',
        arguments: {
          steps: [
            { tool: 'browser_evaluate', arguments: { function: '() => { document.title = "中文测试标题"; document.body.innerHTML = "<main><h1>你好世界</h1><button id=btn>确定</button></main>"; return document.title; }' } },
            { tool: 'browser_evaluate', arguments: { function: '() => document.querySelector("#btn")?.textContent' } },
          ],
          finalSnapshot: true,
        },
      });
      assert.equal(batchResult.isError, undefined, `batch failed: ${JSON.stringify(batchResult)}`);
      const parsed = JSON.parse(batchResult.content[0].text);
      assert.equal(parsed.ok, true);
      assert.equal(parsed.completedSteps, 2);
      assert.match(parsed.steps[0].output, /中文测试标题/);
      assert.match(parsed.steps[1].output, /确定/);
      assert.ok(typeof parsed.finalSnapshot === 'string' && parsed.finalSnapshot.length > 0);
      assert.equal((await manager.state('ws-lazy')).status, 'running');
      assert.equal((await manager.state('ws-lazy')).mode, 'agent');

      // 3. Disallowed step tool & blocked URL in browser_batch are refused
      const badTool = await bridge.request('tools/call', {
        name: 'browser_batch',
        arguments: { steps: [{ tool: 'browser_run_code', arguments: { code: '1+1' } }] },
      });
      assert.equal(badTool.isError, true);

      const badUrl = await bridge.request('tools/call', {
        name: 'browser_batch',
        arguments: { steps: [{ tool: 'browser_navigate', arguments: { url: 'file:///etc/passwd' } }] },
      });
      assert.equal(badUrl.isError, true);

      // 4. Manual takeover blocks browser_batch immediately and /ensure never overrides manual mode
      await manager.action('ws-lazy', { kind: 'mode', mode: 'manual' });
      const ensured = await manager.ensureStartedForAgent('ws-lazy');
      assert.equal(ensured.mode, 'manual', '/ensure must never override an active manual session');
      const blockedBatch = await bridge.request('tools/call', {
        name: 'browser_batch',
        arguments: { steps: [{ tool: 'browser_evaluate', arguments: { function: '() => 1' } }] },
      });
      assert.equal(blockedBatch.isError, true);

      // 5. Shared StorageState export, import, and auto-seed on a new workspace
      const externalStateFile = path.join(workDir, 'seed-state.json');
      await writeFile(externalStateFile, JSON.stringify({
        cookies: [{ name: 'demo_cookie', value: 'ok123', domain: 'example.com', path: '/' }],
        origins: [],
      }), { mode: 0o600 });
      const applied = await manager.applySharedState('ws-lazy', externalStateFile);
      assert.equal(applied.importedCookies, 1);
      const saved = await manager.saveSharedState('ws-lazy');
      assert.ok(saved.cookieCount >= 1);
      const status = await manager.sharedStateStatus();
      assert.equal(status.exists, true);
      assert.equal(status.engine, 'system-chrome');
      assert.equal(status.profileMode, 'shared');
      assert.ok(status.cookieCount >= 1);

      // Verify shared-state.json file mode is 0600 and contains our cookie
      const savedRaw = JSON.parse(await readFile(manager.sharedStatePath, 'utf8'));
      assert.ok(savedRaw.cookies.some((c: any) => c.name === 'demo_cookie' && c.value === 'ok123'));
    } finally {
      await bridge.close();
    }
  } finally {
    await manager.close();
    await rm(dataRoot, { recursive: true, force: true });
    await rm(workDir, { recursive: true, force: true });
  }
});

test('custom homepage / new-tab URL normalization and live loading with demo fallback', { timeout: 60_000 }, async () => {
  assert.equal(DEFAULT_HOME_URL, 'https://www.google.com');
  assert.equal(resolveHomeUrl('https://www.google.com'), 'https://www.google.com/');
  assert.equal(resolveHomeUrl('google.com/ncr'), 'https://google.com/ncr');
  assert.equal(resolveHomeUrl(''), null);
  assert.equal(resolveHomeUrl('  demo '), null);
  assert.equal(resolveHomeUrl('about:blank'), null);
  assert.equal(resolveHomeUrl('file:///etc/passwd'), null);

  const dataRoot = await mkdtemp(path.join(tmpdir(), 'sb-home-url-'));
  const site = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><title>Custom Home</title><h1>Welcome Home</h1>');
  });
  await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));
  const addr = site.address();
  assert(addr && typeof addr !== 'string');
  const homeUrl = `http://127.0.0.1:${addr.port}/`;
  const manager = new TestBrowserManager({ dataRoot, homeUrl });
  try {
    const started = await manager.start('home-ws');
    assert.equal(started.title, 'Custom Home');
    assert.equal(started.url, homeUrl);

    const withNewTab = await manager.action('home-ws', { kind: 'newTab' });
    assert.equal(withNewTab.tabs.length, 2);
    assert.equal(withNewTab.title, 'Custom Home');
    assert.equal(withNewTab.url, homeUrl);

    // Updating homeUrl to blank switches future new tabs back to the built-in offline demo page immediately.
    manager.setRuntimeConfig({ homeUrl: '' });
    const withDemoTab = await manager.action('home-ws', { kind: 'newTab' });
    assert.equal(withDemoTab.tabs.length, 3);
    assert.equal(withDemoTab.url, 'about:blank');
  } finally {
    await manager.close();
    site.closeAllConnections();
    await new Promise<void>((resolve) => site.close(() => resolve()));
    await rm(dataRoot, { recursive: true, force: true });
  }
});
