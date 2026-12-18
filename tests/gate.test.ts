import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstat, mkdir, mkdtemp, readlink, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { BrowserManager } from '../server/browser-manager';
import { ControlGate, controlSocketPath } from '../server/gate';
import { adoptLegacyData } from '../server/runtime';
import { gatePost } from './gate-client';

const temporary = async (t: { after: (fn: () => unknown) => void }, prefix: string) => {
  const root = await mkdtemp(path.join(tmpdir(), prefix));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
};

test('two daemons keep separate control sockets and bridge scripts; one data directory has one owner', async t => {
  const root = await temporary(t, 'lb-gate-');
  const a = new BrowserManager({ dataRoot: path.join(root, 'a') }), b = new BrowserManager({ dataRoot: path.join(root, 'b') });
  t.after(() => Promise.all([a.close(), b.close()]));
  await a.prepareBridge(); await b.prepareBridge();
  assert.notEqual(a.socketPath, b.socketPath);
  for (const manager of [a, b]) {
    assert.equal(((await lstat(manager.socketPath)).mode & 0o777), 0o600);
    assert.equal((await gatePost(manager.socketPath, 'mcp/tools', {})).status, 200);
  }
  // A second instance on the same data directory is refused while the first answers, instead of taking its place.
  const intruder = new BrowserManager({ dataRoot: path.join(root, 'a') });
  t.after(() => intruder.close());
  await assert.rejects(intruder.prepareBridge(), /already serves/);
  assert.equal((await gatePost(a.socketPath, 'mcp/tools', {})).status, 200, 'the first owner keeps serving');
  // Closing removes the socket; the next instance takes the directory over.
  await a.close();
  await assert.rejects(lstat(a.socketPath), { code: 'ENOENT' });
  await intruder.prepareBridge();
  assert.equal((await gatePost(intruder.socketPath, 'mcp/tools', {})).status, 200);
});

test('a socket file left by an instance that died is taken over', async t => {
  const root = await temporary(t, 'lb-gate-stale-');
  const socketPath = controlSocketPath(root);
  // A process that listens and is then killed leaves its socket file behind.
  const child = spawn(process.execPath, ['-e', `require('node:net').createServer().listen(${JSON.stringify(socketPath)},()=>console.log('ready'))`], { stdio: ['ignore', 'pipe', 'inherit'] });
  await once(createInterface({ input: child.stdout! }), 'line');
  child.kill('SIGKILL'); await once(child, 'exit');
  assert.ok((await lstat(socketPath)).isSocket(), 'the stale socket file is still there');
  const gate = new ControlGate(socketPath);
  t.after(() => gate.close());
  await gate.start((_request, response) => { response.writeHead(200); response.end('{"ok":true}'); });
  assert.deepEqual((await gatePost(socketPath, 'x', {})).body, { ok: true });
});

test('a bridge whose plugin is not running says so', { timeout: 30_000 }, async t => {
  const root = await temporary(t, 'lb-gate-bridge-');
  const manager = new BrowserManager({ dataRoot: root });
  await manager.prepareBridge(); await manager.close();
  await mkdir(path.join(root, 'ws'));
  const bridge = spawn(process.execPath, [manager.bridgePath, path.join(root, 'ws', 'session.json'), '--lazy', '--workspace', 'ws'], { stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(async () => { if (bridge.exitCode === null) { bridge.stdin.end(); await once(bridge, 'exit'); } });
  const replies = createInterface({ input: bridge.stdout });
  const ask = (id: number, method: string, params: unknown) => new Promise<any>(resolve => {
    const listener = (line: string) => { const message = JSON.parse(line); if (message.id === id) { replies.off('line', listener); resolve(message); } };
    replies.on('line', listener);
    bridge.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  await ask(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  const call = await ask(2, 'tools/call', { name: 'browser_snapshot', arguments: {} });
  const text = JSON.stringify(call);
  assert.match(text, /paseo plugin reload live-browser/);
  assert.doesNotMatch(text, /fetch failed/);
});

test('the shared data of earlier versions moves to the first daemon that starts without its own, unless an older version still serves it', async t => {
  const root = await temporary(t, 'lb-gate-legacy-');
  const runtimeRoot = path.join(root, 'runtime'), legacy = path.join(runtimeRoot, 'visual');
  await mkdir(path.join(legacy, '.profiles', 'default'), { recursive: true });
  await writeFile(path.join(legacy, '.profiles', 'default', 'Cookies'), 'cookies');
  // An older version still running: its gate.json names a live process (this one).
  await writeFile(path.join(legacy, 'gate.json'), JSON.stringify({ endpoint: 'http://127.0.0.1:1', token: 'x', pid: process.pid }));
  const dataRoot = path.join(root, 'home', 'plugin-data', 'live-browser', 'browser');
  assert.equal(await adoptLegacyData(runtimeRoot, dataRoot), false);
  // Once it has exited, the directory moves and the old path leads to the new one.
  await writeFile(path.join(legacy, 'gate.json'), JSON.stringify({ endpoint: 'http://127.0.0.1:1', token: 'x', pid: 2 ** 22 + 1 }));
  assert.equal(await adoptLegacyData(runtimeRoot, dataRoot), true);
  assert.equal(await readFile(path.join(dataRoot, '.profiles', 'default', 'Cookies'), 'utf8'), 'cookies');
  assert.equal(await readlink(legacy), dataRoot);
  await assert.rejects(lstat(path.join(dataRoot, 'gate.json')), { code: 'ENOENT' });
  // A second daemon finds no directory left to adopt and starts with its own.
  assert.equal(await adoptLegacyData(runtimeRoot, path.join(root, 'other-home', 'browser')), false);
});

test('a bridge started through the old linked data path still recognizes the running browser', { timeout: 60_000 }, async t => {
  const root = await temporary(t, 'lb-gate-link-');
  const runtimeRoot = path.join(root, 'runtime'), dataRoot = path.join(root, 'home', 'browser');
  await mkdir(path.join(runtimeRoot, 'visual'), { recursive: true });
  assert.equal(await adoptLegacyData(runtimeRoot, dataRoot), true);
  // t.after hooks run in registration order, after the directory removal: stop Chromium and the bridge here.
  const manager = new BrowserManager({ dataRoot });
  const legacy = path.join(runtimeRoot, 'visual');
  let bridge: ReturnType<typeof spawn> | undefined;
  try {
    await manager.start('ws');
    bridge = spawn(process.execPath, [path.join(legacy, 'mcp-bridge.mjs'), path.join(legacy, 'ws', 'session.json'), '--lazy', '--workspace', 'ws'], { stdio: ['pipe', 'pipe', 'inherit'] });
    const replies = createInterface({ input: bridge.stdout! });
    const ask = (id: number, method: string, params: unknown) => new Promise<any>(resolve => {
      const listener = (line: string) => { const message = JSON.parse(line); if (message.id === id) { replies.off('line', listener); resolve(message); } };
      replies.on('line', listener);
      bridge!.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
    await ask(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    const call = await ask(2, 'tools/call', { name: 'browser_diagnostics', arguments: {} });
    assert.notEqual(call.result?.isError, true, JSON.stringify(call).slice(0, 400));
  } finally {
    if (bridge && bridge.exitCode === null) { bridge.stdin!.end(); await once(bridge, 'exit'); }
    await manager.close();
  }
});
