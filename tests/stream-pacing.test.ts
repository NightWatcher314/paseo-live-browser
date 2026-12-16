import assert from 'node:assert/strict';
import { test } from 'node:test';
import { StreamPacing } from '../server/stream-pacing';

test('cumulative feedback releases flights once, excludes time held by the client, and is per viewer', () => {
  const stream = new StreamPacing(), other = new StreamPacing();
  assert.deepEqual(stream.profile, { fps: 24, quality: 70, scale: 1 });
  assert.equal(stream.latencyMs, undefined);
  for (let i = 1; i <= 6; i++) stream.sent(i, 40 * i, 48_000);
  assert.equal(stream.canSend(260), false);
  assert.equal(other.canSend(260), true);
  assert.equal(stream.ack(9, 260, 8, 15), false);
  assert.equal(stream.canSend(260), false);
  assert.equal(stream.ack(4, 280, 8, 75), true);
  assert.equal(stream.latencyMs, 45);
  assert.equal(stream.canSend(280), true);
  assert.equal(stream.ack(4, 290, 8, 0), false);
  assert.equal(stream.ack(3, 300, 8, 0), false);
  assert.equal(stream.latencyMs, 45);
});

test('absent feedback permits bounded probes and recovery from the latest sequence', () => {
  const stream = new StreamPacing();
  for (let i = 0; i < 6; i++) stream.sent(i, i * 42, 50_000);
  for (let i = 1; i <= 20; i++) {
    const now = 210 + i * 1000;
    assert.equal(stream.canSend(now - 1), false);
    assert.equal(stream.canSend(now), true);
    stream.sent(5 + i, now, 50_000);
    assert.equal(stream.canSend(now + 100), false);
  }
  assert.deepEqual(stream.profile, { fps: 6, quality: 40, scale: 0.5 });
  assert.equal(stream.ack(1, 20_225, 2, 0), false);
  assert.equal(stream.ack(25, 20_230, 2, 0), true);
  assert.equal(stream.canSend(20_230), true);
  stream.sent(26, 20_231, 550_000, true);
  assert.equal(stream.canSend(20_232), false);
  assert.equal(stream.ack(26, 21_000, 300, 0), true);
  assert.equal(stream.canSend(21_000), true);
});

test('static screenshots, long gaps and an isolated spike cannot change the motion profile', () => {
  const stream = new StreamPacing();
  for (let i = 0; i < 8; i++) {
    const now = i * 3000;
    stream.sent(2 * i, now, 30_000);
    stream.ack(2 * i, now + 40, 5, 0);
    stream.sent(2 * i + 1, now + 280, 300_000, true);
    stream.ack(2 * i + 1, now + 980, 100, 0);
  }
  assert.equal(stream.latencyMs, 40);
  stream.sent(16, 22_000, 20_000);
  stream.ack(16, 22_230, 70, 0);
  stream.sent(17, 22_300, 20_000);
  stream.ack(17, 22_340, 5, 0);
  assert.equal(stream.profile.fps, 24);
});

test('a slow decoder lowers the frame budget even on a local connection', () => {
  const stream = new StreamPacing();
  for (let i = 0; i < 25; i++) {
    stream.sent(i, i * 100, 10_000);
    stream.ack(i, i * 100 + 75, 70, 0);
  }
  assert.equal(stream.profile.fps, 12);
});

// Simulate a serial link and a client reporting only the newest displayed frame every 100 ms or one RTT.
function simulate(path: (ms: number) => { mbps: number; rtt: number }, duration: number) {
  const stream = new StreamPacing();
  const queue: Array<{ seq: number; shown: number }> = [];
  const changes: { time: number; fps: number }[] = [];
  let wireFree = 0, nextSend = 0, nextAck = 0, seq = 0;
  for (let ms = 0; ms < duration; ms++) {
    const { mbps, rtt } = path(ms);
    if (ms >= nextAck) {
      let newest;
      while (queue.length && queue[0].shown <= ms) newest = queue.shift();
      if (newest) {
        assert(stream.ack(newest.seq, ms, 6, ms - newest.shown));
        nextAck = ms + Math.max(100, rtt);
      }
    }
    if (ms < nextSend || !stream.canSend(ms)) continue;
    const { fps, scale, quality } = stream.profile;
    if (fps !== changes.at(-1)?.fps) changes.push({ time: ms, fps });
    const bytes = 60_000 * scale ** 2 * quality / 70;
    wireFree = Math.max(ms, wireFree) + bytes * 8 / (1000 * mbps);
    stream.sent(++seq, ms, bytes);
    queue.push({ seq, shown: wireFree + rtt + 6 });
    nextSend = ms + 1000 / fps;
  }
  return changes;
}

test('a stable high RTT with enough throughput stays sharp', () => {
  const changes = simulate(() => ({ mbps: 50, rtt: 180 }), 12_000);
  assert.deepEqual(changes.map(c => c.fps), [24, 30]);
});

test('moving from a LAN to a longer stable path does not permanently depress quality', () => {
  const changes = simulate(ms => ({ mbps: 50, rtt: ms < 6000 ? 20 : 180 }), 36_000);
  assert.equal(changes.at(-1)?.fps, 30);
});

test('a bandwidth drop sheds load before stepping back up slowly on recovery', t => {
  const changes = simulate(ms => ({ mbps: ms < 6000 || ms >= 14000 ? 50 : 2, rtt: 45 }), 34_000);
  t.diagnostic(JSON.stringify(changes));
  const dip = changes.filter(c => c.time > 6000 && c.time < 14000);
  assert(dip[0].time < 7500 && dip.some(c => c.fps <= 12));
  assert.equal(changes.at(-1)?.fps, 30);
  for (let i = 1; i < changes.length; i++) {
    const prev = changes[i - 1], cur = changes[i];
    assert(cur.time - prev.time >= (cur.fps > prev.fps ? 4000 : 800));
  }
});
