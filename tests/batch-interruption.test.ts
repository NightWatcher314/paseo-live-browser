import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { runBatch } from '../server/mcp-steps';

const click = { tool: 'browser_click', arguments: { target: 'private-selector' } };
const shot = { tool: 'browser_take_screenshot' };
const output = { content: [{ type: 'text', text: 'private-output' }, { type: 'image', mimeType: 'image/png', data: 'private-image' }] };

function progress(result: Awaited<ReturnType<typeof runBatch>>) {
  assert.equal(result.isError, true);
  assert.equal(result.content?.length, 1);
  assert.equal(result.content[0].type, 'text');
  assert.doesNotMatch(JSON.stringify(result), /private-/);
  const payload = JSON.parse(result.content[0].text!);
  assert.equal(payload.interrupted, true);
  assert.equal(payload.completedSteps, payload.steps.length);
  assert.match(payload.message, /inspect.*Do not replay/);
  return payload;
}

test('a pre-existing takeover stops the batch before any action', async () => {
  const controller = new AbortController();
  controller.abort();
  const status = progress(await runBatch({ steps: [click] }, async () => assert.fail('called'), controller.signal));
  assert.equal(status.nextStepIndex, 0);
  assert.deepEqual(status.steps, []);
});

test('the standalone bridge interrupts delay and discards prior output and images', { timeout: 2000 }, async () => {
  const embedded: typeof runBatch = runInNewContext('(' + runBatch.toString() + ')', { setTimeout, clearTimeout });
  const controller = new AbortController();
  const pending = embedded({ steps: [{ ...shot, delayMs: 10_000 }, click], output: 'full', returnLastScreenshot: true,
    stopOnError: false, finalSnapshot: true }, async tool => {
    assert.equal(tool, shot.tool);
    return output;
  }, controller.signal);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(getEventListeners(controller.signal, 'abort').length, 1);
  controller.abort();
  const status = progress(await pending);
  assert.deepEqual(status.steps, [{ index: 0, tool: shot.tool, ok: true }]);
  assert.equal(status.nextStepIndex, 1);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
});

test('in-flight action settles before control returns even if stopOnError is false', async () => {
  const controller = new AbortController();
  let settled = false;
  const result = await runBatch({ steps: [click, shot], stopOnError: false }, async tool => {
    assert.equal(tool, click.tool);
    controller.abort();
    await new Promise<void>(resolve => setImmediate(resolve));
    settled = true;
    return { ...output, isError: true };
  }, controller.signal);
  assert(settled);
  const status = progress(result);
  assert.deepEqual(status.steps, [{ index: 0, tool: click.tool, ok: false }]);
  assert.equal(status.nextStepIndex, 1);
});

test('a lost reply during takeover marks the uncertain step, normal transport errors still throw', async () => {
  const controller = new AbortController();
  const result = await runBatch({ steps: [shot, click], returnLastScreenshot: true }, async tool => {
    if (tool === shot.tool) return output;
    controller.abort();
    throw new Error('private-transport-error');
  }, controller.signal);
  const status = progress(result);
  assert.equal(status.completedSteps, 1);
  assert.equal(status.reviewStepIndex, 1);
  assert.equal(status.nextStepIndex, null);
  await assert.rejects(runBatch({ steps: [click, shot], stopOnError: false }, async () => { throw new Error('lost'); }), /lost/);
});

test('takeover during final snapshot discards the snapshot and normal delay cleans up', async () => {
  const controller = new AbortController();
  const result = await runBatch({ steps: [{ ...click, delayMs: 1 }], finalSnapshot: true }, async tool => {
    if (tool === 'browser_snapshot') {
      assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
      controller.abort();
    }
    return output;
  }, controller.signal);
  assert.equal(progress(result).nextStepIndex, null);
});
