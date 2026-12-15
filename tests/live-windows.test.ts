import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LiveWindows } from '../src/live-windows.js';

test('expiry discards replay bytes but another reader does not erase interest', t => {
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  const windows = new LiveWindows();
  const old = windows.acquire('idle');
  const cursor = old.baseline();
  old.push({ type: 'message_update', assistantMessageEvent: { type: 'start' } }, false);
  now = 60_000;
  windows.acquire('other');
  assert.equal(windows.current('idle'), undefined);

  windows.beginTurn('idle');
  const renewed = windows.current('idle');
  assert.ok(renewed);
  assert.notEqual(renewed.baseline().epoch, cursor.epoch);
  assert.deepEqual(renewed.baseline().active, []);
  assert.throws(() => renewed.pull({ epoch: cursor.epoch, after: '0' }), /stale_cursor/);
});

test('turns never reserve a new slot or displace a live reader', t => {
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  const windows = new LiveWindows();
  const first = windows.acquire('first');
  now = 1;
  for (let index = 1; index < 16; index++) windows.acquire(String(index));
  windows.beginTurn('unobserved');
  assert.equal(windows.current('unobserved'), undefined);
  assert.throws(() => windows.acquire('extra'), /rate_limited/);
  assert.equal(windows.current('first'), first);

  now = 60_000;
  const extra = windows.acquire('extra');
  windows.beginTurn('first');
  assert.equal(windows.current('first'), undefined);
  assert.equal(windows.current('extra'), extra);
  assert.throws(() => windows.acquire('first'), /rate_limited/);
  windows.delete('extra');
  windows.beginTurn('extra');
  assert.equal(windows.current('extra'), undefined);
  windows.clear();
  windows.beginTurn('1');
  assert.equal(windows.current('1'), undefined);
});

test('reading the current buffer for producer events cannot extend its expiry', t => {
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  const windows = new LiveWindows();
  const live = windows.acquire('session');
  now = 59_999;
  assert.equal(windows.current('session'), live);
  now++;
  assert.equal(windows.current('session'), undefined);
  assert.notEqual(windows.acquire('session'), live);
});
