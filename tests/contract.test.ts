import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { PiHostClient } from '../src/client.js';
import { HostError, type HostErrorCode } from '../src/errors.js';
import { PiHostService, type PiHostConfig } from '../src/host.js';
import { LocalHostServer } from '../src/server.js';
import {
  FakeRuntimeFactory,
  PRIVATE_MARKER,
  createTestEnvironment,
  detectPiPackageEntry,
  writableSyntheticEntries,
  turnEntries,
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
  factory: FakeRuntimeFactory
): Promise<{ host: PiHostService; server: LocalHostServer; port: number }> {
  const host = hostFor(env, factory);
  const server = new LocalHostServer({ host, token: TOKEN });
  const address = await server.listen();
  return { host, server, port: address.port };
}

function sortedKeys(value: object): string[] {
  return Object.keys(value).sort();
}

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
    'gaps',
    'has_more',
    'imported_through',
    'native_head',
    'native_session_id',
    'next_import_after',
    'workspace_id'
  ]);
  assert.equal(opened.workspace_id, 'ws-a');
  assert.equal(opened.native_session_id, env.sessionId);
  assert.equal(opened.imported_through, 0);
  assert.equal(opened.has_more, true);
  assert.equal(typeof opened.native_head, 'string');
  assert.ok(opened.native_head.length > 0);
  assert.equal(opened.adaptation_complete, false);
  assert.deepEqual(opened.gaps, ['unknown required native entry type: mystery_required']);
  assert.equal(typeof opened.next_import_after, 'string');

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
  assert.equal(typeof opened.next_import_after, 'string');

  // A valid token resumes the same binding page.
  const resumed = await alice.open({
    op: 'open',
    workspace_id: 'ws-a',
    native_session_id: env.sessionId,
    mode: 'read',
    import_after: opened.next_import_after as string
  });
  assert.equal(resumed.binding_id, opened.binding_id);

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

  // Advancing the import makes the original token regress.
  await alice.read(opened.binding_id, 0, 3);
  await assert.rejects(
    alice.open({
      op: 'open',
      workspace_id: 'ws-a',
      native_session_id: env.sessionId,
      mode: 'read',
      import_after: opened.next_import_after as string
    }),
    hostError('stale_cursor')
  );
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
    type: 'tool_execution_start',
    toolCallId: 'live-tool-call',
    toolName: 'read'
  });

  const live = await alice.live(created.binding_id);
  assert.deepEqual(sortedKeys(live), ['frames', 'has_more', 'next_live_checkpoint']);
  assert.equal(live.has_more, false);
  assert.equal(typeof live.next_live_checkpoint, 'number');
  const text = live.frames.find((frame) => frame.kind === 'text_delta');
  assert.ok(text);
  assert.equal(text.transient, true);
  assert.equal(text.text, 'EPHEMERAL_DELTA');
  assert.equal(typeof text.native_checkpoint, 'number');
  assert.equal(typeof text.attempt_id, 'string');
  const toolStart = live.frames.find((frame) => frame.kind === 'tool_started');
  assert.ok(toolStart);
  assert.equal(toolStart.tool_call_id, 'live-tool-call');
  assert.equal(toolStart.status, 'running');

  const durable = await alice.read(created.binding_id, 0, 64);
  assert.deepEqual(durable.events, []);
  assert.equal(JSON.stringify(durable.events).includes('EPHEMERAL_DELTA'), false);

  // A checkpoint past the buffered frames yields nothing; frames are never replayed
  // as durable history.
  const past = await alice.live(created.binding_id, 999999);
  assert.deepEqual(past.frames, []);
});