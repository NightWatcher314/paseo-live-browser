import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { TestBrowserManager as BrowserManager } from './manual-action';
import { defaultRuntimeRoot } from '../server/runtime';
import { gateFetch } from './gate-client';

async function fixtureServer() {
  const server = createServer((req, res) => {
    const pathname = req.url ?? '/';
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(`<!doctype html><title>Page ${pathname}</title><main>${pathname}</main>`);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  assert(address && typeof address !== 'string');
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

test('lazy restore loads saved state as hibernated without launching Chrome until woken', { timeout: 60_000 }, async () => {
  const dataRoot = await mkdtemp(path.join(tmpdir(), 'paseo-lazy-restore-'));
  const site = await fixtureServer();
  let manager = new BrowserManager({ dataRoot, runtimeRoot: defaultRuntimeRoot(), idleTimeoutMs: 0, maxConcurrentBrowsers: 0 });
  try {
    await manager.start('ws-a');
    await manager.action('ws-a', { kind: 'navigate', url: `${site.origin}/alpha` });
    await manager.start('ws-b');
    await manager.action('ws-b', { kind: 'navigate', url: `${site.origin}/beta` });
    await manager.close();

    manager = new BrowserManager({ dataRoot, runtimeRoot: defaultRuntimeRoot(), idleTimeoutMs: 0, maxConcurrentBrowsers: 0 });
    await manager.restore(['ws-a', 'ws-b']);

    const stateA = await manager.state('ws-a');
    const stateB = await manager.state('ws-b');
    assert.equal(stateA.status, 'idle');
    assert.equal(stateA.hibernated, true);
    assert.equal(stateB.status, 'idle');
    assert.equal(stateB.hibernated, true);
    await assert.rejects(access(manager.metadataPath('ws-a')));
    await assert.rejects(access(manager.metadataPath('ws-b')));

    // On-demand wake via Agent /ensure restores saved tabs for ws-a only while ws-b stays hibernated.
    await manager.ensureStartedForAgent('ws-a');
    const wokenA = await manager.state('ws-a');
    assert.equal(wokenA.status, 'running');
    assert.equal(wokenA.hibernated, false);
    assert.equal(wokenA.url, `${site.origin}/alpha`);
    assert.equal((await manager.state('ws-b')).status, 'idle');
    assert.equal((await manager.state('ws-b')).hibernated, true);
  } finally {
    await manager.close();
    await site.close();
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('idle hibernation stops inactive Chrome, preserves tabs, and respects active viewers and leases', { timeout: 60_000 }, async () => {
  const dataRoot = await mkdtemp(path.join(tmpdir(), 'paseo-idle-hibernate-'));
  const site = await fixtureServer();
  let clock = 1_000_000;
  const manager = new BrowserManager({
    dataRoot,
    runtimeRoot: defaultRuntimeRoot(),
    idleTimeoutMs: 10_000,
    maxConcurrentBrowsers: 0,
    maintenanceIntervalMs: 60_000,
    now: () => clock,
  });
  try {
    await manager.start('ws-idle');
    await manager.action('ws-idle', { kind: 'navigate', url: `${site.origin}/saved-tab` });
    const meta = JSON.parse(await readFile(manager.metadataPath('ws-idle'), 'utf8')) as { browserPid: number; token: string };
    assert.equal(pidAlive(meta.browserPid), true);

    // Active viewer keeps session protected past idleTimeoutMs.
    await manager.frame('ws-idle', null, 'balanced', { viewerId: 'viewer-1' });
    clock += 12_000;
    const protectedSweep = await manager.sweepIdleSessions();
    assert.equal(protectedSweep.hibernated, 0);
    assert.equal((await manager.state('ws-idle')).status, 'running');

    // Once viewer expires (>15s) and idleTimeoutMs elapses, sweep hibernates it.
    clock += 20_000;
    const idleSweep = await manager.sweepIdleSessions();
    assert.equal(idleSweep.hibernated, 1);

    const hibernated = await manager.state('ws-idle');
    assert.equal(hibernated.status, 'idle');
    assert.equal(hibernated.hibernated, true);
    assert.equal(pidAlive(meta.browserPid), false, 'Hibernated Chrome process exits cleanly');
    await assert.rejects(access(manager.metadataPath('ws-idle')));

    // Waking restores the saved tab seamlessly.
    const woken = await manager.start('ws-idle');
    assert.equal(woken.status, 'running');
    assert.equal(woken.hibernated, false);
    assert.equal(woken.url, `${site.origin}/saved-tab`);

    // Active Agent lease protects session from hibernation.
    await manager.action('ws-idle', { kind: 'mode', mode: 'agent' });
    const freshMeta = JSON.parse(await readFile(manager.metadataPath('ws-idle'), 'utf8')) as { token: string };
    const acq = await gateFetch(manager.socketPath, 'acquire', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${freshMeta.token}` },
      body: JSON.stringify({ workspaceId: 'ws-idle', owner: 'test-agent', pid: process.pid, write: false }),
    });
    assert.equal(acq.status, 200);
    const { leaseId } = (await acq.json()) as { leaseId: string };
    clock += 30_000;
    const leaseSweep = await manager.sweepIdleSessions();
    assert.equal(leaseSweep.hibernated, 0, 'Active Agent lease prevents idle hibernation');
    assert.equal((await manager.state('ws-idle')).status, 'running');

    await gateFetch(manager.socketPath, 'release', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${freshMeta.token}` },
      body: JSON.stringify({ workspaceId: 'ws-idle', owner: 'test-agent', pid: process.pid, leaseId }),
    });
  } finally {
    await manager.close();
    await site.close();
    await rm(dataRoot, { recursive: true, force: true });
  }
});

test('LRU concurrency cap hibernates the least recently used idle browser when starting another', { timeout: 90_000 }, async () => {
  const dataRoot = await mkdtemp(path.join(tmpdir(), 'paseo-lru-cap-'));
  const site = await fixtureServer();
  let clock = 2_000_000;
  const manager = new BrowserManager({
    dataRoot,
    runtimeRoot: defaultRuntimeRoot(),
    idleTimeoutMs: 0,
    maxConcurrentBrowsers: 2,
    now: () => clock,
  });
  try {
    await manager.start('ws-1');
    await manager.action('ws-1', { kind: 'navigate', url: `${site.origin}/one` });
    clock += 1_000;
    await manager.start('ws-2');
    await manager.action('ws-2', { kind: 'navigate', url: `${site.origin}/two` });
    clock += 1_000;
    // Touch ws-1 so ws-2 becomes the least recently used.
    await manager.action('ws-1', { kind: 'reload' });
    clock += 1_000;

    // Starting ws-3 should evict ws-2 (LRU) and keep ws-1 and ws-3 running.
    await manager.start('ws-3');
    await manager.action('ws-3', { kind: 'navigate', url: `${site.origin}/three` });

    assert.equal((await manager.state('ws-1')).status, 'running');
    assert.equal((await manager.state('ws-3')).status, 'running');
    const state2 = await manager.state('ws-2');
    assert.equal(state2.status, 'idle');
    assert.equal(state2.hibernated, true);

    // Lowering cap at runtime to 1 evicts ws-1 (now LRU) via sweep.
    manager.setRuntimeConfig({ maxConcurrentBrowsers: 1 });
    await manager.sweepIdleSessions();
    assert.equal((await manager.state('ws-1')).status, 'idle');
    assert.equal((await manager.state('ws-1')).hibernated, true);
    assert.equal((await manager.state('ws-3')).status, 'running');

    // Waking ws-2 restores its saved URL while evicting ws-3.
    const woken2 = await manager.start('ws-2');
    assert.equal(woken2.status, 'running');
    assert.equal(woken2.url, `${site.origin}/two`);
    assert.equal((await manager.state('ws-3')).status, 'idle');
    assert.equal((await manager.state('ws-3')).hibernated, true);
  } finally {
    await manager.close();
    await site.close();
    await rm(dataRoot, { recursive: true, force: true });
  }
});
