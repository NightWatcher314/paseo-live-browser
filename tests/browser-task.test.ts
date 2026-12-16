import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PluginHandlerContext } from '@getpaseo/plugin/server';
import { BrowserTasks } from '../server/browser-task';

type Paseo = PluginHandlerContext['paseo'];
type Launch = Parameters<ReturnType<Paseo['workspaces']['ref']>['agents']['create']>[0];
const browser = { id: 'browser', name: 'browser', provider: 'codex', model: 'gpt-6.1-terra', modeId: 'full-access', thinkingOptionId: 'medium', systemPrompt: 'Test profile.', featureValues: { fast_mode: true }, options: { service_tier: 'priority' } };
const other = { ...browser, id: 'exec', name: 'exec', model: 'different' };
const task = { task: 'Check the test page' };
const image = (data: string) => ({ type: 'image', mimeType: 'image/jpeg', data });
const text = { type: 'text', text: 'Verified' };
const idle = { status: 'idle', lastMessage: text.text };

function fixture(profiles = [other, browser]) {
  const launches: Launch[] = [], prompts: string[] = [];
  const archived: string[] = [];
  const tasks = new BrowserTasks({
    bridgePath: '/test/bridge.mjs',
    metadataPath: (ws: string) => '/test/' + ws + '/session.json',
  });
  const worker = {
    run: async (prompt: string) => { prompts.push(prompt); return idle; },
    archive: async () => { archived.push('worker'); },
  };
  const create = async (options: Launch) => { launches.push(options); return worker; };
  const paseo = {
    config: { get: async () => ({ config: { agentProfiles: profiles } }) },
    agents: { ref: (id: string) => ({ id }) },
    workspaces: { ref: (id: string) => { assert.equal(id, 'one'); return { agents: { create } }; } },
  } as unknown as Paseo;
  const binding = tasks.bind(paseo, 'parent', 'one');
  const call = (args: unknown = task, signal = new AbortController().signal) => tasks.run('one', binding, args, signal);
  const workerId = () => launches[0].config.mcpServers!.live_browser;
  return { tasks, launches, prompts, archived, worker, binding, call, workerId, paseo };
}
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

test('task selects only browser, binds the parent and returns a bounded set of worker images', async () => {
  const f = fixture();
  f.worker.run = async prompt => {
    assert.equal(prompt, task.task);
    const bridge = f.workerId();
    assert.equal(bridge.type, 'stdio');
    assert.deepEqual(bridge.args, ['/test/bridge.mjs', '/test/one/session.json']);
    assert.equal(bridge.env?.PASEO_LIVE_BROWSER_DELEGATE, undefined);
    const id = bridge.env!.PASEO_LIVE_BROWSER_WORKER;
    assert.equal(f.tasks.permits('one', id), true);
    assert.equal(f.tasks.permits('one'), false);
    assert.equal(f.tasks.permits('two', id), false);
    assert.equal(f.tasks.permits('two'), true);
    f.tasks.observe('one', 'other', 'browser_take_screenshot', { content: [image('wrong')] });
    f.tasks.observe('one', id, 'browser_take_screenshot', { content: [image('first'), image('second')] });
    f.tasks.observe('one', id, 'browser_batch', { content: [image('second'), image('third'), image('x'.repeat(2_000_001))] });
    f.tasks.observe('one', id, 'browser_evaluate', { content: [image('ignored')] });
    f.tasks.observe('one', id, 'browser_take_screenshot', { isError: true, content: [image('failed')] });
    return idle;
  };
  const response = await f.call({ ...task, maxScreenshots: 2 });
  assert.deepEqual(response, { content: [text, image('second'), image('third')] });
  const [{ config, parent, labels }] = f.launches;
  assert.deepEqual(parent, { id: 'parent' });
  assert.equal(config.provider, 'codex/gpt-6.1-terra');
  assert.equal(config.modeId, 'full-access');
  assert.equal(config.thinkingOptionId, 'medium');
  assert.deepEqual(config.featureValues, browser.featureValues);
  assert.deepEqual(config.options, browser.options);
  assert.match(config.systemPrompt!, /Test profile/);
  assert.equal(labels?.['live-browser.workspace'], undefined);
  assert.deepEqual(f.archived, ['worker']);
  const bridge = f.workerId();
  assert.equal(bridge.type, 'stdio');
  assert.equal(f.tasks.permits('one', bridge.env!.PASEO_LIVE_BROWSER_WORKER), false);
  assert.equal(f.tasks.permits('one'), true);
});

test('only explicit worker screenshots are returned, text-only works with a generated profile id', async () => {
  for (const maxScreenshots of [0, 1]) {
    const f = fixture([other, { ...browser, id: 'generated-by-settings' }]);
    f.worker.run = async () => {
      const bridge = f.workerId();
      assert.equal(bridge.type, 'stdio');
      f.tasks.observe('one', bridge.env!.PASEO_LIVE_BROWSER_WORKER, 'browser_read_page', { content: [{ type: 'text', text: 'private page' }] });
      if (!maxScreenshots) f.tasks.observe('one', bridge.env!.PASEO_LIVE_BROWSER_WORKER, 'browser_take_screenshot', { content: [image('hidden')] });
      return idle;
    };
    assert.deepEqual((await f.call({ ...task, maxScreenshots })).content, [text]);
  }
  const f = fixture();
  assert.equal((await f.call()).isError, true);
});

test('invalid arguments, missing model, wrong workspace and retired parent cannot create a worker', async () => {
  for (const profiles of [[other], [{ ...browser, model: '' }]]) {
    const f = fixture(profiles);
    assert.match((await f.call()).content![0].text!, /browser/);
    assert.equal(f.launches.length, 0);
  }
  const f = fixture();
  for (const args of [{ task: ' ' }, { ...task, maxScreenshots: 4 }, { ...task, timeoutSeconds: 600 }, { ...task, workspaceId: 'two' }, { ...task, model: 'other' }]) {
    assert.equal((await f.call(args)).isError, true);
  }
  assert.equal((await f.tasks.run('two', f.binding, task, new AbortController().signal)).isError, true);
  f.tasks.unbind('parent');
  assert.equal((await f.call()).isError, true);
  assert.equal(f.launches.length, 0);
});

test('timeout, permission, failed turn and empty replies stop and archive, with no automatic approval or retry', async () => {
  for (const status of ['timeout', 'permission', 'error', 'idle']) {
    const f = fixture();
    f.worker.run = async () => ({ status, lastMessage: '' });
    assert.equal((await f.call()).isError, true);
    assert.equal(f.launches.length, 1);
    assert.equal(f.archived.length, 1);
    assert.equal(f.tasks.busy('one'), false);
  }
});

test('one active task per workspace, cancelled on takeover, disconnect, parent closure or plugin disposal', async () => {
  for (const cause of ['takeover', 'disconnect', 'close', 'dispose']) {
    const f = fixture();
    f.worker.run = () => new Promise(() => {});
    const call = new AbortController();
    const run = f.call(task, call.signal);
    await tick();
    assert.equal(f.launches.length, 1);
    assert.equal((await f.call()).isError, true);
    if (cause === 'takeover') f.tasks.cancel('one', 'manual takeover');
    if (cause === 'disconnect') call.abort();
    if (cause === 'close') f.tasks.unbind('parent');
    if (cause === 'dispose') await f.tasks.close();
    const result = await run;
    assert.equal(result.isError, true);
    assert.equal(f.archived.length, 1);
    assert.equal(f.tasks.busy('one'), false);
    assert.equal(f.launches.length, 1);
  }
});

test('the wall-clock deadline stops a worker even when the provider never resolves run()', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  f.worker.run = () => new Promise(() => {});
  const run = f.call({ ...task, timeoutSeconds: 10 });
  await tick();
  t.mock.timers.tick(9999);
  assert.equal(f.tasks.busy('one'), true);
  assert.deepEqual(f.archived, []);
  t.mock.timers.tick(1);
  const result = await run;
  assert.equal(result.isError, true);
  assert.match(result.content![0].text!, /超时/);
  assert.deepEqual(f.archived, ['worker']);
  assert.equal(f.tasks.busy('one'), false);
});

test('cancel while create is pending never prompts the late child and archives it', async () => {
  const f = fixture();
  let resolve!: (value: unknown) => void;
  f.paseo.workspaces.ref = (() => ({ agents: { create: () => new Promise(r => { resolve = r; }) } })) as unknown as Paseo['workspaces']['ref'];
  const result = f.call();
  await tick();
  f.tasks.cancel('one');
  assert.equal((await result).isError, true);
  resolve(f.worker);
  await tick();
  assert.deepEqual(f.prompts, []);
  assert.deepEqual(f.archived, ['worker']);
});

test('chat handoff requires the latest user message after the last manual input on the bound parent', async () => {
  const f = fixture();
  const now = Date.now();
  const entry = (text: string, type = 'user_message', at = now - 10) => ({ item: { type, text }, timestamp: new Date(at).toISOString() });
  const page = { agentId: 'parent', entries: [entry('好了，继续')], hasNewer: false, gap: false };
  const refetch = async () => page;
  f.paseo.agents.ref = ((id: string) => ({ id, timeline: { refetch } })) as unknown as Paseo['agents']['ref'];
  const resume = (since = now - 100) => f.tasks.canResume('one', f.binding, since);
  assert.equal(await f.tasks.canResume('two', f.binding, now - 100), false);
  assert.equal(await f.tasks.canResume('one', undefined, now - 100), false);
  assert.equal(await resume(now - 10), false);
  assert.equal(await resume(now), false);
  for (const phrase of ['好了，继续', '好了, 你继续', '继续操作浏览器。', '请接管浏览器', 'resume browser', 'Done, continue!']) {
    page.entries = [entry(phrase), entry('tool activity', 'tool_call')];
    assert.equal(await resume(), true, phrase);
  }
  for (const phrase of ['继续', '不要继续操作浏览器', '好了，继续？', '他说“好了，继续”', '好了，继续写报告', 'resume browser?']) {
    page.entries = [entry('好了，继续'), entry(phrase)];
    assert.equal(await resume(), false, phrase);
  }
  page.entries = [entry('好了，继续', 'assistant_message')];
  assert.equal(await resume(), false);
  page.entries = [entry('好了，继续')];
  page.hasNewer = true;
  assert.equal(await resume(), false);
  page.hasNewer = false;
  page.gap = true;
  assert.equal(await resume(), false);
  page.gap = false;
  const pending = resume();
  f.tasks.unbind('parent');
  assert.equal(await pending, false);
  assert.equal(await resume(), false);
});

test('unavailable timeline keeps user control', async () => {
  const f = fixture();
  assert.equal(await f.tasks.canResume('one', f.binding, Date.now() - 500), false);
});
