import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { PiHostClient } from '../src/client.js';
import { decodeCheckpoint, encodeCheckpoint } from '../src/checkpoints.js';
import { HostError, type HostErrorCode } from '../src/errors.js';
import { PiHostService, type PiHostConfig } from '../src/host.js';
import { LocalHostServer } from '../src/server.js';
import type { PiSessionEntry } from '../src/types.js';
import {
  FakeRuntimeFactory,
  PRIVATE_MARKER,
  appendLinked,
  assistantEntry,
  createTestEnvironment,
  detectPiPackageEntry,
  writableSyntheticEntries,
  turnEntries,
  userEntry,
  writeSessionFixture,
  type TestEnvironment
} from './support/fake-runtime.js';

const TOKEN = 'a'.repeat(64);
const pi = await detectPiPackageEntry();
const needsPi = pi.entry ? false : (pi.reason ?? 'missing @earendil-works/pi-coding-agent');

function configFor(env: TestEnvironment, factory: FakeRuntimeFactory, instanceId = 'contract'): PiHostConfig {
  return {
    workspaces: [
      {
        id: 'ws-a',
        title: 'Workspace A',
        path: env.workspace,
        read_peers: ['alice'],
        continue_peers: ['alice'],
        create_peers: ['alice']
      },
      {
        id: 'ws-b',
        title: 'Workspace B',
        path: env.otherWorkspace,
        read_peers: ['bob'],
        continue_peers: [],
        create_peers: []
      }
    ],
    sessionDir: env.sessionDir,
    agentDir: env.agentDir,
    stateDir: env.stateDir,
    piCli: 'fake-pi-not-executed',
    instanceId,
    ...(pi.entry ? { piPackageEntry: pi.entry } : {}),
    runtimeFactory: factory.factory
  };
}

function hostFor(env: TestEnvironment, factory: FakeRuntimeFactory): PiHostService {
  return new PiHostService(configFor(env, factory));
}

function hostError(code: HostErrorCode) {
  return (error: unknown): boolean => {
    assert.ok(error instanceof HostError, `expected HostError, received ${String(error)}`);
    assert.equal(error.code, code);
    return true;
  };
}

async function startContract(
  env: TestEnvironment,
  factory: FakeRuntimeFactory,
  publishLiveReasoning = false
): Promise<{ host: PiHostService; server: LocalHostServer; port: number }> {
  const host = new PiHostService({ ...configFor(env, factory), publishLiveReasoning });
  const server = new LocalHostServer({ host, token: TOKEN });
  const address = await server.listen();
  return { host, server, port: address.port };
}

function sortedKeys(value: object): string[] {
  return Object.keys(value).sort();
}

// Builds a settled linear history of `pairs` user/assistant turns. Each turn
// projects four events (user_input, step started, agent_output, step completed),
// so 20 pairs yield 80 native positions, past the 64-entry import page limit.
function bulkSessionEntries(pairs: number): PiSessionEntry[] {
  const entries: PiSessionEntry[] = [];
  for (let index = 0; index < pairs; index += 1) {
    entries.push(userEntry(`bulk-user-${index}`, `bulk question ${index}`));
    entries.push(assistantEntry(`bulk-assistant-${index}`, `bulk answer ${index}`, 'stop'));
  }
  return appendLinked([], ...entries);
}

function positionsOf(events: ReadonlyArray<{ native_position: number }>): number[] {
  return events.map((entry) => entry.native_position);
}

test('an empty history omits its cut and reopens at position zero', { skip: needsPi }, async (t) => {
  const env = await createTestEnvironment();
  const factory = new FakeRuntimeFactory({ sessionId: env.sessionId });
  const { host, server, port } = await startContract(env, factory);
  t.after(async () => {
    await server.close();
    await host.close();
    await rm(env.root, { recursive: true, force: true });
  });
  await writeSessionFixture(env.sessionFile, env.sessionId, env.workspace, []);
  const client = new PiHostClient({ port, token: TOKEN, peer: 'alice' });
  const request = { op: 'open', native_session_id: env.sessionId, mode: 'read' } as const;
  const opened = await client.open(request);
  assert.equal(opened.native_head, undefined);
  assert.equal(decodeCheckpoint(opened.imported_through), 0);
  assert.equal(opened.has_more, false);
  assert.deepEqual(opened.entries, []);
  assert.deepEqual(await client.open(request), opened);
});

test('local adapter rejects a token mismatch', async (t) => {
  const env = await createTestEnvironment();
  const factory = new FakeRuntimeFactory({ sessionId: env.sessionId });
  const { host, server, port } = await startContract(env, factory);
  t.after(async () => {
    await server.close();
    await host.close();
    await rm(env.root, { recursive: true, force: true });
  });

  const client = new PiHostClient({ port, token: 'b'.repeat(64), peer: 'alice' });
  await assert.rejects(client.catalog(), hostError('authentication'));
});

test('local adapter refuses to bind a non-loopback address', async (t) => {
  const env = await createTestEnvironment();
  const factory = new FakeRuntimeFactory({ sessionId: env.sessionId });
  const host = hostFor(env, factory);
  t.after(async () => {
    await host.close();
    await rm(env.root, { recursive: true, force: true });
  });

  const server = new LocalHostServer({ host, token: TOKEN, address: '0.0.0.0' });
  await assert.rejects(server.listen(), hostError('invalid_request'));
});

test('describe returns the frozen RPC v1 shape with stable host identity', { skip: needsPi }, async (t) => {
  const env = await createTestEnvironment();
  const factory = new FakeRuntimeFactory({ sessionId: env.sessionId });
  const { host, server, port } = await startContract(env, factory);
  const restartedHost = new PiHostService(configFor(env, new FakeRuntimeFactory({ sessionId: env.sessionId })));
  t.after(async () => {
    await server.close();
    await host.close();
    await restartedHost.close();
    await rm(env.root, { recursive: true, force: true });
  });

  const alice = new PiHostClient({ port, token: TOKEN, peer: 'alice' });
  const described = await alice.describe();
  assert.deepEqual(sortedKeys(described), [
    'constraints',
    'display_name',
    'host_ref',
    'instance_id',
    'operations'
  ]);
  assert.equal(described.instance_id, 'contract');
  assert.match(described.host_ref, /^pi-rovewire:[a-f0-9]{24}$/);
  assert.equal(described.host_ref.includes(env.workspace), false);
  assert.equal(described.host_ref.includes(env.sessionDir), false);
  assert.deepEqual(described.operations, [
    'catalog',
    'open',
    'create',
    'read',
    'submit',
    'live',
    'cancel',
    'detail',
    'lookup'
  ]);
  assert.deepEqual(described.constraints, {
    import: { max_entries: 64, max_bytes: 1048576, max_partial_ms: 900000 },
    live: { supported: true, mode: 'ephemeral' },
    busy: { behavior: 'reject' },
    cancel: { supported: true },
    create_session: { routing: 'explicit_required' }
  });

  // Reopening the same data/agent/session dirs with the same instance id must
  // find the original identity, and a different id must not.
  const restarted = restartedHost.describe();
  assert.equal(restarted.instance_id, described.instance_id);
  assert.equal(restarted.host_ref, described.host_ref);
  const other = new PiHostService(configFor(env, factory, 'other-instance')).describe();
  assert.notEqual(other.host_ref, described.host_ref);
});

test('catalog is filtered by peer over the wire', { skip: needsPi }, async (t) => {
  const env = await createTestEnvironment();
  const factory = new FakeRuntimeFactory({ sessionId: env.sessionId });
  const { host, server, port } = await startContract(env, factory);
  t.after(async () => {
    await server.close();
    await host.close();
    await rm(env.root, { recursive: true, force: true });
  });

  const alice = new PiHostClient({ port, token: TOKEN, peer: 'alice', timeoutMs: 120_000 });
  const catalog = await alice.catalog();
  assert.deepEqual(
    catalog.workspaces.map((workspace) => workspace.workspace_id),
    ['ws-a']
  );
  assert.equal(catalog.sessions.length, 1);
  assert.equal(catalog.sessions[0]?.native_session_id, env.sessionId);

  const carol = new PiHostClient({ port, token: TOKEN, peer: 'carol', timeoutMs: 120_000 });
  const hidden = await carol.catalog();
  assert.deepEqual(hidden.workspaces, []);
  assert.deepEqual(hidden.sessions, []);
});

test('open, read, and detail match the frozen shapes and paginate', { skip: needsPi }, async (t) => {
  const env = await createTestEnvironment();
  const factory = new FakeRuntimeFactory({ sessionId: env.sessionId });
  const { host, server, port } = await startContract(env, factory);
  t.after(async () => {
    await server.close();
    await host.close();
    await rm(env.root, { recursive: true, force: true });
  });

  const alice = new PiHostClient({ port, token: TOKEN, peer: 'alice' });
  const opened = await alice.open({
    op: 'open',
    workspace_id: 'ws-a',
    native_session_id: env.sessionId,
    mode: 'read'
  });
  assert.deepEqual(sortedKeys(opened), [
    'adaptation_complete',
    'binding_id',
    'entries',
    'gaps',
    'has_more',
    'imported_through',
    'native_head',
    'native_session_id',
    'workspace_id'
  ]);
  assert.equal(opened.workspace_id, 'ws-a');
  assert.equal(opened.native_session_id, env.sessionId);
  // Checkpoints are opaque strings on the wire; this session imports fully on open.
  assert.equal(typeof opened.imported_through, 'string');
  assert.equal(decodeCheckpoint(opened.imported_through), 10);
  assert.equal(opened.has_more, false);
  assert.equal(opened.next_import_after, undefined);
  assert.ok(typeof opened.native_head === 'string' && opened.native_head.length > 0);
  assert.equal(opened.adaptation_complete, false);
  assert.deepEqual(opened.gaps, ['unknown required native entry type: mystery_required']);
  // The first import page carries the whole ten-event history, positions 1..10.
  assert.equal(opened.entries.length, 10);
  assert.deepEqual(positionsOf(opened.entries), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

  const full = await alice.read(opened.binding_id, 0, 128);
  assert.deepEqual(sortedKeys(full), [
    'adaptation_complete',
    'events',
    'gaps',
    'has_more',
    'next_native_position'
  ]);
  const expected = full.events.map((entry) => entry.native_position);
  assert.equal(expected.length, 10);
  assert.equal(full.has_more, false);
  assert.equal(full.adaptation_complete, false);
  assert.deepEqual(full.gaps, ['unknown required native entry type: mystery_required']);
  for (const entry of full.events) {
    assert.deepEqual(sortedKeys(entry).sort(), ['event', 'native_entry_id', 'native_position']);
    assert.equal(typeof entry.native_entry_id, 'string');
    assert.equal(typeof entry.native_position, 'number');
  }

  const first = await alice.read(opened.binding_id, 0, 3);
  assert.deepEqual(
    first.events.map((entry) => entry.native_position),
    expected.slice(0, 3)
  );
  assert.equal(first.has_more, true);

  const positions = [...first.events.map((entry) => entry.native_position)];
  let cursor = first.next_native_position;
  for (let page = 0; page < 10; page += 1) {
    const last = await alice.read(opened.binding_id, cursor, 3);
    positions.push(...last.events.map((entry) => entry.native_position));
    cursor = last.next_native_position;
    if (!last.has_more) break;
  }
  assert.deepEqual(positions, expected);

  assert.equal(JSON.stringify(full.events).includes(PRIVATE_MARKER), false);
  const tool = full.events.find((entry) => entry.event.type === 'tool_call');
  if (!tool || tool.event.type !== 'tool_call') throw new Error('missing tool event');
  assert.equal(tool.event.summary, 'Tool call read: completed');
  assert.ok(tool.event.detail_ref);

  const reference = tool.event.detail_ref as string;
  const detail = await alice.detail(reference);
  assert.deepEqual(sortedKeys(detail), ['content', 'digest', 'reference']);
  assert.equal(detail.reference, reference);
  assert.equal(createHash('sha256').update(detail.content).digest('hex'), detail.digest);
  assert.equal(`sha256/${detail.digest}`, reference);
  assert.equal(detail.content.includes(PRIVATE_MARKER), false);

  const bob = new PiHostClient({ port, token: TOKEN, peer: 'bob' });
  await assert.rejects(
    bob.open({ op: 'open', workspace_id: 'ws-a', native_session_id: env.sessionId }),
    hostError('grant_denied')
  );
  await assert.rejects(bob.detail(reference), hostError('grant_denied'));
});

test('submit idempotency, conflict, and session_busy map over the wire', { skip: needsPi }, async (t) => {
  const env = await createTestEnvironment();
  let turn = 0;
  const factory = new FakeRuntimeFactory({
    sessionId: env.sessionId,
    entries: writableSyntheticEntries(),
    onPrompt: (message, runtime) => {
      turn += 1;
      runtime.append(...turnEntries(turn, message));
      runtime.settle({ type: 'agent_settled', aborted: false });
    }
  });
  const { host, server, port } = await startContract(env, factory);
  t.after(async () => {
    await server.close();
    await host.close();
    await rm(env.root, { recursive: true, force: true });
  });

  const alice = new PiHostClient({ port, token: TOKEN, peer: 'alice' });

  // A read-only binding refuses submission with the typed busy mapping.
  const readOnly = await alice.open({
    op: 'open',
    workspace_id: 'ws-a',
    native_session_id: env.sessionId,
    mode: 'read'
  });
  await assert.rejects(
    alice.submit({
      op: 'submit',
      session_id: readOnly.binding_id,
      request_id: 'read-only-submit',
      prompt: 'must not run'
    }),
    hostError('session_busy')
  );
  assert.equal(factory.promptCount, 0);

  const opened = await alice.open({
    op: 'open',
    workspace_id: 'ws-a',
    native_session_id: env.sessionId,
    mode: 'continue'
  });
  const first = await alice.submit({
    op: 'submit',
    session_id: opened.binding_id,
    request_id: 'contract-request',
    prompt: 'contract prompt'
  });
  assert.deepEqual(sortedKeys(first), ['cursor', 'events', 'gaps', 'outcome', 'state']);
  assert.equal(first.state, 'completed');
  assert.equal(first.outcome, 'completed');

  const replay = await alice.submit({
    op: 'submit',
    session_id: opened.binding_id,
    request_id: 'contract-request',
    prompt: 'contract prompt'
  });
  assert.equal(replay.state, 'completed');
  assert.equal(factory.promptCount, 1);

  await assert.rejects(
    alice.submit({
      op: 'submit',
      session_id: opened.binding_id,
      request_id: 'contract-request',
      prompt: 'different prompt'
    }),
    hostError('conflict')
  );
  assert.equal(factory.promptCount, 1);

  const secondText = await alice.submit({
    op: 'submit',
    session_id: opened.binding_id,
    request_id: 'contract-request-2',
    prompt: 'contract prompt'
  });
  assert.equal(secondText.state, 'completed');
  assert.equal(factory.promptCount, 2);
});

test('a live attempt makes a second submit session_busy without a second prompt', { skip: needsPi }, async (t) => {
  const env = await createTestEnvironment();
  const factory = new FakeRuntimeFactory({
    sessionId: env.sessionId,
    entries: writableSyntheticEntries(),
    onPrompt: (message, runtime) => {
      runtime.append(...turnEntries(1, message));
      // Deliberately do not settle: the live attempt must block a second submit.
    }
  });
  const { host, server, port } = await startContract(env, factory);
  t.after(async () => {
    await server.close();
    await host.close();
    await rm(env.root, { recursive: true, force: true });
  });

  const alice = new PiHostClient({ port, token: TOKEN, peer: 'alice' });
  const opened = await alice.open({
    op: 'open',
    workspace_id: 'ws-a',
    native_session_id: env.sessionId,
    mode: 'continue'
  });
  const pending = alice.submit({
    op: 'submit',
    session_id: opened.binding_id,
    request_id: 'busy-first',
    prompt: 'slow first turn'
  });
  for (let attempt = 0; attempt < 3000 && factory.promptCount < 1; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  assert.equal(factory.promptCount, 1);

  await assert.rejects(
    alice.submit({
      op: 'submit',
      session_id: opened.binding_id,
      request_id: 'busy-second',
      prompt: 'second turn must not run'
    }),
    hostError('session_busy')
  );
  assert.equal(factory.promptCount, 1);

  factory.lastRuntime?.settle({ type: 'agent_settled', aborted: false });
  const firstResult = await pending;
  assert.equal(firstResult.state, 'completed');
  assert.equal(factory.promptCount, 1);
});

test('import_after resume tokens validate binding, regression, and window', { skip: needsPi }, async (t) => {
  const env = await createTestEnvironment();
  const factory = new FakeRuntimeFactory({ sessionId: env.sessionId });
  // Replace the small fixture with a history larger than one 64-entry import page.
  await writeSessionFixture(env.sessionFile, env.sessionId, env.workspace, bulkSessionEntries(20));
  const { host, server, port } = await startContract(env, factory);
  t.after(async () => {
    await server.close();
    await host.close();
    await rm(env.root, { recursive: true, force: true });
  });

  const alice = new PiHostClient({ port, token: TOKEN, peer: 'alice' });
  const opened = await alice.open({
    op: 'open',
    workspace_id: 'ws-a',
    native_session_id: env.sessionId,
    mode: 'read'
  });
  assert.equal(opened.has_more, true);
  assert.equal(typeof opened.next_import_after, 'string');
  assert.equal(opened.entries.length, 64);
  assert.equal(decodeCheckpoint(opened.imported_through), 64);
  assert.deepEqual(
    positionsOf(opened.entries),
    Array.from({ length: 64 }, (_, index) => index + 1)
  );
  const firstToken = opened.next_import_after as string;

  // A valid token resumes the same binding past the first page.
  const resumed = await alice.open({
    op: 'open',
    workspace_id: 'ws-a',
    native_session_id: env.sessionId,
    mode: 'read',
    import_after: firstToken
  });
  assert.equal(resumed.binding_id, opened.binding_id);
  assert.equal(resumed.has_more, false);
  assert.equal(resumed.next_import_after, undefined);
  const resumedPositions = positionsOf(resumed.entries);
  assert.equal(resumedPositions[0], 65);
  assert.equal(decodeCheckpoint(resumed.imported_through), resumedPositions.at(-1));

  const elapsed = Buffer.from(
    JSON.stringify({
      v: 1,
      binding_id: opened.binding_id,
      position: 0,
      deadline: Date.now() - 1
    }),
    'utf8'
  ).toString('base64url');
  await assert.rejects(
    alice.open({
      op: 'open',
      workspace_id: 'ws-a',
      native_session_id: env.sessionId,
      mode: 'read',
      import_after: elapsed
    }),
    hostError('stale_cursor')
  );

  const foreign = Buffer.from(
    JSON.stringify({ v: 1, binding_id: 'pi-other-binding', position: 0, deadline: Date.now() + 900000 }),
    'utf8'
  ).toString('base64url');
  await assert.rejects(
    alice.open({
      op: 'open',
      workspace_id: 'ws-a',
      native_session_id: env.sessionId,
      mode: 'read',
      import_after: foreign
    }),
    hostError('invalid_request')
  );

  // The first-page token now points behind the advanced import watermark.
  await assert.rejects(
    alice.open({
      op: 'open',
      workspace_id: 'ws-a',
      native_session_id: env.sessionId,
      mode: 'read',
      import_after: firstToken
    }),
    hostError('stale_cursor')
  );
});

test('open pages a large native history and resumes without duplicates', { skip: needsPi }, async (t) => {
  const env = await createTestEnvironment();
  const factory = new FakeRuntimeFactory({ sessionId: env.sessionId });
  await writeSessionFixture(env.sessionFile, env.sessionId, env.workspace, bulkSessionEntries(20));
  const { host, server, port } = await startContract(env, factory);
  t.after(async () => {
    await server.close();
    await host.close();
    await rm(env.root, { recursive: true, force: true });
  });

  const alice = new PiHostClient({ port, token: TOKEN, peer: 'alice' });

  // max_entries: 0 imports nothing but still reports the native remainder.
  const empty = await alice.open({
    op: 'open',
    workspace_id: 'ws-a',
    native_session_id: env.sessionId,
    mode: 'read',
    max_entries: 0
  });
  assert.deepEqual(empty.entries, []);
  assert.equal(empty.has_more, true);
  assert.equal(typeof empty.next_import_after, 'string');
  assert.equal(decodeCheckpoint(empty.imported_through), 0);

  // A normal open returns the first 64 entries and a resume token.
  const first = await alice.open({
    op: 'open',
    workspace_id: 'ws-a',
    native_session_id: env.sessionId,
    mode: 'read'
  });
  assert.equal(first.entries.length, 64);
  assert.equal(first.has_more, true);
  assert.equal(typeof first.next_import_after, 'string');

  // Resuming yields the remaining entries and clears has_more.
  const rest = await alice.open({
    op: 'open',
    workspace_id: 'ws-a',
    native_session_id: env.sessionId,
    mode: 'read',
    import_after: first.next_import_after as string
  });
  assert.equal(rest.has_more, false);
  assert.equal(rest.next_import_after, undefined);
  assert.ok(rest.entries.length > 0);

  const combined = [...first.entries, ...rest.entries];
  assert.ok(combined.length > 64, 'the history must span more than one import page');
  const positions = positionsOf(combined);
  assert.deepEqual(positions, Array.from({ length: combined.length }, (_, index) => index + 1));
  const ids = combined.map((entry) => entry.native_entry_id);
  assert.equal(new Set(ids).size, ids.length, 'import pages must not duplicate entries');
});


test('unsupported typed interaction input is rejected as plain prompt text', { skip: needsPi }, async (t) => {
  const env = await createTestEnvironment();
  const factory = new FakeRuntimeFactory({
    sessionId: env.sessionId,
    entries: writableSyntheticEntries(),
    onPrompt: (message, runtime) => {
      runtime.append(...turnEntries(1, message));
      runtime.settle({ type: 'agent_settled', aborted: false });
    }
  });
  const { host, server, port } = await startContract(env, factory);
  t.after(async () => {
    await server.close();
    await host.close();
    await rm(env.root, { recursive: true, force: true });
  });

  const alice = new PiHostClient({ port, token: TOKEN, peer: 'alice' });
  const opened = await alice.open({
    op: 'open',
    workspace_id: 'ws-a',
    native_session_id: env.sessionId,
    mode: 'continue'
  });
  for (const prompt of ['/help me', '@README.md summarise', 'attach [attachment:notes.txt]']) {
    await assert.rejects(
      alice.submit({
        op: 'submit',
        session_id: opened.binding_id,
        request_id: `typed-${prompt.length}`,
        prompt
      }),
      hostError('unsupported_capability')
    );
  }
  assert.equal(factory.promptCount, 0);

  // Plain prose that merely mentions an address is still a prompt, not a typed
  // reference.
  const result = await alice.submit({
    op: 'submit',
    session_id: opened.binding_id,
    request_id: 'plain-email',
    prompt: 'mail me at foo@example.com about the build'
  });
  assert.equal(result.state, 'completed');
  assert.equal(factory.promptCount, 1);
});

test('live frames are ephemeral and never enter the durable read', { skip: needsPi }, async (t) => {
  const env = await createTestEnvironment();
  const factory = new FakeRuntimeFactory({ sessionId: env.sessionId, entries: [] });
  const { host, server, port } = await startContract(env, factory, true);
  t.after(async () => {
    await server.close();
    await host.close();
    await rm(env.root, { recursive: true, force: true });
  });

  const alice = new PiHostClient({ port, token: TOKEN, peer: 'alice' });
  const created = await alice.create({
    op: 'create',
    workspace_id: 'ws-a',
    request_id: 'live-create',
    profile_json: JSON.stringify({
      schema: 'rovewire.agent-profile.v1',
      workspace_id: 'ws-a',
      approval_policy: 'never',
      streaming: 'final_only',
      mcp: 'disabled'
    })
  });
  assert.equal(created.has_more, false);
  assert.equal(created.adaptation_complete, true);
  assert.deepEqual(created.gaps, []);

  await writeSessionFixture(
    join(env.sessionDir, `${created.native_session_id}.jsonl`),
    created.native_session_id,
    env.workspace,
    []
  );

  const runtime = factory.lastRuntime;
  assert.ok(runtime);
  runtime.emit({
    type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', delta: 'EPHEMERAL_DELTA' }
  });
  runtime.emit({
    type: 'message_update',
    assistantMessageEvent: { type: 'thinking_delta', delta: 'EPHEMERAL_REASONING' }
  });
  runtime.emit({
    type: 'tool_execution_start',
    toolCallId: 'live-tool-call',
    toolName: 'read'
  });

  const live = await alice.live(created.binding_id);
  assert.deepEqual(sortedKeys(live), ['frames', 'has_more', 'next_live_checkpoint']);
  assert.equal(live.has_more, false);
  assert.equal(typeof live.next_live_checkpoint, 'string');
  assert.ok(live.frames.length >= 2);
  const allowedFrameKeys = new Set([
    'kind',
    'attempt_id',
    'tool_call_id',
    'native_checkpoint',
    'transient',
    'text',
    'status',
    'outcome'
  ]);
  // Every frame field is pinned: the Gateway deserializes native_checkpoint as an
  // opaque string and transient as a bool, so a numeric checkpoint breaks live.
  for (const frame of live.frames) {
    for (const key of Object.keys(frame)) {
      assert.equal(allowedFrameKeys.has(key), true, `unexpected frame field ${key}`);
    }
    assert.equal(typeof frame.kind, 'string');
    assert.equal(typeof frame.attempt_id, 'string');
    assert.equal(frame.transient, true);
    assert.equal(typeof frame.native_checkpoint, 'string');
    assert.equal(Number.isInteger(decodeCheckpoint(frame.native_checkpoint)), true);
    if (frame.tool_call_id !== undefined) assert.equal(typeof frame.tool_call_id, 'string');
    if (frame.text !== undefined) assert.equal(typeof frame.text, 'string');
    if (frame.status !== undefined) assert.equal(typeof frame.status, 'string');
    if (frame.outcome !== undefined) assert.equal(typeof frame.outcome, 'string');
  }
  // Frame checkpoints are strictly increasing opaque strings ending at the token.
  const decoded = live.frames.map((frame) => decodeCheckpoint(frame.native_checkpoint) as number);
  assert.deepEqual(decoded, [...decoded].sort((left, right) => left - right));
  assert.equal(new Set(decoded).size, decoded.length);
  assert.equal(decodeCheckpoint(live.next_live_checkpoint as string), decoded.at(-1));

  const text = live.frames.find((frame) => frame.kind === 'text_delta');
  assert.ok(text);
  assert.equal(text.transient, true);
  assert.equal(text.text, 'EPHEMERAL_DELTA');
  assert.equal(live.frames.find((frame) => frame.kind === 'thinking_delta')?.text, 'EPHEMERAL_REASONING');
  const toolStart = live.frames.find((frame) => frame.kind === 'tool_started');
  assert.ok(toolStart);
  assert.equal(toolStart.tool_call_id, 'live-tool-call');
  assert.equal(toolStart.status, 'running');
  assert.equal(toolStart.text, 'read');

  const durable = await alice.read(created.binding_id, 0, 64);
  assert.deepEqual(durable.events, []);
  assert.equal(JSON.stringify(durable.events).includes('EPHEMERAL_DELTA'), false);
  assert.equal(JSON.stringify(durable.events).includes('EPHEMERAL_REASONING'), false);

  // A checkpoint past the buffered frames yields nothing; frames are never replayed
  // as durable history.
  const past = await alice.live(created.binding_id, encodeCheckpoint(999999));
  assert.deepEqual(past.frames, []);
});
test('a live resume cycle delivers each ephemeral frame exactly once', { skip: needsPi }, async (t) => {
  const env = await createTestEnvironment();
  const factory = new FakeRuntimeFactory({ sessionId: env.sessionId, entries: [] });
  const { host, server, port } = await startContract(env, factory);
  t.after(async () => {
    await server.close();
    await host.close();
    await rm(env.root, { recursive: true, force: true });
  });

  const alice = new PiHostClient({ port, token: TOKEN, peer: 'alice' });
  const created = await alice.create({
    op: 'create',
    workspace_id: 'ws-a',
    request_id: 'live-resume-create',
    profile_json: JSON.stringify({
      schema: 'rovewire.agent-profile.v1',
      workspace_id: 'ws-a',
      approval_policy: 'never',
      streaming: 'final_only',
      mcp: 'disabled'
    })
  });

  const runtime = factory.lastRuntime;
  assert.ok(runtime);
  const expected = ['DELTA_0', 'DELTA_1', 'DELTA_2', 'DELTA_3', 'DELTA_4'];
  for (const delta of expected) {
    runtime.emit({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', delta }
    });
  }

  const seen: string[] = [];
  let checkpoint: string | undefined;
  let batches = 0;
  for (let guard = 0; guard < 10; guard += 1) {
    const batch = await alice.live(created.binding_id, checkpoint, 2);
    batches += 1;
    for (const frame of batch.frames) {
      assert.equal(frame.transient, true);
      assert.equal(typeof frame.native_checkpoint, 'string');
      if (frame.text !== undefined) seen.push(frame.text);
    }
    if (batch.next_live_checkpoint !== undefined) {
      assert.equal(typeof batch.next_live_checkpoint, 'string');
    }
    if (!batch.has_more) break;
    checkpoint = batch.next_live_checkpoint;
    assert.equal(typeof checkpoint, 'string', 'has_more requires a resume checkpoint');
  }

  assert.deepEqual(seen, expected);
  assert.equal(new Set(seen).size, seen.length, 'each ephemeral frame must be delivered once');
  assert.ok(batches >= 2, 'the cycle must span more than one live page');
});

test('catalog pins the session timestamp and workspace access shapes', { skip: needsPi }, async (t) => {
  const env = await createTestEnvironment();
  const factory = new FakeRuntimeFactory({ sessionId: env.sessionId });
  const { host, server, port } = await startContract(env, factory);
  t.after(async () => {
    await server.close();
    await host.close();
    await rm(env.root, { recursive: true, force: true });
  });

  const alice = new PiHostClient({ port, token: TOKEN, peer: 'alice' });
  const catalog = await alice.catalog();
  assert.equal(catalog.workspaces.length, 1);
  const workspace = catalog.workspaces[0];
  assert.ok(workspace);
  assert.deepEqual(sortedKeys(workspace), [
    'can_continue',
    'can_create',
    'can_read',
    'title',
    'workspace_id'
  ]);
  assert.equal(typeof workspace.can_read, 'boolean');
  assert.equal(typeof workspace.can_continue, 'boolean');
  assert.equal(typeof workspace.can_create, 'boolean');

  assert.equal(catalog.sessions.length, 1);
  const session = catalog.sessions[0];
  assert.ok(session);
  assert.deepEqual(sortedKeys(session), [
    'busy',
    'created_at',
    'message_count',
    'modified_at',
    'native_session_id',
    'title',
    'workspace_id'
  ]);
  // The adapter emits ISO-8601 timestamp strings (not epoch numbers), matching the
  // Gateway's `String` fields on HostCatalogSession.
  assert.equal(typeof session.created_at, 'string');
  assert.equal(typeof session.modified_at, 'string');
  assert.equal(Number.isNaN(Date.parse(session.created_at)), false);
  assert.equal(new Date(session.created_at).toISOString(), session.created_at);
  assert.equal(Number.isNaN(Date.parse(session.modified_at)), false);
  assert.equal(new Date(session.modified_at).toISOString(), session.modified_at);
  assert.equal(typeof session.message_count, 'number');
  assert.equal(typeof session.busy, 'boolean');
});
