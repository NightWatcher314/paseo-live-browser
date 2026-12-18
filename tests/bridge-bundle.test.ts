import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

test('server/generated/bridge.txt is the current bundle of server/bridge/', () => {
  const check = spawnSync(process.execPath, ['scripts/build-bridge.mjs', '--check'], { encoding: 'utf8' });
  assert.equal(check.status, 0, check.stderr);
});
