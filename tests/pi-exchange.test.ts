import assert from 'node:assert/strict';
import test from 'node:test';
import { LiveWindow, projectPi } from '../src/pi-exchange.js';

function source(allow = false) {
  const win = new LiveWindow();
  const start = win.baseline();
  const send = (type: string, index = 0, extra = {}) => win.push({
    type: 'message_update', assistantMessageEvent: { type, contentIndex: index, ...extra }
  }, allow);
  return { win, start, send };
}

test('Pi assistant event variants preserve ordering, enforce reasoning and argument boundaries', () => {
  for (const grant of [false, true]) {
    const { win, start, send } = source(grant);
    send('start');
    ['text', 'thinking', 'toolcall'].forEach((kind, index) => {
      send(kind + '_start', index);
      send(kind + '_delta', index, { delta: kind + '-secret' });
      send(kind + '_end', index, { content: kind + '-secret', toolCall: { name: 'read', arguments: 'private' } });
    });
    const snapshot = JSON.stringify(win.baseline());
    send('done');
    send('start');
    send('error');
    const page = win.pull({ epoch: start.epoch, after: start.revision });
    const frames = page.frames as { kind: string; revision: string }[];
    assert.equal(frames.length, grant ? 13 : 10);
    assert.deepEqual(frames.map(f => f.revision), frames.map((_, i) => String(i + 1)));
    for (const raw of [snapshot, JSON.stringify(page)]) {
      assert.ok(raw.includes('text-secret'));
      assert.equal(raw.includes('thinking-secret'), grant);
      assert.doesNotMatch(raw, /private|toolcall-secret/);
    }
    assert.deepEqual(win.baseline().active, []);
  }
});

test('Pi slow readers rebaseline after eviction and continue at the exact index', () => {
  const { win, start, send } = source();
  send('start');
  send('text_start');
  for (let i = 0; i < 1050; i++) send('text_delta', 0, { delta: 'x' });
  assert.throws(() => win.pull({ epoch: start.epoch, after: '0' }), /stale_cursor/);
  const base = win.baseline();
  assert.equal(base.revision, '1052');
  assert.deepEqual((base.active as { blocks: { text: string }[] }[])[0]!.blocks[0]!.text, 'x'.repeat(1050));
  send('text_delta', 0, { delta: 'y' });
  const next = win.pull({ epoch: base.epoch, after: base.revision });
  assert.equal((next.frames as {index:number}[])[0]!.index, 1052);
  send('text_delta', 0, { delta: 'z'.repeat(262144) });
  assert.throws(() => win.baseline(), /stale_cursor/);
  send('done');
  assert.deepEqual(win.baseline().active, []);
});

test('Pi entry variants distinguish usage, context boundaries and restricted custom state', () => {
  const entries = [
    { type: 'message', message: { role: 'user' as const, content: 'hi' } },
    { type: 'model_change', provider: 'p', modelId: 'm' },
    { type: 'thinking_level_change', thinkingLevel: 'high' as const },
    { type: 'usage', kind: 'cache_warm', usage: { input: 0, cacheWrite1h: 3 }, note: 'secret' },
    { type: 'compaction', firstKeptEntryId: 'a', tokensBefore: 55, systemMessage: 'secret', summary: 'secret' },
    { type: 'branch_summary', fromId: 'a', summary: 'secret' },
    { type: 'custom', data: 'secret' },
    { type: 'custom_message', display: true, content: 'secret' },
    { type: 'label', targetId: 'a', label: 'public' },
    { type: 'session_info', name: 'named' },
    { type: 'context_edit', targetId: 'a', replacement: { content: 'secret' } }
  ];
  const rows = entries.flatMap((item, i) => projectPi('scope', { id: i ? String(i) : 'a', ...item }, false));
  const raw = JSON.stringify(rows);
  assert.doesNotMatch(raw, /secret/);
  assert.equal(rows.filter(f => f.kind === 'gap.recorded').length, 2);
  assert.equal(rows.filter(f => f.kind === 'message.committed').length, 1);
  assert.match(raw, /"input":"0","cache_write_1h":"3"/);
  assert.match(raw, /"tokens_before":"55"/);
  assert.match(raw, /"action":"replace"/);
  assert.equal(raw.split(String(rows[0]!.entity_id)).length - 1, 7);
});
