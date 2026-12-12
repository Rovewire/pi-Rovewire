import assert from 'node:assert/strict';
import test from 'node:test';
import type { LocalExchange, Row } from '../src/session-exchange.js';
import { PiDialogs } from '../src/pi/dialogs.js';

const request = (body: Row): LocalExchange => ({
  op: 'interaction.respond', method: 'host_exchange', revision: 2, request_id: 'request',
  target: { session_id: 's', workspace_id: 'w', binding_id: 'b' }, body,
});

test('dialog handles expire on runtime progress, timeout and the first successful answer', t => {
  const dialogs = new PiDialogs();
  const item = { id: 'native', type: 'extension_ui_request', method: 'select', title: 'Pick', options: ['A', 'B'], timeout: 10 };
  let now = 100;
  t.mock.method(Date, 'now', () => now);
  dialogs.capture(item, undefined);
  dialogs.capture({ ...item, options: ['B','B'] }, 'a');
  assert.deepEqual(dialogs.list('scope', 'a'), []);
  dialogs.capture(item, 'a');
  const body = { interaction_id: dialogs.list('scope', 'a')[0]!.interaction_id, revision: '1', value: '1' };
  const take = (changes: Row = {}, scope = 'scope') => dialogs.take(scope, 'a', request({ ...body, ...changes }));
  assert.throws(() => take({}, 'foreign'), /interaction_expired/);
  assert.throws(() => take({ revision: '2' }), /stale_revision/);
  assert.throws(() => take({ decision: 'cancel' }), /invalid_request/);
  assert.deepEqual(take(), { id: 'native', type: 'extension_ui_response', value: 'B' });
  assert.throws(() => take(), /interaction_expired/);
  dialogs.capture(item, 'a');
  assert.throws(() => take(), /interaction_expired/);
  now += 10;
  assert.deepEqual(dialogs.list('scope', 'a'), []);
  dialogs.capture(item, 'a');
  assert.deepEqual(dialogs.list('scope', 'b'), []);
});
