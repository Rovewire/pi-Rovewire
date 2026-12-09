import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { canonicalJson } from '../src/canonical.js';
import {
  inferSettled,
  nativeIndexMap,
  projectLive,
  projectSession,
  terminalOutcome
} from '../src/projection.js';
import type {
  PiEntryMessage,
  PiSessionEntry,
  ProjectedEvent,
  RovewireEvent
} from '../src/types.js';

type FixtureMessage = PiEntryMessage & { [key: string]: unknown };
type EventOf<T extends RovewireEvent['type']> = ProjectedEvent & {
  event: Extract<RovewireEvent, { type: T }>;
};

function digest(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function messageEntry(
  id: string,
  message: FixtureMessage,
  extra: Partial<PiSessionEntry> = {}
): PiSessionEntry {
  return { type: 'message', id, message, ...extra };
}

function nonMessageEntry(
  type: string,
  id: string,
  fields: Record<string, unknown> = {}
): PiSessionEntry {
  return { type, id, ...fields };
}

function userEntry(id: string, text: string): PiSessionEntry {
  return messageEntry(id, { role: 'user', content: text });
}

function assistantEntry(
  id: string,
  content: string | Array<Record<string, unknown>>,
  stopReason = 'stop'
): PiSessionEntry {
  return messageEntry(id, { role: 'assistant', content, stopReason });
}

function toolResultEntry(
  id: string,
  toolCallId: string,
  content: Array<Record<string, unknown>>,
  isError = false,
  toolName = 'bash'
): PiSessionEntry {
  return messageEntry(id, { role: 'toolResult', toolCallId, toolName, content, isError });
}

function toolCallBlock(id: string, name: string, args: unknown): Record<string, unknown> {
  return { type: 'toolCall', id, name, arguments: args };
}

function eventAt(events: readonly ProjectedEvent[], index: number): ProjectedEvent {
  const item = events[index];
  assert.ok(item, `expected a projected event at index ${index}`);
  return item;
}

function expectEvent<T extends RovewireEvent['type']>(
  item: ProjectedEvent,
  type: T
): asserts item is EventOf<T> {
  assert.equal(item.event.type, type);
}

function eventsOfType<T extends RovewireEvent['type']>(
  events: readonly ProjectedEvent[],
  type: T
): EventOf<T>[] {
  return events.filter((item): item is EventOf<T> => item.event.type === type);
}

function onlyToolEvent(events: readonly ProjectedEvent[]): EventOf<'tool_call'> {
  const calls = eventsOfType(events, 'tool_call');
  assert.equal(calls.length, 1, 'expected exactly one tool_call event');
  const call = calls[0];
  assert.ok(call);
  return call;
}

test('projects user input, assistant output, and thinking only when enabled', () => {
  const entries = [
    userEntry('u1', 'hello'),
    assistantEntry('a1', [
      { type: 'text', text: 'world' },
      { type: 'thinking', thinking: 'hidden chain of thought' }
    ])
  ];

  const quiet = projectSession(entries);
  assert.deepEqual(
    quiet.events.map((item) => item.event.type),
    ['user_input', 'step_state', 'agent_output', 'step_state']
  );
  assert.deepEqual(quiet.gaps, []);

  const userInput = eventAt(quiet.events, 0);
  expectEvent(userInput, 'user_input');
  assert.equal(userInput.event.text, 'hello');

  const stepStart = eventAt(quiet.events, 1);
  expectEvent(stepStart, 'step_state');
  assert.equal(stepStart.event.state, 'started');

  const output = eventAt(quiet.events, 2);
  expectEvent(output, 'agent_output');
  assert.equal(output.event.text, 'world');

  const stepEnd = eventAt(quiet.events, 3);
  expectEvent(stepEnd, 'step_state');
  assert.equal(stepEnd.event.state, 'completed');

  const withThinking = projectSession(entries, { publishReasoning: true });
  assert.deepEqual(
    withThinking.events.map((item) => item.event.type),
    ['user_input', 'step_state', 'agent_output', 'reasoning_text', 'step_state']
  );
  const reasoning = eventAt(withThinking.events, 3);
  expectEvent(reasoning, 'reasoning_text');
  assert.equal(reasoning.native_entry_id, 'a1:thinking');
  assert.equal(reasoning.event.text, 'hidden chain of thought');
});

test('pairs each tool call with its result by toolCallId', () => {
  const entries = [
    userEntry('u1', 'go'),
    assistantEntry('a1', [
      { type: 'text', text: 'running tools' },
      toolCallBlock('call_ok', 'bash', { command: 'echo ok' }),
      toolCallBlock('call_bad', 'read', { path: 'missing.txt' })
    ]),
    toolResultEntry('r1', 'call_ok', [{ type: 'text', text: 'ok\n' }]),
    toolResultEntry('r2', 'call_bad', [{ type: 'text', text: 'no such file' }], true, 'read'),
    toolResultEntry('orphan', 'call_missing', [{ type: 'text', text: 'ignored' }])
  ];

  const { events, gaps } = projectSession(entries);
  assert.deepEqual(gaps, []);

  const calls = eventsOfType(events, 'tool_call');
  assert.equal(calls.length, 2);

  const [ok, bad] = calls;
  assert.ok(ok);
  assert.ok(bad);

  assert.equal(ok.native_entry_id, 'a1:tool:call_ok');
  assert.equal(ok.event.tool_call_id, 'call_ok');
  assert.equal(ok.event.name, 'bash');
  assert.equal(ok.event.status, 'completed');
  assert.equal(ok.event.summary, 'Tool call bash: completed');
  assert.equal(ok.event.step_id, 'pi-step-u1');

  assert.equal(bad.native_entry_id, 'a1:tool:call_bad');
  assert.equal(bad.event.tool_call_id, 'call_bad');
  assert.equal(bad.event.name, 'read');
  assert.equal(bad.event.status, 'failed');
  assert.equal(bad.event.summary, 'Tool call read: failed');
  assert.equal(bad.event.step_id, 'pi-step-u1');
});

test('emits one durable tool call event for a reused toolCallId', () => {
  const entries = [
    userEntry('u1', 'go'),
    assistantEntry('a1', [toolCallBlock('call_1', 'bash', { command: 'echo hi' })]),
    assistantEntry('a2', [toolCallBlock('call_1', 'bash', { command: 'echo hi' })]),
    toolResultEntry('r1', 'call_1', [{ type: 'text', text: 'hi\n' }])
  ];

  const { events } = projectSession(entries);
  const calls = eventsOfType(events, 'tool_call');
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.event.tool_call_id, 'call_1');
  assert.equal(calls[0]?.event.status, 'completed');
});

test('bounds the tool summary with a one-line plain-text description', () => {
  const longName = `${'n'.repeat(2048)}\nsecond line ${'m'.repeat(512)}`;
  const entries = [
    userEntry('u1', 'go'),
    assistantEntry('a1', [toolCallBlock('call_1', longName, { command: 'echo hi' })]),
    toolResultEntry('r1', 'call_1', [{ type: 'text', text: 'hi\n' }])
  ];

  const tool = onlyToolEvent(projectSession(entries).events);
  assert.ok(Buffer.byteLength(tool.event.summary, 'utf8') <= 1024);
  assert.equal(tool.event.summary.includes('\n'), false);
  assert.ok(tool.event.summary.startsWith('Tool call '));
  assert.ok(tool.event.summary.endsWith(': completed'));
});

test('addresses full tool detail by SHA-256 and returns the exact content', () => {
  const args = { command: 'printf "hello"', cwd: '/tmp/workspace' };
  const resultContent = [
    { type: 'text', text: 'hello\n' },
    { type: 'text', text: 'second block' }
  ];
  const entries = [
    userEntry('u1', 'go'),
    assistantEntry('a1', [toolCallBlock('call_1', 'bash', args)]),
    toolResultEntry('r1', 'call_1', resultContent)
  ];

  const tool = onlyToolEvent(projectSession(entries).events);
  const expectedContent = canonicalJson({ arguments: args, result: resultContent });
  const expectedReference = `sha256/${digest(expectedContent)}`;

  assert.equal(tool.event.detail_ref, expectedReference);
  assert.match(tool.event.detail_ref ?? '', /^sha256\/[a-f0-9]{64}$/);

  const detail = tool.detail;
  assert.ok(detail);
  assert.equal(detail.reference, expectedReference);
  assert.equal(detail.content, expectedContent);
  assert.equal(digest(detail.content), expectedReference.slice('sha256/'.length));
});

test('projects compaction and branch summaries as optional host events', () => {
  const entries = [
    nonMessageEntry('compaction', 'c1', {
      tokensBefore: 50000,
      summary: 'summarized earlier context'
    }),
    nonMessageEntry('branch_summary', 'b1', { summary: '' }),
    nonMessageEntry('model_change', 'm1', { provider: 'p', modelId: 'm' })
  ];

  const { events, gaps } = projectSession(entries);
  assert.deepEqual(gaps, []);
  assert.equal(events.length, 2);

  const compaction = eventAt(events, 0);
  expectEvent(compaction, 'host_event');
  assert.equal(compaction.native_entry_id, 'c1:compaction');
  assert.equal(compaction.event.host, 'pi');
  assert.equal(compaction.event.event, 'pi.compaction.v1');
  assert.equal(compaction.event.render_hint, 'notice');
  assert.deepEqual(compaction.event.summary, { tokensBefore: 50000, hasSummary: true });

  const branch = eventAt(events, 1);
  expectEvent(branch, 'host_event');
  assert.equal(branch.native_entry_id, 'b1:branch');
  assert.equal(branch.event.event, 'pi.branch_summary.v1');
  assert.deepEqual(branch.event.summary, { hasSummary: false });
});

test('maps compaction, retry, and abort live records into host events', () => {
  assert.deepEqual(projectLive({ type: 'compaction_start' }, 10), {
    type: 'compaction',
    at: 10,
    reason: 'started'
  });
  assert.deepEqual(projectLive({ type: 'compaction_end' }, 11), {
    type: 'compaction',
    at: 11,
    reason: 'ended'
  });
  assert.deepEqual(projectLive({ type: 'auto_retry_start' }, 12), {
    type: 'retry',
    at: 12,
    reason: 'started'
  });
  assert.deepEqual(projectLive({ type: 'auto_retry_end' }, 13), {
    type: 'retry',
    at: 13,
    reason: 'ended'
  });
  assert.deepEqual(projectLive({ type: 'agent_settled', aborted: true }, 14), {
    type: 'run_finished',
    at: 14,
    outcome: 'cancelled'
  });
  assert.deepEqual(projectLive({ type: 'agent_settled' }, 15), {
    type: 'run_finished',
    at: 15,
    outcome: 'completed'
  });
  assert.equal(projectLive({ type: 'unknown_record' }, 16), null);
});

test('derives terminal outcomes from abort, error, stop reasons, and unknown evidence', () => {
  assert.equal(terminalOutcome(true, 'stop', false), 'cancelled');
  assert.equal(terminalOutcome(false, 'aborted', false), 'cancelled');
  assert.equal(terminalOutcome(false, 'error', false), 'failed');
  assert.equal(terminalOutcome(false, undefined, true), 'failed');
  assert.equal(terminalOutcome(false, 'stop', false), 'completed');
  assert.equal(terminalOutcome(false, 'length', false), 'completed');
  assert.equal(terminalOutcome(false, 'toolUse', false), 'outcome_unknown');
  assert.equal(terminalOutcome(false, 'something_new', false), 'outcome_unknown');
});

test('skips optional native metadata entries without a gap', () => {
  const entries = [
    nonMessageEntry('usage', 'o1', { payload: { input: 10, output: 5 } }),
    nonMessageEntry('label', 'o2', { label: 'checkpoint' }),
    nonMessageEntry('custom', 'o3', { customType: 'private', data: { hidden: true } }),
    nonMessageEntry('custom_message', 'o4', { display: false, content: 'hidden' })
  ];

  const { events, gaps } = projectSession(entries);
  assert.deepEqual(events, []);
  assert.deepEqual(gaps, []);
});

test('stops projecting at the first unknown required native entry', () => {
  const entries = [
    nonMessageEntry('future_required', 'r1', { final_answer: '42' }),
    userEntry('u2', 'must not be projected after the gap')
  ];

  const { events, gaps, fatal } = projectSession(entries);
  assert.equal(fatal, true);
  assert.equal(gaps.length, 1);
  assert.match(gaps[0] ?? '', /unknown required native entry type: future_required/);
  assert.equal(events.length, 1);
  expectEvent(eventAt(events, 0), 'adaptation_gap');
});

test('never projects the private synthetic marker from system or custom entries', () => {
  const marker = 'PRIVATE_SYNTHETIC_MARKER_9f4c6d2e';
  const entries = [
    messageEntry('sys1', {
      role: 'system',
      content: `system prompt ${marker}`,
      sections: { preamble: `preamble ${marker}`, cwd: 'D:/private/workspace' }
    }),
    userEntry('u1', 'visible request'),
    assistantEntry('a1', [
      { type: 'text', text: 'visible answer' },
      toolCallBlock('call_1', 'bash', { command: 'echo visible' })
    ]),
    toolResultEntry('r1', 'call_1', [{ type: 'text', text: 'visible output' }]),
    messageEntry('custom1', {
      role: 'custom',
      customType: 'private-extension',
      content: `custom ${marker}`,
      display: false
    }),
    nonMessageEntry('custom', 'cu1', {
      customType: 'private-extension',
      data: { secret: marker }
    }),
    nonMessageEntry('custom_message', 'cm1', {
      customType: 'private-extension',
      content: `custom message ${marker}`,
      display: false
    }),
    messageEntry('sys2', {
      role: 'system',
      content: [{ type: 'text', text: `${marker} second system` }]
    })
  ];

  const { events, gaps } = projectSession(entries, { publishReasoning: true });
  assert.deepEqual(gaps, []);
  assert.equal(JSON.stringify({ events, gaps }).includes(marker), false);
  for (const event of events) {
    assert.equal(JSON.stringify(event).includes(marker), false);
  }

  const ids = new Set(events.map((event) => event.native_entry_id));
  for (const id of ['sys1', 'sys2', 'custom1', 'cu1', 'cm1']) {
    assert.equal(ids.has(id), false, `expected no event for ${id}`);
  }

  const tool = onlyToolEvent(events);
  const detail = tool.detail;
  assert.ok(detail);
  assert.equal(detail.content.includes(marker), false);
});

test('skips host-only bash execution without truncating later history', () => {
  const marker = 'PRIVATE_SHELL_MARKER_5e21';
  const entries = [
    userEntry('u1', 'go'),
    messageEntry('b1', {
      role: 'bashExecution',
      command: `echo ${marker}`,
      output: marker,
      exitCode: 0,
      cancelled: false,
      truncated: false
    }),
    assistantEntry('a1', 'visible answer')
  ];

  const { events, gaps, fatal } = projectSession(entries);
  assert.equal(fatal, false);
  assert.deepEqual(gaps, []);
  assert.equal(JSON.stringify(events).includes(marker), false);
  assert.ok(eventsOfType(events, 'agent_output').some((event) => event.event.text === 'visible answer'));
});

test('reports context edits without rewriting published history', () => {
  const entries = [
    userEntry('u1', 'go'),
    assistantEntry('a1', 'failed attempt', 'error'),
    assistantEntry('a2', 'replaced attempt', 'stop'),
    nonMessageEntry('context_edit', 'e1', {
      targetId: 'a1',
      replacement: null
    }),
    nonMessageEntry('context_edit', 'e2', {
      targetId: 'a2',
      replacement: { content: 'replacement text' }
    }),
    assistantEntry('a3', 'final answer', 'stop')
  ];

  const first = projectSession(entries, { settled: false });
  const second = projectSession(entries, { settled: true });
  assert.equal(first.fatal, false);
  assert.equal(second.fatal, false);
  assert.deepEqual(first.gaps, []);
  const text = eventsOfType(second.events, 'agent_output')
    .map((event) => event.event.text)
    .join('\n');
  assert.equal(text.includes('failed attempt'), true);
  assert.equal(text.includes('replaced attempt'), true);
  assert.equal(text.includes('replacement text'), false);
  assert.equal(text.includes('final answer'), true);

  const edits = eventsOfType(second.events, 'host_event').filter(
    (event) => event.event.event === 'pi.context_edit.v1'
  );
  assert.equal(edits.length, 2);
  assert.deepEqual(eventsOfType(first.events, 'agent_output'), eventsOfType(second.events, 'agent_output'));
});

test('positions an unresolved tool only after its result arrives', () => {
  const call = assistantEntry('a1', [toolCallBlock('call_1', 'read', { path: 'notes.txt' })], 'toolUse');
  const result = toolResultEntry('t1', 'call_1', [{ type: 'text', text: 'file body' }]);
  const base = [userEntry('u1', 'go'), call];
  const complete = [...base, result];

  const running = projectSession(base, { settled: false });
  assert.equal(eventsOfType(running.events, 'tool_call').length, 0);

  const settled = projectSession(complete, { settled: true });
  const tool = onlyToolEvent(settled.events);
  assert.equal(tool.event.status, 'completed');
  assert.equal(tool.native_entry_id, 'a1:tool:call_1');
  // Absolute contiguous positions: user_input(1), step started(2), tool(3).
  assert.equal(tool.native_position, 3);

  const first = projectSession(complete, { settled: false });
  const second = projectSession(complete, { settled: true });
  assert.deepEqual(first.events, second.events);
});

test('keeps positions stable when later metadata is appended', () => {
  const base = [userEntry('u1', 'go'), assistantEntry('a1', 'answer')];
  const extended = [...base, nonMessageEntry('usage', 'm1', { input: 1 })];
  const first = projectSession(base, {
    settled: true,
    nativeIndex: nativeIndexMap(base)
  });
  const second = projectSession(extended, {
    settled: true,
    nativeIndex: nativeIndexMap(extended)
  });
  const outputOf = (result: typeof first) =>
    eventsOfType(result.events, 'agent_output').map((event) => event.native_position);
  const stepOf = (result: typeof first) =>
    eventsOfType(result.events, 'step_state')
      .filter((event) => event.event.state === 'completed')
      .map((event) => event.native_position);
  assert.deepEqual(outputOf(first), outputOf(second));
  assert.deepEqual(stepOf(first), stepOf(second));
});

test('projects an unresolved tool only after terminal evidence', () => {
  const entries = [
    userEntry('u1', 'go'),
    assistantEntry('a1', [toolCallBlock('call_1', 'bash', { command: 'sleep 1' })], 'toolUse')
  ];

  const running = projectSession(entries, { settled: false });
  assert.equal(eventsOfType(running.events, 'tool_call').length, 0);
  assert.equal(
    eventsOfType(running.events, 'step_state').some((event) => event.event.state === 'completed'),
    false
  );

  const settled = projectSession(entries, { settled: true });
  assert.equal(onlyToolEvent(settled.events).event.status, 'failed');
});

test('places step completion after published host events', () => {
  const entries = [
    userEntry('u1', 'go'),
    assistantEntry('a1', 'done', 'stop'),
    nonMessageEntry('compaction', 'c1', { tokensBefore: 10, summary: 'compacted' })
  ];
  const running = projectSession(entries, { settled: false });
  const lastRunning = running.events.at(-1);
  assert.ok(lastRunning);
  assert.equal(
    eventsOfType(running.events, 'step_state').some((event) => event.event.state === 'completed'),
    false
  );

  const settled = projectSession(entries, { settled: true });
  const completed = eventsOfType(settled.events, 'step_state').find(
    (event) => event.event.state === 'completed'
  );
  assert.ok(completed);
  assert.ok(completed.native_position > lastRunning.native_position);
});

test('infers settlement only from terminal assistant evidence with all tool results', () => {
  assert.equal(inferSettled([userEntry('u1', 'go')]), false);
  assert.equal(inferSettled([userEntry('u1', 'go'), assistantEntry('a1', 'done')]), true);
  const pendingTool = [
    userEntry('u1', 'go'),
    assistantEntry('a1', [toolCallBlock('call_1', 'bash', { command: 'true' })], 'toolUse')
  ];
  assert.equal(inferSettled(pendingTool), false);
  assert.equal(
    inferSettled([...pendingTool, toolResultEntry('r1', 'call_1', [{ type: 'text', text: 'ok' }])]),
    false
  );
  assert.equal(
    inferSettled([
      ...pendingTool,
      toolResultEntry('r1', 'call_1', [{ type: 'text', text: 'ok' }]),
      assistantEntry('a2', 'done')
    ]),
    true
  );
});
