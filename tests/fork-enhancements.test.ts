import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import type { PluginHandlerContext, PluginServerContext } from '@getpaseo/plugin/server';
import contribute from '../index.server';
import { DEFAULT_HOME_URL, resolveHomeUrl } from '../shared/fork-settings';
import { BrowserManager } from '../server/browser-manager';
import { buildCjkFontsConf, chromiumArguments, isHeadlessShellPath } from '../server/runtime';
import { TestBrowserManager } from './manual-action';

function connectBridge(bridgePath: string, args: string[], env: Record<string, string> = {}) {
  const child = spawn(process.execPath, [bridgePath, ...args], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...env } });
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
  return { request, notify, close, stderr: () => stderr, get nextId() { return nextId; } };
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

test('agent.open.before injects lazy live_browser MCP for interactive workspace agents and respects settings/exclusions', async () => {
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
      read: async () => ({ status: 'ready', revision: 'r1', values: def.id === 'live-browser-runtime' ? settingsValues : { language: 'zh-CN' } }),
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
    assert.equal(updated.mcpServers.live_browser.type, 'stdio');
    assert.deepEqual(updated.mcpServers.live_browser.args, ['/data/mcp-bridge.mjs', '/data/ws-1/session.json', '--lazy', '--workspace', 'ws-1', '--cwd', '/work/project']);

    // History, background, subagent, dedicated browser agent -> skipped
    assert.equal(await hook({ request: { agentId: 'a2', workspaceId: 'ws-1', provider: 'claude', cwd: '/work/project', purpose: 'history' } }), undefined);
    assert.equal(await hook({ request: { agentId: 'a3', workspaceId: 'ws-1', provider: 'claude', cwd: '/work/project', background: true, purpose: 'interactive' } }), undefined);
    assert.equal(await hook({ request: { agentId: 'a4', workspaceId: 'ws-1', provider: 'claude', cwd: '/work/project', labels: { 'paseo.parent-agent-id': 'a1' }, purpose: 'interactive' } }), undefined);
    assert.equal(await hook({ request: { agentId: 'a5', workspaceId: 'ws-1', provider: 'claude', cwd: '/work/project', labels: { 'live-browser.workspace': 'ws-1' }, purpose: 'interactive' } }), undefined);

    // Subagent opt-in works
    settingsValues = { ...settingsValues, attachSubagents: true };
    const subUpdated = await hook({ request: { agentId: 'a4', workspaceId: 'ws-1', provider: 'claude', cwd: '/work/project', labels: { 'paseo.parent-agent-id': 'a1' }, purpose: 'interactive', mcpServers: {} } });
    assert.ok(subUpdated?.mcpServers?.live_browser);

    // Master toggle off skips all
    settingsValues = { ...settingsValues, attachToWorkspaceAgents: false };
    assert.equal(await hook({ request: { agentId: 'a6', workspaceId: 'ws-1', provider: 'claude', cwd: '/work/project', purpose: 'interactive', mcpServers: {} } }), undefined);
  } finally {
    await cleanup();
  }
});

test('browser_task uses a separate bridge and the same tab, returns real inline images and stops between batch steps', { timeout: 45000 }, async t => {
  const dataRoot = await mkdtemp(path.join(tmpdir(), 'live-browser-task-'));
  const manager = new TestBrowserManager({ dataRoot, engine: 'system-chrome', homeUrl: 'about:blank' });
  await manager.prepareBridge();
  const workspace = 'ws-task';
  const args = [manager.metadataPath(workspace), '--lazy', '--workspace', workspace];
  type Paseo = PluginHandlerContext['paseo'];
  type Launch = Parameters<ReturnType<Paseo['workspaces']['ref']>['agents']['create']>[0];
  let launched = 0, archived = 0;
  const workers: ReturnType<typeof connectBridge>[] = [];
  let onBatch!: () => void;
  let batchResult: Promise<any> | undefined;
  const create = async ({config}: Launch) => {
    launched++;
    const mcp = config.mcpServers!.live_browser;
    assert.equal(mcp.type, 'stdio');
    const worker = connectBridge(mcp.args![0], mcp.args!.slice(1), mcp.env);
    workers.push(worker);
    await worker.request('initialize', { protocolVersion: '2024-11-05', capabilities: {} });
    worker.notify('notifications/initialized');
    return {
      run: async (prompt: string) => {
        const catalog = await worker.request('tools/list');
        assert(!catalog.tools.some((tool: {name:string}) => ['browser_task', 'browser_resume'].includes(tool.name)));
        assert.equal((await worker.request('tools/call', { name: 'browser_resume' })).isError, true);
        const recursive = await worker.request('tools/call', { name: 'browser_task', arguments: { task: 'nested' } });
        assert.equal(recursive.isError, true);
        if (prompt === 'verify') {
          const result = await worker.request('tools/call', { name: 'browser_batch', arguments: {
            steps: [
              { tool: 'browser_evaluate', arguments: { function: '() => { document.title="shared result"; return "intermediate details"; }' } },
              { tool: 'browser_take_screenshot', arguments: { type: 'jpeg', scale: 'css' } },
            ], returnLastScreenshot: true,
          }});
          assert(!result.isError);
          return { status: 'idle', lastMessage: 'done' };
        }
        batchResult = worker.request('tools/call', { name: 'browser_batch', arguments: { steps: [
          { tool: 'browser_evaluate', arguments: { function: '() => { document.title="first step"; }' }, delayMs: 900 },
          { tool: 'browser_evaluate', arguments: { function: '() => { document.title="must not run"; }' } },
        ] } });
        onBatch();
        const stopped = await batchResult;
        if (prompt === 'temporary') {
          const report = JSON.parse(stopped.content[0].text);
          assert.equal(report.interrupted, true);
          assert.equal(report.completedSteps, 1);
          assert.equal(report.nextStepIndex, 1);
          const stale = await worker.request('tools/call', { name:'browser_evaluate', arguments:{function:'() => document.title="stale"'} });
          assert.equal(stale.isError,true);
          const fresh = await worker.request('tools/call', { name:'browser_snapshot', arguments:{} });
          assert(!fresh.isError);
          assert.equal((await manager.state(workspace)).title,'first step');
          const next = await worker.request('tools/call', { name:'browser_evaluate', arguments:{function:'() => document.title="reviewed"'} });
          assert(!next.isError);
          return { status:'idle', lastMessage:'continued' };
        }
        return { status: 'idle', lastMessage: 'unexpected completion' };
      },
      archive: async () => { archived++; },
    };
  };
  const entries: unknown[] = [];
  const paseo = {
    agents: { ref: (id: string) => ({ id, timeline: { refetch: async () => ({ agentId: id, entries }) } }) },
    workspaces: { ref: () => ({ agents: { create } }) },
    config: { get: async () => ({ config: { agentProfiles: [{ id: 'browser', provider: 'codex', model: 'test' }] } }) },
  } as unknown as Paseo;
  const parent = connectBridge(manager.bridgePath, args, { PASEO_LIVE_BROWSER_DELEGATE: manager.tasks.bind(paseo, 'parent', workspace) });
  const other = connectBridge(manager.bridgePath, args);
  t.after(async () => {
    await Promise.all([parent, other, ...workers].map(bridge => bridge.close()));
    await manager.close();
    await rm(dataRoot, {recursive: true, force: true});
  });
  for (const bridge of [parent, other]) {
    await bridge.request('initialize', { protocolVersion: '2024-11-05', capabilities: {} });
    bridge.notify('notifications/initialized');
    const catalog = await bridge.request('tools/list');
    for (const name of ['browser_task', 'browser_resume']) {
      assert.equal(catalog.tools.filter((tool: {name:string}) => tool.name === name).length, bridge === parent ? 1 : 0);
    }
  }
  assert.equal((await parent.request('tools/call', { name: 'browser_resume' })).isError, true);
  assert.equal((await manager.state(workspace)).status, 'idle');
  const run = (task: string) => parent.request('tools/call', { name: 'browser_task', arguments: { task } });
  const verified = await run('verify');
  assert.equal(verified.content.length, 2, JSON.stringify(verified).slice(0, 300));
  assert.deepEqual(verified.content[0], { type: 'text', text: 'done' });
  assert.equal(verified.content[1].mimeType, 'image/jpeg');
  assert.equal(Buffer.from(verified.content[1].data, 'base64').subarray(0,3).toString('hex'), 'ffd8ff');
  assert.equal((await manager.state(workspace)).title, 'shared result');
  assert.equal(archived, 1);
  for (const cause of ['cancel', 'manual', 'temporary']) {
    const started = new Promise<void>(resolve => { onBatch = resolve; });
    const id = parent.nextId;
    const pending = run(cause);
    await started;
    const deadline = Date.now() + 4000;
    while ((await manager.state(workspace)).title !== 'first step' && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal((await manager.state(workspace)).title, 'first step');
    assert.equal((await other.request('tools/call', { name: 'browser_tabs', arguments: { action: 'new' } })).isError, true);
    if (cause === 'temporary') {
      const frame = (await manager.frame(workspace,null)).frame!;
      const taken = await manager.action(workspace,{kind:'takeover',then:{kind:'scroll',deltaX:0,deltaY:80}},frame);
      assert(taken.autoReturnAt);
      const result = await pending;
      assert.equal(result.content[0].text,'continued');
      assert.equal((await manager.state(workspace)).title,'reviewed');
      continue;
    }
    if (cause === 'cancel') parent.notify('notifications/cancelled', { requestId: id });
    else await manager.action(workspace, { kind: 'mode', mode: 'manual' });
    assert.equal((await pending).isError, true);
    assert.equal((await batchResult).isError, true);
    assert.equal((await manager.state(workspace)).title, 'first step');
    if (cause === 'manual') {
      assert.equal((await run('blocked')).isError, true);
      assert.equal((await manager.state(workspace)).mode, 'manual');
      const resume = (bridge = parent) => bridge.request('tools/call', { name: 'browser_resume' });
      assert.equal((await resume()).isError, true);
      entries.push({ item: { type: 'user_message', text: '好了，继续' }, timestamp: new Date().toISOString() });
      assert.equal((await resume(other)).isError, true);
      assert.equal((await parent.request('tools/call', { name: 'browser_resume', arguments: { force: true } })).isError, true);
      assert.equal((await manager.state(workspace)).mode, 'manual');
      const resumed = await resume();
      assert(!resumed.isError, JSON.stringify(resumed));
      assert.equal((await manager.state(workspace)).mode, 'agent');
      const snapshot = await parent.request('tools/call', {name:'browser_snapshot', arguments:{}});
      assert(!snapshot.isError, JSON.stringify(snapshot).slice(0, 300));
    }
    assert.equal((await parent.request('tools/call', {name:'browser_evaluate', arguments:{function:'() => { document.title="ready"; }'}})).isError, undefined);
  }
  assert.equal(launched, 4);
  assert.equal(archived, 4);
});

test('browser_task wait, resume and cancel keep a single launch and reject stale handles', { timeout: 20000 }, async t => {
  const dataRoot = await mkdtemp(path.join(tmpdir(), 'live-browser-wait-'));
  const manager = new TestBrowserManager({ dataRoot, engine: 'system-chrome', budgets: { taskWaitMs: 150 } });
  const ws = 'ws-wait';
  await manager.ensureStartedForAgent(ws);
  let launches = 0, archived = 0;
  let finish!: () => void;
  const create = async ({ config }: { config: { mcpServers: { live_browser: { env: Record<string, string> } } } }) => {
    launches++;
    return {
      run: () => new Promise(resolve => {
        const worker = config.mcpServers.live_browser.env.PASEO_LIVE_BROWSER_WORKER;
        manager.tasks.observe(ws, worker, 'browser_snapshot', { content: [] });
        finish = () => resolve({ status: 'idle', lastMessage: 'completed once' });
      }),
      archive: async () => { archived++; },
    };
  };
  const paseo = {
    agents: { ref: (id: string) => ({ id }) },
    workspaces: { ref: () => ({ agents: { create } }) },
    config: { get: async () => ({ config: { agentProfiles: [{ id: 'browser', provider: 'codex', model: 'test' }] } }) },
  } as unknown as PluginHandlerContext['paseo'];
  const bridge = connectBridge(manager.bridgePath, [manager.metadataPath(ws), '--lazy'], {
    PASEO_LIVE_BROWSER_DELEGATE: manager.tasks.bind(paseo, 'parent', ws),
  });
  t.after(async () => {
    await bridge.close();
    await manager.close();
    await rm(dataRoot, {recursive: true, force: true});
  });
  await bridge.request('initialize', { protocolVersion: '2024-11-05', capabilities: {} });
  bridge.notify('notifications/initialized');
  const call = (args: Record<string, unknown>) => bridge.request('tools/call', {name:'browser_task', arguments:args});
  const first = JSON.parse((await call({task:'verify once'})).content[0].text);
  assert.equal(first.status, 'running');
  assert.ok(first.taskId);
  assert.equal((await call({task:'duplicate'})).isError, true);
  assert.equal((await call({taskId:'unknown'})).isError, true);
  assert.deepEqual(JSON.parse((await call({taskId:first.taskId})).content[0].text), first);
  assert.equal(launches, 1);
  finish();
  assert.equal((await call({taskId:first.taskId})).content[0].text, 'completed once');
  assert.equal((await call({taskId:first.taskId})).isError, true);
  assert.equal(archived, 1);
  const second = JSON.parse((await call({task:'stop this one'})).content[0].text);
  assert.notEqual(second.taskId, first.taskId);
  assert.equal((await call({taskId:second.taskId,cancel:true})).isError, true);
  const deadline = Date.now() + 3000;
  while (manager.tasks.busy(ws) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(launches, 2);
  assert.equal(archived, 2);
  assert.equal(manager.tasks.busy(ws), false);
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
      assert.equal(init.serverInfo.name, 'live-browser');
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

      // Verify default profile file is encrypted at rest (no plaintext cookie leak) and legacy shared-state.json is not double-written
      const savedText = await readFile(saved.path, 'utf8');
      const savedRaw = JSON.parse(savedText);
      assert.equal(savedRaw.encrypted, true);
      assert.equal(savedRaw.alg, 'aes-256-gcm');
      assert.ok(!savedText.includes('ok123'));
      await assert.rejects(() => readFile(manager.sharedStatePath, 'utf8'));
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

test('host-level shared default profile auto-syncs across workspaces and supports browser_profile switching', async () => {
  const dataRoot = await mkdtemp(path.join(tmpdir(), 'sb-host-profiles-'));
  const site = createServer((req, res) => {
    if (req.url === '/login') {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'set-cookie': 'session_user=zhengzifu; Path=/',
      });
      res.end('<!doctype html><title>Logged In</title><script>localStorage.setItem("token","abc123")</script>');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><title>Check</title><pre id="cookie">${req.headers.cookie || ''}</pre><script>document.title=localStorage.getItem("token")||"none"</script>`);
  });
  await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));
  const addr = site.address();
  assert(addr && typeof addr !== 'string');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const manager = new TestBrowserManager({ dataRoot, homeUrl: '' });
  try {
    // 1. Workspace A starts with default host-shared profile, logs in during manual mode, then hands back to agent.
    await manager.start('ws-a');
    await manager.action('ws-a', { kind: 'navigate', url: `${baseUrl}/login` });
    await manager.action('ws-a', { kind: 'mode', mode: 'agent' });

    const listedA = await manager.manageProfile('ws-a', { action: 'list' }, 'agent');
    assert.equal(listedA.activeProfile, 'default');
    const defaultInfo = (listedA.profiles as any[]).find((p) => p.name === 'default');
    assert.ok(defaultInfo && defaultInfo.cookieCount >= 1, 'default profile should auto-save cookies');

    // 2. Workspace B starts fresh and automatically inherits the default profile cookies + localStorage.
    await manager.start('ws-b');
    await manager.action('ws-b', { kind: 'navigate', url: `${baseUrl}/check` });
    const readB = await manager.read('ws-b', { mode: 'visible', maxChars: 1000 });
    assert.match(readB.content, /session_user=zhengzifu/);

    // 3. Agent switches ws-b to a fresh named profile "clean" -> cookies cleared; switching back restores "default".
    await manager.action('ws-b', { kind: 'mode', mode: 'agent' });
    const swClean = await manager.manageProfile('ws-b', { action: 'switch', name: 'clean' }, 'agent');
    assert.equal(swClean.activeProfile, 'clean');
    assert.equal(swClean.previousProfile, 'default');
    await manager.action('ws-b', { kind: 'mode', mode: 'manual' });
    await manager.action('ws-b', { kind: 'navigate', url: `${baseUrl}/check` });
    const readClean = await manager.read('ws-b', { mode: 'visible', maxChars: 1000 });
    assert.doesNotMatch(readClean.content, /session_user=zhengzifu/);

    await manager.action('ws-b', { kind: 'mode', mode: 'agent' });
    const swBack = await manager.manageProfile('ws-b', { action: 'switch', name: 'default' }, 'agent');
    assert.equal(swBack.activeProfile, 'default');
    assert.ok((swBack.importedCookies as number) >= 1);
    await manager.action('ws-b', { kind: 'mode', mode: 'manual' });
    await manager.action('ws-b', { kind: 'navigate', url: `${baseUrl}/check` });
    const readBack = await manager.read('ws-b', { mode: 'visible', maxChars: 1000 });
    assert.match(readBack.content, /session_user=zhengzifu/);

    // 4. Delete unused "clean" profile succeeds; built-in "default" cannot be deleted.
    await manager.action('ws-b', { kind: 'mode', mode: 'agent' });
    const delClean = await manager.manageProfile('ws-b', { action: 'delete', name: 'clean' }, 'agent');
    assert.equal(delClean.deletedProfile, 'clean');
    await assert.rejects(() => manager.manageProfile('ws-b', { action: 'delete', name: 'default' }, 'agent'));

    // 5. .profiles directory is never misclassified as an orphan workspace.
    const orphans = await manager.listOrphans(['ws-a', 'ws-b']);
    assert.equal(orphans.some((o) => o.workspaceId.includes('profiles')), false);
  } finally {
    await manager.close();
    site.closeAllConnections();
    await new Promise<void>((resolve) => site.close(() => resolve()));
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('profile encryption at rest, diff logout sync, fork snapshot, and auto-reload', async () => {
  const dataRoot = await mkdtemp(path.join(tmpdir(), 'sb-profile-v2-'));
  const site = createServer((req, res) => {
    if (req.url === '/login') {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'set-cookie': 'auth_sid=secret_val_999; Path=/',
      });
      res.end('<!doctype html><title>Logged In</title><h1>OK</h1>');
      return;
    }
    if (req.url === '/logout') {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'set-cookie': 'auth_sid=; Path=/; Max-Age=0',
      });
      res.end('<!doctype html><title>Logged Out</title><h1>Bye</h1>');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><title>Check</title><pre>${req.headers.cookie || 'NO_COOKIE'}</pre>`);
  });
  await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));
  const addr = site.address();
  assert(addr && typeof addr !== 'string');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const manager = new TestBrowserManager({ dataRoot, homeUrl: '' });
  try {
    // 1. Login on ws-a -> persisted natively in shared profile (no automatic default.json bloat); explicit export stays encrypted.
    await manager.start('ws-a');
    await manager.action('ws-a', { kind: 'navigate', url: `${baseUrl}/login` });
    await manager.action('ws-a', { kind: 'mode', mode: 'agent' });
    const exported = await manager.saveSharedState('ws-a');
    const rawOnDisk = await readFile(exported.path, 'utf8');
    const parsedDisk = JSON.parse(rawOnDisk);
    assert.equal(parsedDisk.encrypted, true);
    assert.equal(parsedDisk.alg, 'aes-256-gcm');
    assert.ok(!rawOnDisk.includes('secret_val_999'), 'plaintext cookie must not appear on disk');

    const stateBefore = await manager.state('ws-a');
    assert.equal(stateBefore.profileName, 'default');
    assert.equal(stateBefore.forkedFrom, null);

    // 2. Fork a disposable read-only snapshot on ws-b -> inherits login, auto-reloads, logout does NOT pollute default.
    await manager.start('ws-b');
    await manager.action('ws-b', { kind: 'navigate', url: `${baseUrl}/check` });
    await manager.action('ws-b', { kind: 'mode', mode: 'agent' });
    const forked = await manager.manageProfile('ws-b', { action: 'fork', name: 'default', reload: true }, 'agent');
    assert.equal(forked.activeProfile, 'isolated');
    assert.equal(forked.forkedFrom, 'default');
    assert.equal(forked.reloaded, true);
    assert.equal((await manager.state('ws-b')).forkedFrom, 'default');

    await manager.action('ws-b', { kind: 'mode', mode: 'manual' });
    await manager.action('ws-b', { kind: 'navigate', url: `${baseUrl}/logout` });
    await manager.action('ws-b', { kind: 'navigate', url: `${baseUrl}/check` });
    const readBForked = await manager.read('ws-b', { mode: 'visible', maxChars: 1000 });
    assert.doesNotMatch(readBForked.content, /secret_val_999/);
    // ws-a on default must still be logged in because fork never wrote back!
    await manager.action('ws-a', { kind: 'mode', mode: 'manual' });
    await manager.action('ws-a', { kind: 'navigate', url: `${baseUrl}/check` });
    const readAStillIn = await manager.read('ws-a', { mode: 'visible', maxChars: 1000 });
    assert.match(readAStillIn.content, /secret_val_999/);
    await manager.action('ws-b', { kind: 'mode', mode: 'agent' });
    // Switching ws-b back to default must still have the intact cookie because fork never wrote back!
    const restored = await manager.manageProfile('ws-b', { action: 'switch', name: 'default', reload: true }, 'agent');
    assert.equal(restored.activeProfile, 'default');
    assert.equal(restored.forkedFrom, null);
    assert.ok((restored.importedCookies as number) >= 1);
    const readBRestored = await manager.read('ws-b', { mode: 'visible', maxChars: 1000 });
    assert.match(readBRestored.content, /secret_val_999/);

    // 3. Explicit logout on ws-a (bound to default) propagates via visitedHosts diff so new ws-c does not resurrect old cookie.
    await manager.action('ws-a', { kind: 'mode', mode: 'manual' });
    await manager.action('ws-a', { kind: 'navigate', url: `${baseUrl}/logout` });
    await manager.action('ws-a', { kind: 'mode', mode: 'agent' });

    await manager.start('ws-c');
    await manager.action('ws-c', { kind: 'navigate', url: `${baseUrl}/check` });
    const readC = await manager.read('ws-c', { mode: 'visible', maxChars: 1000 });
    assert.doesNotMatch(readC.content, /secret_val_999/);
  } finally {
    await manager.close();
    site.closeAllConnections();
    await new Promise<void>((resolve) => site.close(() => resolve()));
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('browser_downloads manages workspace downloads safely and IndexedDB restores across workspaces', async () => {
  const dataRoot = await mkdtemp(path.join(tmpdir(), 'sb-v3-dl-idb-'));
  const workDir = await mkdtemp(path.join(tmpdir(), 'sb-v3-work-'));
  const site = createServer((req, res) => {
    if (req.url === '/write-idb') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><title>WriteIDB</title><script>
        const r = indexedDB.open('auth_db', 1);
        r.onupgradeneeded = () => { r.result.createObjectStore('tokens', { keyPath: 'id' }); };
        r.onsuccess = () => {
          const db = r.result;
          const tx = db.transaction('tokens', 'readwrite');
          tx.objectStore('tokens').put({ id: 'main', token: 'idb_secret_42' });
          tx.oncomplete = () => { document.title = 'IDB_WRITTEN'; db.close(); };
        };
      </script>`);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><title>ReadIDB</title><pre id="out">PENDING</pre><script>
      setTimeout(() => {
        const r = indexedDB.open('auth_db', 1);
        r.onupgradeneeded = () => { if (!r.result.objectStoreNames.contains('tokens')) r.result.createObjectStore('tokens', { keyPath: 'id' }); };
        r.onsuccess = () => {
          const db = r.result;
          const tx = db.transaction('tokens', 'readonly');
          const g = tx.objectStore('tokens').get('main');
          g.onsuccess = () => { document.getElementById('out').textContent = g.result ? g.result.token : 'EMPTY'; db.close(); };
        };
      }, 150);
    </script>`);
  });
  await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));
  const addr = site.address();
  assert(addr && typeof addr !== 'string');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const manager = new TestBrowserManager({ dataRoot, homeUrl: '' });
  try {
    // 1. Test browser_downloads list / copy_to_workspace / traversal guard / clear
    manager.setWorkspaceDirectory('dl-ws', workDir);
    await manager.start('dl-ws');
    const dlDir = manager.downloadsDir('dl-ws');
    await writeFile(path.join(dlDir, 'report.csv'), 'col1,col2\n1,2\n');
    const listed = await manager.manageDownloads('dl-ws', { action: 'list' }, 'agent');
    assert.equal((listed.items as any[]).length, 1);
    assert.equal((listed.items as any[])[0].filename, 'report.csv');

    const copied = await manager.manageDownloads('dl-ws', { action: 'copy_to_workspace', filename: 'report.csv' }, 'agent');
    assert.equal(copied.ok, true);
    assert.equal(await readFile(path.join(workDir, 'downloads', 'report.csv'), 'utf8'), 'col1,col2\n1,2\n');

    await assert.rejects(() => manager.manageDownloads('dl-ws', { action: 'copy_to_workspace', filename: 'report.csv', destRelativePath: '../../escape.csv' }, 'agent'));
    // A linked folder inside the workspace that leads outside it, and a link where the copy would go.
    const outside = await mkdtemp(path.join(tmpdir(), 'lb-dl-outside-'));
    try {
      await symlink(outside, path.join(workDir, 'linked'));
      await assert.rejects(() => manager.manageDownloads('dl-ws', { action: 'copy_to_workspace', filename: 'report.csv', destRelativePath: 'linked/escape.csv' }, 'agent'), /escapes workspace/);
      await symlink(path.join(outside, 'target.csv'), path.join(workDir, 'link.csv'));
      await assert.rejects(() => manager.manageDownloads('dl-ws', { action: 'copy_to_workspace', filename: 'report.csv', destRelativePath: 'link.csv' }, 'agent'), /escapes workspace/);
      assert.deepEqual(await readdir(outside), []);
    } finally { await rm(outside, { recursive: true, force: true }); }
    const cleared = await manager.manageDownloads('dl-ws', { action: 'clear' }, 'agent');
    assert.equal(cleared.removed, 1);

    // 2. Test IndexedDB capture on ws-idb-a and replay restore on ws-idb-b
    await manager.start('ws-idb-a');
    await manager.action('ws-idb-a', { kind: 'navigate', url: `${baseUrl}/write-idb` });
    await new Promise((r) => setTimeout(r, 250));
    await manager.action('ws-idb-a', { kind: 'mode', mode: 'agent' });

    await manager.start('ws-idb-b');
    await manager.action('ws-idb-b', { kind: 'navigate', url: `${baseUrl}/read-idb` });
    await new Promise((r) => setTimeout(r, 400));
    const readOut = await manager.read('ws-idb-b', { mode: 'visible', maxChars: 1000 });
    assert.match(readOut.content, /idb_secret_42/);
  } finally {
    await manager.close();
    site.closeAllConnections();
    await new Promise<void>((resolve) => site.close(() => resolve()));
    await rm(dataRoot, { recursive: true, force: true });
    await rm(workDir, { recursive: true, force: true });
  }
});

test('browser_snapshot supports interactiveOnly and filter options in bridge', async () => {
  const dataRoot = await mkdtemp(path.join(tmpdir(), 'sb-v3-snap-'));
  const workDir = await mkdtemp(path.join(tmpdir(), 'sb-v3-snap-work-'));
  const manager = new TestBrowserManager({ dataRoot, homeUrl: '' });
  const site = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><title>Admin</title><div><div><span>Noise paragraph 1</span><span>Noise paragraph 2</span></div><button>Publish Release</button><button>Cancel Draft</button></div>');
  });
  await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));
  const addr = site.address();
  assert(addr && typeof addr !== 'string');
  const url = `http://127.0.0.1:${addr.port}/`;
  try {
    manager.setWorkspaceDirectory('snap-ws', workDir);
    await manager.start('snap-ws');
    await manager.action('snap-ws', { kind: 'navigate', url });
    await manager.action('snap-ws', { kind: 'mode', mode: 'agent' });
    const bridge = connectBridge(manager.bridgePath, [manager.metadataPath('snap-ws')]);
    try {
      await bridge.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
      bridge.notify('notifications/initialized', {});
      const filtered = await bridge.request('tools/call', { name: 'browser_snapshot', arguments: { interactiveOnly: true, filter: 'Publish' } });
      const textOut = filtered.content?.[0]?.text ?? '';
      assert.match(textOut, /filtered snapshot:/);
      assert.match(textOut, /Publish Release/);
      assert.doesNotMatch(textOut, /Cancel Draft/);
      assert.doesNotMatch(textOut, /Noise paragraph/);
    } finally {
      await bridge.close();
    }
  } finally {
    await manager.close();
    site.closeAllConnections();
    await new Promise<void>((resolve) => site.close(() => resolve()));
    await rm(dataRoot, { recursive: true, force: true });
    await rm(workDir, { recursive: true, force: true });
  }
});

test('lazy static catalog aligns with Playwright MCP 0.0.82, normalizes legacy args, supports browser_find in batch, and reaps idle MCP child', { timeout: 60_000 }, async () => {
  const dataRoot = await mkdtemp(path.join(tmpdir(), 'sb-p1-compat-'));
  const workDir = await mkdtemp(path.join(tmpdir(), 'sb-p1-compat-work-'));
  const manager = new TestBrowserManager({ dataRoot, homeUrl: '' });
  const site = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><title>Compat</title><button id="pub" onclick="document.title=\'Clicked\'">Publish Release</button><p>Noise</p>');
  });
  await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));
  const addr = site.address();
  assert(addr && typeof addr !== 'string');
  const url = `http://127.0.0.1:${addr.port}/`;
  try {
    await manager.prepareBridge();
    manager.setWorkspaceDirectory('compat-ws', workDir);
    const childProc = spawn(
      process.execPath,
      [manager.bridgePath, manager.metadataPath('compat-ws'), '--lazy', '--workspace', 'compat-ws', '--cwd', workDir],
      { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, PASEO_LIVE_BROWSER_MCP_IDLE_MS: '600' } },
    );
    const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
    let nextId = 1;
    createInterface({ input: childProc.stdout }).on('line', (line) => {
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
      childProc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
    try {
      await request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
      childProc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n');

      // 1. Lazy static catalog matches 0.0.82 schemas without booting Chrome
      const listed = await request('tools/list', {});
      const byName = new Map<string, any>(listed.tools.map((t: any) => [t.name, t]));
      assert.deepEqual(byName.get('browser_click')?.inputSchema?.required, ['target']);
      assert.ok(byName.get('browser_find')?.inputSchema?.properties?.text);
      assert.ok(byName.get('browser_find')?.inputSchema?.properties?.regex);
      assert.equal(byName.get('browser_find')?.inputSchema?.properties?.query, undefined);
      assert.ok(byName.get('browser_snapshot')?.inputSchema?.properties?.interactiveOnly);
      assert.ok(byName.get('browser_snapshot')?.inputSchema?.properties?.filter);
      assert.deepEqual(byName.get('browser_take_screenshot')?.inputSchema?.required, ['scale']);
      assert.deepEqual(byName.get('browser_console_messages')?.inputSchema?.required, ['level']);
      assert.deepEqual(byName.get('browser_network_requests')?.inputSchema?.required, ['static']);

      // 2. Compat mapping: legacy query on browser_find & browser_find inside browser_batch + filtered finalSnapshot
      const navRes = await request('tools/call', { name: 'browser_navigate', arguments: { url } });
      assert.notEqual(navRes.isError, true);
      const findLegacy = await request('tools/call', { name: 'browser_find', arguments: { query: 'Publish Release' } });
      assert.notEqual(findLegacy.isError, true, JSON.stringify(findLegacy));
      assert.match(findLegacy.content?.[0]?.text ?? '', /Publish Release/);

      const batchRes = await request('tools/call', {
        name: 'browser_batch',
        arguments: {
          steps: [
            { tool: 'browser_find', arguments: { text: 'Publish Release' } },
            { tool: 'browser_click', arguments: { ref: '#pub', element: 'Publish button' } },
          ],
          finalSnapshot: { interactiveOnly: true, filter: 'Publish' },
        },
      });
      assert.notEqual(batchRes.isError, true, JSON.stringify(batchRes));
      const parsed = JSON.parse(batchRes.content?.[0]?.text ?? '{}');
      assert.equal(parsed.ok, true);
      assert.equal(parsed.completedSteps, 2);
      assert.match(parsed.finalSnapshot ?? '', /filtered snapshot:/);
      assert.match(parsed.finalSnapshot ?? '', /Publish Release/);
      assert.doesNotMatch(parsed.finalSnapshot ?? '', /Noise/);

      // 3. Idle MCP child gets reaped after 600ms, and next call transparently relaunches and succeeds
      await new Promise((r) => setTimeout(r, 1200));
      const afterReap = await request('tools/call', { name: 'browser_evaluate', arguments: { function: '() => document.title' } });
      assert.notEqual(afterReap.isError, true, JSON.stringify(afterReap));
      assert.match(afterReap.content?.[0]?.text ?? '', /Clicked/);
    } finally {
      if (childProc.exitCode === null) {
        const exited = new Promise<void>((resolve) => childProc.once('exit', () => resolve()));
        childProc.kill('SIGTERM');
        await exited;
      }
    }
  } finally {
    await manager.close();
    site.closeAllConnections();
    await new Promise<void>((resolve) => site.close(() => resolve()));
    await rm(dataRoot, { recursive: true, force: true });
    await rm(workDir, { recursive: true, force: true });
  }
});

test('batch observations, exact role clicks and compact tabs work through a lazy then live MCP catalog', { timeout: 60000 }, async () => {
  const dataRoot = await mkdtemp(path.join(tmpdir(), 'live-browser-batch-'));
  const manager = new TestBrowserManager({ dataRoot, homeUrl: '' });
  const ws = 'batch';
  try {
    await manager.prepareBridge();
    const bridge = connectBridge(manager.bridgePath, [manager.metadataPath(ws), '--lazy', '--workspace', ws]);
    const call = (name: string, args: Record<string, unknown>) => bridge.request('tools/call', { name, arguments: args });
    const checked = async (name: string, args: Record<string, unknown>) => {
      const result = await call(name, args);
      assert(!result.isError, result.content[0].text);
      return result;
    };
    const catalog = async () => {
      const { tools } = await bridge.request('tools/list');
      const props = (name: string) => tools.find((tool: any) => tool.name === name).inputSchema.properties;
      const batch = props('browser_batch');
      assert.equal(batch.returnLastScreenshot.default, false);
      assert.equal(batch.output.default, 'compact');
      assert.equal(props('browser_tabs').output.default, 'compact');
      assert.deepEqual(props('browser_click').target.anyOf[1].required, ['role', 'name']);
      const allowed = batch.steps.items.properties.tool.enum;
      for (const name of ['browser_read_page', 'browser_resize', 'browser_emulate_media']) assert(allowed.includes(name));
      assert(!allowed.includes('browser_tabs'));
      return batch;
    };
    try {
      await bridge.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'batch', version: '1' } });
      bridge.notify('notifications/initialized');
      const lazy = await catalog();
      const name = 'Save "now" >> 明确';
      const target = { role: 'button', name };
      const html = '<button id="save">Save "now" &gt;&gt; 明确</button><button>Save "now" &gt;&gt; 明确 later</button>' +
        '<main>Ready</main><button>Duplicate</button><button>Duplicate</button>';
      await checked('browser_evaluate', { function: '() => { document.body.innerHTML = ' + JSON.stringify(html) +
        '; document.querySelector("#save").onclick = () => setTimeout(() => document.querySelector("main").innerText = "Saved", 50); }' });
      assert.deepEqual(await catalog(), lazy);
      const step = (tool: string, args: Record<string, unknown> = {}) => ({ tool, arguments: args });
      const shot = step('browser_take_screenshot', { type: 'png', scale: 'css' });
      const result = await checked('browser_batch', {
        steps: [
          step('browser_resize', { width: 480, height: 640 }), shot,
          step('browser_click', { target }), step('browser_wait_for', { text: 'Saved' }),
          step('browser_read_page', { mode: 'visible', selector: 'main' }),
          step('browser_emulate_media', { colorScheme: 'dark' }),
          step('browser_resize', { width: 390, height: 680 }),
          step('browser_evaluate', { function: '() => ({dark: matchMedia("(prefers-color-scheme: dark)").matches, width: innerWidth})' }),
          shot, step('browser_emulate_media', { colorScheme: null }),
        ],
        finalSnapshot: { interactiveOnly: true, filter: 'Duplicate' }, returnLastScreenshot: true,
      });
      assert.equal(result.content.length, 2);
      assert.equal(result.content[1].type, 'image');
      assert.equal(result.content[1].mimeType, 'image/png');
      const png = Buffer.from(result.content[1].data, 'base64');
      assert.equal(png.readUInt32BE(16), 390, 'last screenshot, not the first');
      assert.equal(png.readUInt32BE(20), 680);
      const batch = JSON.parse(result.content[0].text);
      assert.equal(batch.completedSteps, 10);
      assert.equal(batch.steps[0].output, undefined);
      assert.match(batch.steps[1].output, /\.png/);
      assert.equal(JSON.parse(batch.steps[4].output).content, 'Saved');
      assert.match(batch.steps[7].output, /"dark":\s*true/);
      assert.match(batch.steps[7].output, /390/);
      assert.doesNotMatch(result.content[0].text, /Ran Playwright code/);
      assert.match(batch.finalSnapshot, /Duplicate/);
      assert.doesNotMatch(batch.finalSnapshot, /Save/);
      const tabs = JSON.parse((await checked('browser_tabs', { action: 'list' })).content[0].text);
      assert.equal(tabs.tabs[0].id, tabs.session.activeTabId);
      assert.equal(tabs.tabs[0].index, 0);
      assert.equal(tabs.session.width, 390);
      assert.equal(tabs.session.url, tabs.tabs[0].url);
      assert.equal(tabs.session.activity, undefined);
      const full = JSON.parse((await checked('browser_tabs', { action: 'list', output: 'full' })).content[0].text);
      assert(Array.isArray(full.session.activity));
      assert.deepEqual(full.tabs, tabs.tabs);
      const longRead = await checked('browser_batch', { steps: [
        step('browser_evaluate', { function: '() => { document.querySelector("main").innerText = "x".repeat(5000); }' }),
        step('browser_read_page', { mode: 'visible', selector: 'main', maxChars: 4500 }),
      ] });
      const article = JSON.parse(JSON.parse(longRead.content[0].text).steps[1].output);
      assert.equal(article.content.length, 4500);
      assert.equal(article.truncated, true);
      const verbose = await checked('browser_batch', { steps: [step('browser_click', { target }), shot], output: 'full' });
      assert.match(JSON.parse(verbose.content[0].text).steps[0].output, /Ran Playwright code/);
      assert.equal(verbose.content.length, 1, 'no unsolicited image');
      await checked('browser_click', { target });
      const duplicate = step('browser_click', { target: { role: 'button', name: 'Duplicate' } });
      const failed = await call('browser_batch', { steps: [duplicate, shot], returnLastScreenshot: true });
      assert(failed.isError);
      const stopped = JSON.parse(failed.content[0].text);
      assert.equal(stopped.completedSteps, 1);
      assert.equal(stopped.steps[0].ok, false);
      assert.match(stopped.steps[0].output, /strict mode|resolved to 2/i);
      assert.equal(failed.content.length, 1);
      const absent = await call('browser_click', { target: { role: 'button', name: 'Save' } });
      assert(absent.isError, 'a partial name cannot click the wrong control');
      const invalid = await call('browser_batch', { steps: [step('browser_evaluate', { function: '() => document.title = "bad"' }),
        step('browser_take_screenshot', { filename: 'named.png' })], returnLastScreenshot: true });
      assert(invalid.isError);
      assert.match(invalid.content[0].text, /filename/);
      assert.notEqual((await manager.state(ws)).title, 'bad');
      const continued = await call('browser_batch', { steps: [step('browser_read_page', { tabId: 'missing' }), shot],
        stopOnError: false, returnLastScreenshot: true });
      assert(continued.isError);
      assert.equal(JSON.parse(continued.content[0].text).steps[1].ok, true);
      assert.equal(continued.content[1].type, 'image');
    } finally { await bridge.close(); }
  } finally {
    await manager.close();
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('a manual takeover during a batch cancels later actions even after control returns', { timeout: 30000 }, async () => {
  const dataRoot = await mkdtemp(path.join(tmpdir(), 'live-browser-batch-handoff-'));
  const manager = new TestBrowserManager({ dataRoot, homeUrl: '' });
  const ws = 'batch-handoff';
  try {
    await manager.start(ws);
    await manager.action(ws, { kind: 'mode', mode: 'agent' });
    const bridge = connectBridge(manager.bridgePath, [manager.metadataPath(ws)]);
    try {
      await bridge.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
      bridge.notify('notifications/initialized');
      const pending = bridge.request('tools/call', { name: 'browser_batch', arguments: {
        steps: [
          { tool: 'browser_evaluate', arguments: { function: '() => document.title = "first"' }, delayMs: 1200 },
          { tool: 'browser_evaluate', arguments: { function: '() => document.title = "second"' } },
        ], stopOnError: false, finalSnapshot: true,
      } });
      const deadline = Date.now() + 12000;
      while ((await manager.state(ws)).title !== 'first') {
        assert(Date.now() < deadline, 'first step did not run');
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      await manager.action(ws, { kind: 'mode', mode: 'manual' });
      await manager.action(ws, { kind: 'mode', mode: 'agent' });
      const result = await pending;
      assert(result.isError);
      assert.match(result.content[0].text, /接管|手动|taken control/);
      const state = await manager.state(ws);
      assert.equal(state.title, 'first');
      assert.equal(state.agentBusy, false);
      assert.equal(state.activity?.find(item => item.actionId === 'activity.batch')?.status, 'failed');
    } finally { await bridge.close(); }
  } finally {
    await manager.close();
    await rm(dataRoot, { recursive: true, force: true });
  }
});
