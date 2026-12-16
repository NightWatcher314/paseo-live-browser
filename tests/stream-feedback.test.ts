import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { watchStream } from '../client/stream-feedback';

const picture = (seq: number) => ({
  id: String(seq), tabId:'tab', width:320, height:200, viewRevision:'view', dataUrl:'x'.repeat(1024), capturedAt:1,
  stream: { id:'stream', seq, fps:24, scale:1, quality:70, settled:false, latencyMs:120 },
});

test('a slow feedback RPC coalesces receipts and never acknowledges a replaced bitmap', async t => {
  const acks: number[] = [];
  let release!: () => void;
  const first = new Promise<void>(resolve => { release = resolve; });
  const stream = watchStream(async sample => {
    acks.push(sample.seq);
    assert(sample.decodeMs >= 0 && sample.heldMs >= 0);
    if (sample.seq === 1) await first;
  });
  t.after(() => stream.stop());
  const one = picture(1), two = picture(2), three = picture(3), four = picture(4);
  stream.received(one);
  assert.deepEqual(acks, []);
  stream.loaded(one);
  stream.received(two);
  stream.loaded(two);
  stream.received(three);
  stream.loaded(three);
  stream.received(four);
  stream.loaded(two);
  await wait(120);
  assert.deepEqual(acks, [1]);
  release();
  await wait(10);
  assert.deepEqual(acks, [1, 3]);
  assert.equal(stream.metrics()?.latency, 120, 'unrelated server and client clocks must not affect the reported delay');
  assert.equal(stream.metrics()?.stream.fps, 24);
  assert.equal(stream.metrics()?.stream.kbps, 4);
});

test('ending a stream cancels unsent feedback and ignores late loads', async () => {
  const acks: number[] = [];
  const stream = watchStream(async sample => { acks.push(sample.seq); });
  const first = picture(1), second = picture(2);
  stream.received(first);
  stream.loaded(first);
  await wait(1);
  stream.received(second);
  stream.loaded(second);
  stream.stop();
  stream.loaded(second);
  await wait(120);
  assert.deepEqual(acks, [1]);
});
