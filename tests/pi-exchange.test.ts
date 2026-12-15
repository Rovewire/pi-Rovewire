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

test('Pi can rebaseline a fragmented preview after the reader falls out of the replay window', () => {
  const { win, start, send } = source();
  send('start');
  send('text_start');
  send('toolcall_start', 1, { toolCall: { name: 'read' } });
  for (let i = 0; i < 12000; i++) {
    send('text_delta', 0, { delta: 'x' });
    if (i % 2 === 0) send('toolcall_delta', 1, { delta: 'private' });
  }
  assert.throws(() => win.pull({ epoch: start.epoch, after: '0' }), /stale_cursor/);
  const base = win.baseline();
  const [active] = base.active as [{ next_index: number; blocks: { text?: string; name?: string }[] }];
  assert.equal(active.next_index, 18003);
  assert.equal(active.blocks[0]!.text, 'x'.repeat(12000));
  assert.equal(active.blocks[1]!.name, 'read');
  assert.doesNotMatch(JSON.stringify(base), /private/);
  send('text_delta', 0, { delta: '!' });
  const page = win.pull({ epoch: base.epoch, after: base.revision });
  assert.equal((page.frames as { index: number }[])[0]!.index, active.next_index);
  assert.equal(active.blocks[0]!.text.length, 12000);
});

test('Pi charges the final content and tool name in place of superseded values', () => {
  const { win, send } = source(true);
  send('start');
  send('thinking_start');
  send('thinking_delta', 0, { delta: 'x'.repeat(145000) });
  send('thinking_end', 0, { content: 'y'.repeat(145000) });
  send('toolcall_start', 1, { toolCall: { name: 'a'.repeat(90000) } });
  send('toolcall_end', 1, { toolCall: { name: 'read', arguments: 'private' } });
  send('text_start', 2);
  send('text_delta', 2, { delta: 'z'.repeat(90000) });
  const [active] = win.baseline().active as [{ blocks: { text?: string; name?: string }[] }];
  assert.deepEqual(active.blocks.map(block => block.text ?? block.name),
    ['y'.repeat(145000), 'read', 'z'.repeat(90000)]);
  assert.doesNotMatch(JSON.stringify(active), /private/);
});

test('Pi measures escaped content across delta boundaries and still rejects oversized prefixes', () => {
  const { win, send } = source();
  send('start');
  send('text_start');
  const piece = '\n"\\\0中😀';
  // Split the surrogate pair too. The next two frames keep both counters at three digits.
  for (const delta of piece.repeat(60).split('')) send('text_delta', 0, { delta });
  const padding = 262144 - Buffer.byteLength(JSON.stringify(win.baseline()));
  send('text_delta', 0, { delta: 'a'.repeat(150000) });
  send('text_delta', 0, { delta: 'b'.repeat(padding - 150000) });
  assert.equal(Buffer.byteLength(JSON.stringify(win.baseline())), 262144);
  send('text_delta', 0, { delta: '!' });
  assert.throws(() => win.baseline(), /payload_too_large/);
  send('text_delta', 0, { delta: '\0'.repeat(1000) });
  assert.throws(() => win.baseline(), /stale_cursor/);
  send('done');
  assert.deepEqual(win.baseline().active, []);
});

test('Pi retains at most 1024 blocks even when they contain no text', () => {
  const { win, send } = source();
  send('start');
  for (let i = 0; i < 1024; i++) send('text_start', i);
  const [active] = win.baseline().active as [{ blocks: unknown[] }];
  assert.equal(active.blocks.length, 1024);
  send('text_start', 1024);
  assert.throws(() => win.baseline(), /stale_cursor/);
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
