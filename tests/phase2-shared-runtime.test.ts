import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { TestBrowserManager as BrowserManager } from './manual-action';
import { defaultRuntimeRoot } from '../server/runtime';

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForExit(pid: number) {
  for (let attempt = 0; attempt < 60; attempt++) {
    try { process.kill(pid, 0); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
      throw error;
    }
    await pause(50);
  }
  assert.fail(`Process ${pid} did not exit`);
}

function connectBridge(bridgePath: string, metadataPath: string, extraArgs: string[] = []) {
  const child = spawn(process.execPath, [bridgePath, metadataPath, ...extraArgs], { stdio: ['pipe', 'pipe', 'pipe'] });
  let id = 0;
  const pending = new Map<number, (msg: any) => void>();
  createInterface({ input: child.stdout }).on('line', (line) => {
    try {
      const msg = JSON.parse(line);
      if (msg.id !== undefined) {
        pending.get(msg.id)?.(msg);
        pending.delete(msg.id);
      }
    } catch { /* ignore */ }
  });
  const request = (method: string, params: unknown = {}) => new Promise<any>((resolve) => {
    const next = ++id;
    pending.set(next, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: next, method, params }) + '\n');
  });
  const call = async (name: string, args: Record<string, unknown> = {}) => (await request('tools/call', { name, arguments: args })).result;
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.stdin.end();
      const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
      await once(child, 'exit');
      clearTimeout(timer);
    }
  };
  return { child, request, call, stop };
}

test('Phase 2: shared ProfileRuntime shares native cookies/storage across workspaces, isolates tabs on identical URLs, uses in-process MCP without child processes, and keeps Chromium alive until last workspace retires', { timeout: 90_000 }, async (t) => {
  const dataRoot = await mkdtemp(path.join(tmpdir(), 'paseo-phase2-shared-'));
  const site = createServer((req, res) => {
    if (req.url === '/login') {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'set-cookie': 'p2_session=native_cookie_ok; Path=/; HttpOnly',
      });
      res.end('<!doctype html><title>Login</title><script>localStorage.setItem("p2_ls", "native_ls_ok");</script><h1>Logged In</h1>');
      return;
    }
    if (req.url === '/same') {
      const cookie = req.headers.cookie || 'none';
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><title>Same Page</title><main id="out">cookie=${cookie}</main><div id="ls"></div><script>document.getElementById("ls").textContent="ls="+localStorage.getItem("p2_ls");</script>`);
      return;
    }
    if (req.url === '/only-ws1') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><title>Only WS1</title><h1>WS1 Secret Page</h1>');
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));
  const addr = site.address();
  assert(addr && typeof addr !== 'string');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const manager = new BrowserManager({ dataRoot, runtimeRoot: defaultRuntimeRoot(), homeUrl: '' });
  t.after(async () => {
    await manager.close();
    site.closeAllConnections();
    await new Promise<void>((resolve) => site.close(() => resolve()));
    await rm(dataRoot, { recursive: true, force: true });
  });

  await manager.start('ws-1');
  await manager.start('ws-2');

  const meta1 = JSON.parse(await readFile(manager.metadataPath('ws-1'), 'utf8'));
  const meta2 = JSON.parse(await readFile(manager.metadataPath('ws-2'), 'utf8'));
  assert.equal(meta1.mcpMode, 'inprocess');
  assert.equal(meta2.mcpMode, 'inprocess');
  assert.equal(meta1.browserPid, meta2.browserPid, 'ws-1 and ws-2 on default profile must share one Chromium PID');
  assert.equal(meta1.profileDir, meta2.profileDir, 'ws-1 and ws-2 must share the native default profile directory');
  const sharedPid = meta1.browserPid as number;

  // Login on ws-1 -> ws-2 sees HttpOnly cookie and localStorage immediately with zero JSON export/import.
  await manager.action('ws-1', { kind: 'navigate', url: `${baseUrl}/login` });
  await manager.action('ws-1', { kind: 'newTab' });
  await manager.action('ws-1', { kind: 'navigate', url: `${baseUrl}/only-ws1` });
  await manager.action('ws-1', { kind: 'navigate', url: `${baseUrl}/same` });

  // Open identical /same URL on ws-2.
  await manager.action('ws-2', { kind: 'navigate', url: `${baseUrl}/same` });
  await manager.action('ws-1', { kind: 'mode', mode: 'agent' });
  await manager.action('ws-2', { kind: 'mode', mode: 'agent' });

  const b1 = connectBridge(manager.bridgePath, manager.metadataPath('ws-1'), ['--lazy', '--workspace', 'ws-1']);
  const b2 = connectBridge(manager.bridgePath, manager.metadataPath('ws-2'), ['--lazy', '--workspace', 'ws-2']);
  t.after(async () => { await b1.stop(); await b2.stop(); });

  await b1.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test-1', version: '1' } });
  await b2.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test-2', version: '1' } });

  // Both workspaces see native shared cookie + localStorage even on identical URLs.
  const snap2 = await b2.call('browser_snapshot', {});
  const snap2Text = (snap2.content ?? []).map((c: any) => c.text ?? '').join('\n');
  assert.equal(snap2.isError, undefined, snap2Text);
  assert.match(snap2Text, /cookie=p2_session=native_cookie_ok/);
  assert.match(snap2Text, /ls=native_ls_ok/);

  // Per-workspace tab isolation: ws-2 must NOT see ws-1's tabs in browser_tabs list!
  const tabs1 = await b1.call('browser_tabs', { action: 'list' });
  const tabs2 = await b2.call('browser_tabs', { action: 'list' });
  const tabs1Text = (tabs1.content ?? []).map((c: any) => c.text ?? '').join('\n');
  const tabs2Text = (tabs2.content ?? []).map((c: any) => c.text ?? '').join('\n');
  assert.match(tabs1Text, /\/login/);
  assert.match(tabs1Text, /\/same/);
  assert.doesNotMatch(tabs2Text, /\/login/, 'ws-2 must not see ws-1 tabs');
  assert.match(tabs2Text, /\/same/);

  // Retiring ws-1 must keep shared Chromium alive for ws-2; retiring ws-2 exits Chromium.
  await manager.retireWorkspace('ws-1');
  process.kill(sharedPid, 0); // still alive
  const snap2After = await b2.call('browser_snapshot', {});
  assert.equal(snap2After.isError, undefined);
  await manager.retireWorkspace('ws-2');
  await waitForExit(sharedPid);
});

test('Phase 2: per-workspace download routing separates downloads on shared Chromium', { timeout: 60_000 }, async (t) => {
  const dataRoot = await mkdtemp(path.join(tmpdir(), 'paseo-phase2-dl-'));
  const site = createServer((req, res) => {
    if (req.url === '/page-a') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><a id="dl" href="/file-a">Download A</a>');
      return;
    }
    if (req.url === '/page-b') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><a id="dl" href="/file-b">Download B</a>');
      return;
    }
    if (req.url === '/file-a') {
      res.writeHead(200, { 'content-type': 'text/plain', 'content-disposition': 'attachment; filename="alpha.txt"' });
      res.end('alpha-content');
      return;
    }
    if (req.url === '/file-b') {
      res.writeHead(200, { 'content-type': 'text/plain', 'content-disposition': 'attachment; filename="beta.txt"' });
      res.end('beta-content');
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));
  const addr = site.address();
  assert(addr && typeof addr !== 'string');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const manager = new BrowserManager({ dataRoot, runtimeRoot: defaultRuntimeRoot(), homeUrl: '' });
  t.after(async () => {
    await manager.close();
    site.closeAllConnections();
    await new Promise<void>((resolve) => site.close(() => resolve()));
    await rm(dataRoot, { recursive: true, force: true });
  });

  await manager.start('dl-a');
  await manager.start('dl-b');
  await manager.action('dl-a', { kind: 'navigate', url: `${baseUrl}/page-a` });
  await manager.action('dl-b', { kind: 'navigate', url: `${baseUrl}/page-b` });
  await manager.action('dl-a', { kind: 'mode', mode: 'agent' });
  await manager.action('dl-b', { kind: 'mode', mode: 'agent' });

  const ba = connectBridge(manager.bridgePath, manager.metadataPath('dl-a'), ['--lazy', '--workspace', 'dl-a']);
  const bb = connectBridge(manager.bridgePath, manager.metadataPath('dl-b'), ['--lazy', '--workspace', 'dl-b']);
  t.after(async () => { await ba.stop(); await bb.stop(); });

  await ba.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'a', version: '1' } });
  await bb.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'b', version: '1' } });

  const snapA = await ba.call('browser_snapshot', { interactiveOnly: true });
  const refA = ((snapA.content ?? []).map((c: any) => c.text ?? '').join('\n')).match(/\[ref=(e\d+)\]/)?.[1];
  assert(refA, 'expected link ref in page-a');
  await ba.call('browser_click', { ref: refA });

  const snapB = await bb.call('browser_snapshot', { interactiveOnly: true });
  const refB = ((snapB.content ?? []).map((c: any) => c.text ?? '').join('\n')).match(/\[ref=(e\d+)\]/)?.[1];
  assert(refB, 'expected link ref in page-b');
  await bb.call('browser_click', { ref: refB });

  const deadline = Date.now() + 10_000;
  let itemsA: any[] = [];
  let itemsB: any[] = [];
  while (Date.now() < deadline) {
    itemsA = (await manager.manageDownloads('dl-a', { action: 'list' })).items as any[];
    itemsB = (await manager.manageDownloads('dl-b', { action: 'list' })).items as any[];
    if (itemsA.some((i) => i.filename === 'alpha.txt') && itemsB.some((i) => i.filename === 'beta.txt')) break;
    await pause(100);
  }
  assert.deepEqual(itemsA.map((i) => i.filename), ['alpha.txt']);
  assert.deepEqual(itemsB.map((i) => i.filename), ['beta.txt']);
  assert.equal(await readFile(itemsA[0].path, 'utf8'), 'alpha-content');
  assert.equal(await readFile(itemsB[0].path, 'utf8'), 'beta-content');
});

test('Phase 2: /profile-cdp hold starts ProfileRuntime for SSO, keeps it alive across workspace stop, and releases cleanly', { timeout: 60_000 }, async (t) => {
  const dataRoot = await mkdtemp(path.join(tmpdir(), 'paseo-phase2-sso-'));
  const manager = new BrowserManager({ dataRoot, runtimeRoot: defaultRuntimeRoot(), homeUrl: '' });
  t.after(async () => {
    await manager.close();
    await rm(dataRoot, { recursive: true, force: true });
  });

  await manager.prepareBridge();
  const gate = JSON.parse(await readFile(path.join(dataRoot, 'gate.json'), 'utf8')) as { endpoint: string; token: string };

  const acquireRes = await fetch(`${gate.endpoint}/profile-cdp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${gate.token}` },
    body: JSON.stringify({ profileName: 'default', ttlMs: 30_000 }),
  });
  assert.equal(acquireRes.status, 200);
  const acquired = await acquireRes.json() as { ok: boolean; holdId: string; cdpEndpoint: string; wsEndpoint: string; browserPid: number; profileDir: string };
  assert.equal(acquired.ok, true);
  assert.match(acquired.cdpEndpoint, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert(acquired.holdId);
  assert(acquired.browserPid > 1);

  // Inject a persistent cookie over CDP during hold 1 to verify it survives full Chromium exit and restart.
  const { createRequire } = await import('node:module');
  const { chromium } = createRequire(path.join(defaultRuntimeRoot(), 'package.json'))('playwright');
  const cdpBrowser1 = await chromium.connectOverCDP(acquired.wsEndpoint, { timeout: 15_000 });
  await cdpBrowser1.contexts()[0].addCookies([{
    name: 'sso_persist_check',
    value: 'survived_restart',
    domain: 'auth.example.test',
    path: '/',
    expires: Math.floor(Date.now() / 1000) + 3600,
    httpOnly: true,
    secure: true,
  }]);
  await cdpBrowser1.close();

  // Starting and stopping a workspace on default shares the same PID and does NOT stop it while SSO hold is active.
  await manager.start('sso-ws');
  const meta = JSON.parse(await readFile(manager.metadataPath('sso-ws'), 'utf8'));
  assert.equal(meta.browserPid, acquired.browserPid);
  await manager.action('sso-ws', { kind: 'stop' });
  await pause(200);
  process.kill(acquired.browserPid, 0); // still alive because hold is active

  // Releasing the hold stops Chromium cleanly when no workspace remains.
  const releaseRes = await fetch(`${gate.endpoint}/profile-cdp/release`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${gate.token}` },
    body: JSON.stringify({ holdId: acquired.holdId }),
  });
  assert.equal(releaseRes.status, 200);
  await waitForExit(acquired.browserPid);

  // Acquiring a fresh hold after full Chromium exit must still see the persistent cookie!
  const acquireRes2 = await fetch(`${gate.endpoint}/profile-cdp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${gate.token}` },
    body: JSON.stringify({ profileName: 'default' }),
  });
  assert.equal(acquireRes2.status, 200);
  const acquired2 = await acquireRes2.json() as { ok: boolean; holdId: string; wsEndpoint: string; browserPid: number };
  const cdpBrowser2 = await chromium.connectOverCDP(acquired2.wsEndpoint, { timeout: 15_000 });
  const persisted = await cdpBrowser2.contexts()[0].cookies(['https://auth.example.test']);
  await cdpBrowser2.close();
  await fetch(`${gate.endpoint}/profile-cdp/release`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${gate.token}` },
    body: JSON.stringify({ holdId: acquired2.holdId }),
  });
  await waitForExit(acquired2.browserPid);
  assert.equal(persisted.find((c: any) => c.name === 'sso_persist_check')?.value, 'survived_restart');
});
