import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { rm } from 'node:fs/promises';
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
  syntheticEntries,
  turnEntries,
  writableSyntheticEntries,
  type TestEnvironment
} from './support/fake-runtime.js';

const TOKEN = 'a'.repeat(64);
const pi = await detectPiPackageEntry();
const needsPi = pi.entry ? false : (pi.reason ?? 'missing @earendil-works/pi-coding-agent');

function hostFor(env: TestEnvironment, factory: FakeRuntimeFactory): PiHostService {
  const config: PiHostConfig = {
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
    ...(pi.entry ? { piPackageEntry: pi.entry } : {}),
    runtimeFactory: factory.factory
  };
  return new PiHostService(config);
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

test('create is idempotent and denies unauthorized peers over the wire', { skip: needsPi }, async (t) => {
  const env = await createTestEnvironment();
  const factory = new FakeRuntimeFactory();
  const { host, server, port } = await startContract(env, factory);
  t.after(async () => {
    await server.close();
    await host.close();
    await rm(env.root, { recursive: true, force: true });
  });

  const alice = new PiHostClient({ port, token: TOKEN, peer: 'alice' });
  const first = await alice.create({
    op: 'create',
    workspace_id: 'ws-a',
    request_id: 'contract-create'
  });
  const second = await alice.create({
    op: 'create',
    workspace_id: 'ws-a',
    request_id: 'contract-create'
  });
  assert.deepEqual(second, first);
  assert.equal(factory.calls.length, 1);

  const bob = new PiHostClient({ port, token: TOKEN, peer: 'bob' });
  await assert.rejects(
    bob.create({ op: 'create', workspace_id: 'ws-a', request_id: 'contract-denied' }),
    hostError('grant_denied')
  );
  assert.equal(factory.calls.length, 1);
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

test('open, pagination, and detail round-trip over the wire', { skip: needsPi }, async (t) => {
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
    native_session_id: env.sessionId
  });
  assert.equal(opened.cursor, 0);

  const full = await alice.read(opened.session_id, 0, 128);
  const expected = full.events.map((entry) => entry.native_position);
  assert.equal(expected.length, 10);

  const first = await alice.read(opened.session_id, 0, 3);
  assert.deepEqual(
    first.events.map((entry) => entry.native_position),
    expected.slice(0, 3)
  );
  assert.equal(first.has_more, true);
  assert.equal(first.latest_cursor, expected.at(-1));
  assert.deepEqual(first.gaps, ['unknown required native entry type: mystery_required']);
  assert.equal(first.adaptation_complete, false);

  const positions = [...first.events.map((entry) => entry.native_position)];
  let cursor = first.next_cursor;
  for (let page = 0; page < 10; page += 1) {
    const last = await alice.read(opened.session_id, cursor, 3);
    positions.push(...last.events.map((entry) => entry.native_position));
    cursor = last.next_cursor;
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
  assert.equal(
    createHash('sha256').update(detail.content).digest('hex'),
    reference.slice('sha256/'.length)
  );
  assert.equal(detail.content.includes(PRIVATE_MARKER), false);

  const bob = new PiHostClient({ port, token: TOKEN, peer: 'bob' });
  await assert.rejects(
    bob.open({ op: 'open', workspace_id: 'ws-a', native_session_id: env.sessionId }),
    hostError('grant_denied')
  );
  await assert.rejects(bob.detail(reference), hostError('grant_denied'));
});

test('submit idempotency round-trips over the wire', { skip: needsPi }, async (t) => {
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
  const opened = await alice.open({
    op: 'open',
    workspace_id: 'ws-a',
    native_session_id: env.sessionId,
    mode: 'write',
    attestation: 'operator_closed'
  });

  const first = await alice.submit({
    op: 'submit',
    session_id: opened.session_id,
    request_id: 'contract-request',
    prompt: 'contract prompt'
  });
  assert.equal(first.state, 'completed');
  assert.equal(first.outcome, 'completed');

  const replay = await alice.submit({
    op: 'submit',
    session_id: opened.session_id,
    request_id: 'contract-request',
    prompt: 'contract prompt'
  });
  assert.equal(replay.state, 'completed');
  assert.equal(replay.attempt_id, first.attempt_id);
  assert.equal(factory.promptCount, 1);

  await assert.rejects(
    alice.submit({
      op: 'submit',
      session_id: opened.session_id,
      request_id: 'contract-request',
      prompt: 'different prompt'
    }),
    hostError('conflict')
  );
  assert.equal(factory.promptCount, 1);
});
