import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, readdir, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { HostError, type HostErrorCode } from '../src/errors.js';
import type { LeaseAttestation } from '../src/lease.js';
import { PiHostService, type Binding, type PiHostConfig } from '../src/host.js';
import { isSafeId, safeLabel } from '../src/canonical.js';
import type { RequestRecord } from '../src/types.js';
import {
  FakeRuntime,
  FakeRuntimeFactory,
  PRIVATE_MARKER,
  appendLinked,
  assistantEntry,
  createTestEnvironment,
  detectPiPackageEntry,
  readDetailFiles,
  syntheticEntries,
  toolResultEntry,
  turnEntries,
  userEntry,
  writableSyntheticEntries,
  writeSessionFixture,
  type TestEnvironment
} from './support/fake-runtime.js';

const pi = await detectPiPackageEntry();
const needsPi = pi.entry ? false : (pi.reason ?? 'missing @earendil-works/pi-coding-agent');

function hostFor(
  env: TestEnvironment,
  factory: FakeRuntimeFactory,
  overrides: Partial<PiHostConfig> = {}
): PiHostService {
  return new PiHostService({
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
    runtimeFactory: factory.factory,
    ...overrides
  });
}

function hostError(code: HostErrorCode) {
  return (error: unknown): boolean => {
    assert.ok(error instanceof HostError, `expected HostError, received ${String(error)}`);
    assert.equal(error.code, code);
    return true;
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForAttempt(
  host: PiHostService,
  peer: string,
  sessionId: string,
  requestId: string
): Promise<string> {
  for (let attempt = 0; attempt < 5000; attempt += 1) {
    const record = await host.lookup(peer, sessionId, requestId);
    if (record?.attempt_id) return record.attempt_id;
    await delay(2);
  }
  throw new Error(`request ${requestId} never reached the running state`);
}

async function waitForPrompt(
  getRuntime: () => FakeRuntime | undefined,
  expected = 1
): Promise<void> {
  for (let attempt = 0; attempt < 5000; attempt += 1) {
    const runtime = getRuntime();
    if (runtime && runtime.promptCalls.length >= expected) return;
    await delay(2);
  }
  throw new Error(`prompt was not called ${expected} time(s)`);
}

async function openSession(
  host: PiHostService,
  env: TestEnvironment,
  peer = 'alice',
  mode: 'read' | 'continue' = 'read'
): Promise<{ sessionId: string; cursor: number }> {
  const opened = await host.open(peer, {
    workspace_id: 'ws-a',
    native_session_id: env.sessionId,
    ...(mode === 'continue' ? { mode } : {})
  });
  return { sessionId: opened.session_id, cursor: opened.cursor };
}

test('catalog exposes only workspaces and sessions readable by the peer', { skip: needsPi }, async (t) => {
  const env = await createTestEnvironment();
  const factory = new FakeRuntimeFactory({ sessionId: env.sessionId });
  const host = hostFor(env, factory);
  t.after(async () => {
    await host.close();
    await rm(env.root, { recursive: true, force: true });
  });

  const alice = await host.catalog('alice');
  assert.deepEqual(
    alice.workspaces.map((workspace) => workspace.workspace_id),
    ['ws-a']
  );
  assert.equal(alice.workspaces[0]?.can_read, true);
  assert.equal(alice.workspaces[0]?.can_continue, true);
  assert.equal(alice.workspaces[0]?.can_create, true);
  assert.equal(alice.sessions.length, 1);
  assert.equal(alice.sessions[0]?.native_session_id, env.sessionId);
  assert.equal(alice.sessions[0]?.workspace_id, 'ws-a');

  const bob = await host.catalog('bob');
  assert.deepEqual(
    bob.workspaces.map((workspace) => workspace.workspace_id),
    ['ws-b']
  );
  assert.equal(bob.workspaces[0]?.can_read, true);
  assert.equal(bob.workspaces[0]?.can_continue, false);
  assert.equal(bob.workspaces[0]?.can_create, false);
  assert.deepEqual(bob.sessions, []);

  const carol = await host.catalog('carol');
  assert.deepEqual(carol.workspaces, []);
  assert.deepEqual(carol.sessions, []);
});

test('read and write opens report cursor zero; only write open takes a lease', { skip: needsPi }, async (t) => {
  const env = await createTestEnvironment();
  const factory = new FakeRuntimeFactory({ sessionId: env.sessionId });
  const host = hostFor(env, factory);
  t.after(async () => {
    await host.close();
    await rm(env.root, { recursive: true, force: true });
  });

  const readOpen = await host.open('alice', {
    workspace_id: 'ws-a',
    native_session_id: env.sessionId,
    mode: 'read'
  });
  assert.equal(readOpen.cursor, 0);
  assert.equal(readOpen.busy, false);
  await assert.rejects(
    readdir(join(env.stateDir, 'leases')),
    (error: NodeJS.ErrnoException) => error.code === 'ENOENT'
  );

  const writeOpen = await host.open('alice', {
    workspace_id: 'ws-a',
    native_session_id: env.sessionId,
    mode: 'continue',
    
  });
  assert.equal(writeOpen.session_id, readOpen.session_id);
  assert.equal(writeOpen.cursor, 0);

  const leaseFiles = await readdir(join(env.stateDir, 'leases'));
  assert.equal(leaseFiles.length, 1);
  const lease = JSON.parse(
    await readFile(join(env.stateDir, 'leases', leaseFiles[0] as string), 'utf8')
  ) as { session_id: string; attestation: string };
  assert.equal(lease.session_id, readOpen.session_id);
  assert.equal(lease.attestation, 'adapter_created');
});

test(
  'full history projects events, omits private markers, and serves digest details',
  { skip: needsPi },
  async (t) => {
    const env = await createTestEnvironment();
    const factory = new FakeRuntimeFactory({ sessionId: env.sessionId });
    const host = hostFor(env, factory);
    t.after(async () => {
      await host.close();
      await rm(env.root, { recursive: true, force: true });
    });

    const { sessionId, cursor } = await openSession(host, env);
    assert.equal(cursor, 0);

    const read = await host.read('alice', sessionId, 0, 128);
    assert.equal(read.events.length, 10);
    assert.equal(read.next_cursor, 10);
    assert.equal(read.latest_cursor, 10);
    assert.equal(read.has_more, false);
    assert.equal(read.busy, false);
    assert.equal(read.adaptation_complete, false);
    assert.deepEqual(read.live, []);
    assert.deepEqual(read.gaps, ['unknown required native entry type: mystery_required']);

    const serialized = JSON.stringify({ events: read.events, gaps: read.gaps, live: read.live });
    assert.equal(serialized.includes(PRIVATE_MARKER), false);

    const tool = read.events.find((entry) => entry.event.type === 'tool_call');
    assert.ok(tool);
    if (!tool || tool.event.type !== 'tool_call') throw new Error('missing tool event');
    assert.equal(tool.event.name, 'read');
    assert.equal(tool.event.status, 'completed');
    assert.equal(tool.event.summary, 'Tool call read: completed');
    assert.ok(tool.event.detail_ref);
    assert.equal(Object.prototype.hasOwnProperty.call(tool, 'detail'), false);
    assert.match(tool.event.detail_ref as string, /^sha256\/[a-f0-9]{64}$/);

    const detail = await host.detail('alice', tool.event.detail_ref as string);
    assert.equal(detail.reference, tool.event.detail_ref);
    assert.equal(
      createHash('sha256').update(detail.content).digest('hex'),
      (tool.event.detail_ref as string).slice('sha256/'.length)
    );
    assert.equal(detail.content.includes(PRIVATE_MARKER), false);

    const detailFiles = await readDetailFiles(env.stateDir);
    assert.equal(detailFiles.length, 1);
    assert.equal(detailFiles[0]?.includes(PRIVATE_MARKER), false);
  }
);

// A fixed timestamp also detects an atomic replacement with identical bytes.
const preservedTime = new Date('2000-01-01T00:00:00Z');

test('session reopens persist import and ownership changes only', { skip: needsPi }, async (t) => {
  const env = await createTestEnvironment();
  const host = hostFor(env, new FakeRuntimeFactory({ sessionId: env.sessionId }));
  t.after(async () => {
    await host.close();
    await rm(env.root, { recursive: true, force: true });
  });

  const request = { workspace_id: 'ws-a', native_session_id: env.sessionId };
  const first = await host.open('alice', { ...request, max_entries: 1 });
  assert.equal(first.has_more, true);
  const path = join(env.stateDir, 'bindings', `${safeLabel(first.session_id)}.json`);
  const readBinding = async (): Promise<Binding> => JSON.parse(await readFile(path, 'utf8'));
  assert.equal((await readBinding()).imported_through, first.imported_through);

  const imported = await host.open('alice', request);
  assert.ok(imported.imported_through > first.imported_through);
  assert.equal((await readBinding()).imported_through, imported.imported_through);
  await utimes(path, preservedTime, preservedTime);
  const unchanged = await host.open('alice', request);
  assert.deepEqual(unchanged.entries, []);
  assert.equal((await stat(path)).mtimeMs, preservedTime.getTime());

  const moved = join(env.sessionDir, 'moved.jsonl');
  await rename(env.sessionFile, moved);
  await host.open('alice', request);
  assert.equal((await readBinding()).session_file, moved);

  await host.open('alice', { ...request, mode: 'continue' });
  assert.equal((await readBinding()).write_peer, 'alice');
  await utimes(path, preservedTime, preservedTime);
  await host.open('alice', { ...request, mode: 'continue' });
  assert.equal((await stat(path)).mtimeMs, preservedTime.getTime());
});

test('repeated reads keep verified tool details and repair stale records', { skip: needsPi }, async (t) => {
  const env = await createTestEnvironment();
  const host = hostFor(env, new FakeRuntimeFactory({ sessionId: env.sessionId }));
  t.after(async () => {
    await host.close();
    await rm(env.root, { recursive: true, force: true });
  });

  const { sessionId } = await openSession(host, env);
  const dir = join(env.stateDir, 'details');
  const [filename] = await readdir(dir);
  assert.ok(filename);
  const path = join(dir, filename);
  const expected = JSON.parse(await readFile(path, 'utf8'));
  await utimes(path, preservedTime, preservedTime);
  await host.read('alice', sessionId, 0, 128);
  await openSession(host, env);
  assert.equal((await stat(path)).mtimeMs, preservedTime.getTime());

  for (const field of ['content', 'digest']) {
    await writeFile(path, JSON.stringify({ ...expected, [field]: 'stale' }));
    await host.read('alice', sessionId, 0, 128);
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), expected);
  }
});

test('identical tool details retain both session owners', { skip: needsPi }, async (t) => {
  const env = await createTestEnvironment();
  const host = hostFor(env, new FakeRuntimeFactory({ sessionId: env.sessionId }));
  t.after(async () => {
    await host.close();
    await rm(env.root, { recursive: true, force: true });
  });

  await openSession(host, env);
  const [filename] = await readdir(join(env.stateDir, 'details'));
  assert.ok(filename);
  const reference = `sha256/${filename.slice(0, -'.json'.length)}`;
  const original = await host.detail('alice', reference);
  await assert.rejects(host.detail('bob', reference), hostError('grant_denied'));
  await writeSessionFixture(
    join(env.sessionDir, 'second.jsonl'),
    'second',
    env.otherWorkspace,
    syntheticEntries()
  );
  await host.open('bob', { workspace_id: 'ws-b', native_session_id: 'second' });
  assert.deepEqual(await host.detail('bob', reference), original);
  assert.deepEqual(await host.detail('alice', reference), original);
});

test('workspace and session authorization is enforced', { skip: needsPi }, async (t) => {
  const env = await createTestEnvironment();
  const factory = new FakeRuntimeFactory({ sessionId: env.sessionId });
  const host = hostFor(env, factory);
  t.after(async () => {
    await host.close();
    await rm(env.root, { recursive: true, force: true });
  });

  const { sessionId } = await openSession(host, env);
  const read = await host.read('alice', sessionId, 0, 128);
  const tool = read.events.find((entry) => entry.event.type === 'tool_call');
  if (!tool || tool.event.type !== 'tool_call') throw new Error('missing tool event');
  const detailRef = tool.event.detail_ref as string;

  await assert.rejects(
    host.open('bob', { workspace_id: 'ws-a', native_session_id: env.sessionId }),
    hostError('grant_denied')
  );
  await assert.rejects(host.read('bob', sessionId, 0, 64), hostError('grant_denied'));
  await assert.rejects(host.detail('bob', detailRef), hostError('grant_denied'));
  await assert.rejects(
    host.open('alice', { workspace_id: 'ws-b', native_session_id: env.sessionId }),
    hostError('grant_denied')
  );
  await assert.rejects(
    host.open('alice', { workspace_id: 'missing', native_session_id: env.sessionId }),
    hostError('not_found')
  );
  await assert.rejects(
    host.open('alice', { workspace_id: 'ws-a', native_session_id: 'sess-not-present' }),
    hostError('not_found')
  );
});

for (const idleMs of [59_999, 60_000]) {
  test(`Pi can resume a subscribed preview after ${idleMs} ms of silence`, { skip: needsPi }, async (t) => {
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const env = await createTestEnvironment();
    const factory = new FakeRuntimeFactory({
      sessionId: env.sessionId,
      entries: writableSyntheticEntries()
    });
    const host = hostFor(env, factory);
    t.after(async () => {
      await host.close();
      await rm(env.root, { recursive: true, force: true });
    });

    const { sessionId } = await openSession(host, env, 'alice', 'continue');
    const baseline = async () => {
      const reply = await host.exchange('alice', {
        method: 'host_exchange', revision: 2, op: 'live.baseline',
        request_id: '6b968cd8-2440-43dd-8f98-25202035200c',
        target: { session_id: sessionId, binding_id: 'preview', workspace_id: 'ws-a' }, body: {}
      }) as { result: { epoch: string; active: { blocks: { text: string }[] }[] } };
      return reply.result;
    };
    const before = await baseline();
    assert.deepEqual(before.active, []);
    now += idleMs;
    const turn = host.submit('alice', sessionId, 'idle-turn', 'hello', undefined);
    await waitForPrompt(() => factory.lastRuntime);
    const runtime = factory.lastRuntime!;
    try {
      for (const event of [{ type: 'start' }, { type: 'text_start' }, { type: 'text_delta', delta: 'abc' }]) {
        runtime.emit({ type: 'message_update', assistantMessageEvent: { ...event, contentIndex: 0 } });
      }
      now += 100;
      const busy = await baseline();
      assert.equal(busy.active[0]?.blocks[0]?.text, 'abc');
      assert.equal(busy.epoch === before.epoch, idleMs < 60_000);
    } finally {
      runtime.append(...turnEntries(1, 'hello'));
      runtime.settle({ type: 'agent_settled', aborted: false });
      assert.equal((await turn).state, 'completed');
    }
  });
}

test('busy submit rejects without prompting Pi', { skip: needsPi }, async (t) => {
  const env = await createTestEnvironment();
  const factory = new FakeRuntimeFactory({
    sessionId: env.sessionId,
    state: { is_streaming: true }
  });
  const host = hostFor(env, factory);
  t.after(async () => {
    await host.close();
    await rm(env.root, { recursive: true, force: true });
  });

  const { sessionId } = await openSession(host, env, 'alice', 'continue');
  await assert.rejects(
    host.submit('alice', sessionId, 'req-busy', 'are you there?', undefined),
    hostError('busy')
  );
  assert.equal(factory.promptCount, 0);
});

test(
  'submit is idempotent per request fingerprint and executes distinct requests',
  { skip: needsPi },
  async (t) => {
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
    const host = hostFor(env, factory);
    t.after(async () => {
      await host.close();
      await rm(env.root, { recursive: true, force: true });
    });

    const { sessionId } = await openSession(host, env, 'alice', 'continue');

    const first = await host.submit('alice', sessionId, 'req-1', 'same text', undefined);
    assert.equal(first.state, 'completed');
    assert.equal(first.outcome, 'completed');
    assert.equal(first.events.length, 3);
    assert.equal(factory.promptCount, 1);

    const runtime = factory.lastRuntime;
    assert.ok(runtime);
    runtime?.emit({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', delta: 'public live delta' }
    });
    const liveRead = await host.read('alice', sessionId, 0, 128);
    assert.equal(liveRead.adaptation_complete, true);
    assert.ok(liveRead.live.some((event) => event.text === 'public live delta'));
    assert.equal(JSON.stringify(liveRead.live).includes(PRIVATE_MARKER), false);
    assert.equal(JSON.stringify(liveRead.events).includes(PRIVATE_MARKER), false);

    const replay = await host.submit('alice', sessionId, 'req-1', 'same text', undefined);
    assert.equal(replay.state, 'completed');
    assert.equal(replay.attempt_id, first.attempt_id);
    assert.deepEqual(replay.events, []);
    assert.equal(factory.promptCount, 1);

    await assert.rejects(
      host.submit('alice', sessionId, 'req-1', 'different text', undefined),
      hostError('conflict')
    );
    assert.equal(factory.promptCount, 1);

    const secondText = await host.submit('alice', sessionId, 'req-2', 'same text', undefined);
    assert.equal(secondText.state, 'completed');
    assert.equal(secondText.outcome, 'completed');
    assert.equal(factory.promptCount, 2);
  }
);

test('cancel records aborted settlement evidence', { skip: needsPi }, async (t) => {
  const env = await createTestEnvironment();
  const factory = new FakeRuntimeFactory({
    sessionId: env.sessionId,
    entries: writableSyntheticEntries(),
    abortBehavior: 'abort_evidence',
    onPrompt: (message, runtime) => {
      runtime.append({
        type: 'message',
        id: 'cancel-user-1',
        message: { role: 'user', content: message }
      });
    }
  });
  const host = hostFor(env, factory);
  t.after(async () => {
    await host.close();
    await rm(env.root, { recursive: true, force: true });
  });

  const { sessionId } = await openSession(host, env, 'alice', 'continue');
  const pending = host.submit('alice', sessionId, 'req-cancel', 'please stop', undefined);
  await waitForPrompt(() => factory.lastRuntime);
  const attemptId = await waitForAttempt(host, 'alice', sessionId, 'req-cancel');

  const cancelled = await host.cancel('alice', sessionId, attemptId, 'req-cancel');
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.evidence.agent_settled_aborted, true);
  assert.equal(cancelled.evidence.attempt_id, attemptId);

  const result = await pending;
  assert.equal(result.state, 'cancelled');
  assert.equal(result.outcome, 'cancelled');
  assert.equal(factory.promptCount, 1);
  assert.equal(factory.abortCount, 1);
});

test(
  'cancel without aborted evidence leaves the request outcome_unknown',
  { skip: needsPi },
  async (t) => {
    const env = await createTestEnvironment();
    const factory = new FakeRuntimeFactory({
      sessionId: env.sessionId,
      entries: writableSyntheticEntries(),
      abortBehavior: 'settled_without_abort',
      onPrompt: (message, runtime) => {
        runtime.append({
          type: 'message',
          id: 'cancel-user-2',
          message: { role: 'user', content: message }
        });
      }
    });
    const host = hostFor(env, factory);
    t.after(async () => {
      await host.close();
      await rm(env.root, { recursive: true, force: true });
    });

    const { sessionId } = await openSession(host, env, 'alice', 'continue');
    const pending = host.submit('alice', sessionId, 'req-unknown', 'please stop', undefined);
    await waitForPrompt(() => factory.lastRuntime);
    const attemptId = await waitForAttempt(host, 'alice', sessionId, 'req-unknown');

    await assert.rejects(
      host.cancel('alice', sessionId, attemptId, 'req-unknown'),
      hostError('outcome_unknown')
    );
    const result = await pending;
    assert.equal(result.outcome, 'outcome_unknown');

    const record = await host.lookup('alice', sessionId, 'req-unknown');
    assert.equal((record as RequestRecord).state, 'outcome_unknown');
    assert.equal(factory.promptCount, 1);
    assert.equal(factory.abortCount, 1);
  }
);


test('concurrent submits share one runtime and reject a second attempt as busy', { skip: needsPi }, async (t) => {
  const env = await createTestEnvironment();
  const factory = new FakeRuntimeFactory({
    sessionId: env.sessionId,
    entries: writableSyntheticEntries(),
    onPrompt: (message, runtime) => {
      runtime.append({
        type: 'message',
        id: 'concurrent-user',
        message: { role: 'user', content: message }
      });
    }
  });
  const host = hostFor(env, factory);
  t.after(async () => {
    await host.close();
    await rm(env.root, { recursive: true, force: true });
  });

  const { sessionId } = await openSession(host, env, 'alice', 'continue');
  const first = host.submit('alice', sessionId, 'concurrent-1', 'first prompt', undefined);
  await waitForPrompt(() => factory.lastRuntime);

  const replay = await host.submit('alice', sessionId, 'concurrent-1', 'first prompt', undefined);
  assert.equal(replay.state, 'running');
  assert.equal(replay.events.length, 0);
  assert.equal(factory.promptCount, 1);

  await assert.rejects(
    host.submit('alice', sessionId, 'concurrent-2', 'second prompt', undefined),
    hostError('busy')
  );
  assert.equal(factory.calls.length, 1);
  assert.equal(factory.promptCount, 1);
  assert.equal(
    factory.lastRuntime?.entryList.filter(
      (entry) => entry.message?.role === 'user' && entry.message.content === 'first prompt'
    ).length,
    1
  );

  factory.lastRuntime?.settle({ type: 'agent_settled', aborted: false });
  const result = await first;
  assert.equal(result.state, 'outcome_unknown');
});

test('a post-settlement read failure is recorded as outcome_unknown', { skip: needsPi }, async (t) => {
  const env = await createTestEnvironment();
  const factory = new FakeRuntimeFactory({
    sessionId: env.sessionId,
    entries: writableSyntheticEntries(),
    entriesThrowsAfter: 1,
    onPrompt: (message, runtime) => {
      runtime.append(...turnEntries(1, message));
      runtime.settle({ type: 'agent_settled', aborted: false });
    }
  });
  const host = hostFor(env, factory);
  t.after(async () => {
    await host.close();
    await rm(env.root, { recursive: true, force: true });
  });

  const { sessionId } = await openSession(host, env, 'alice', 'continue');
  await assert.rejects(
    host.submit('alice', sessionId, 'entries-fail', 'hello', undefined),
    hostError('outcome_unknown')
  );
  const record = await host.lookup('alice', sessionId, 'entries-fail');
  assert.equal((record as RequestRecord).state, 'outcome_unknown');
});

test('external write adoption only accepts operator_closed', { skip: needsPi }, async (t) => {
  const env = await createTestEnvironment();
  const factory = new FakeRuntimeFactory({ sessionId: env.sessionId });
  const host = hostFor(env, factory);
  t.after(async () => {
    await host.close();
    await rm(env.root, { recursive: true, force: true });
  });

  await assert.rejects(
    host.open('alice', {
      workspace_id: 'ws-a',
      native_session_id: env.sessionId,
      mode: 'continue',
      attestation: 'adapter_created' as LeaseAttestation
    }),
    hostError('session_not_exclusive')
  );
  const { sessionId } = await openSession(host, env, 'alice', 'continue');
  assert.equal(sessionId.length > 0, true);
  assert.equal(factory.promptCount, 0);
});

test(
  'a read grant cannot write, and only the write peer may submit',
  { skip: needsPi },
  async (t) => {
    const env = await createTestEnvironment();
    const factory = new FakeRuntimeFactory({
      sessionId: env.sessionId,
      entries: writableSyntheticEntries(),
      onPrompt: (message, runtime) => {
        runtime.append(...turnEntries(1, message));
        runtime.settle({ type: 'agent_settled', aborted: false });
      }
    });
    const host = hostFor(env, factory);
    t.after(async () => {
      await host.close();
      await rm(env.root, { recursive: true, force: true });
    });

    const workspace = host.config.workspaces[0];
    assert.ok(workspace);
    workspace.read_peers = ['alice', 'bob'];

    const readOpen = await host.open('bob', {
      workspace_id: 'ws-a',
      native_session_id: env.sessionId,
      mode: 'read'
    });
    await assert.rejects(
      host.open('bob', {
        workspace_id: 'ws-a',
        native_session_id: env.sessionId,
        mode: 'continue',
        
      }),
      hostError('grant_denied')
    );
    await assert.rejects(
      host.submit('bob', readOpen.session_id, 'bob-write', 'must not execute', undefined),
      hostError('grant_denied')
    );

    // Bob now has the continuation grant but never opened the session for write.
    workspace.continue_peers = ['alice', 'bob'];
    await assert.rejects(
      host.submit('bob', readOpen.session_id, 'bob-write-2', 'must not execute', undefined),
      hostError('session_not_exclusive')
    );

    const writeOpen = await openSession(host, env, 'alice', 'continue');
    await assert.rejects(
      host.submit('bob', writeOpen.sessionId, 'bob-write-3', 'must not execute', undefined),
      hostError('session_not_exclusive')
    );
    await assert.rejects(
      openSession(host, env, 'bob', 'continue'),
      hostError('grant_denied')
    );
    const replay = await openSession(host, env, 'alice', 'continue');
    assert.equal(replay.sessionId, writeOpen.sessionId);
    await host.submit('alice', writeOpen.sessionId, 'alice-write', 'still executable', undefined);
    assert.equal(factory.promptCount, 1);
  }
);

test('close releases a lease acquired by a write open', { skip: needsPi }, async (t) => {
  const env = await createTestEnvironment();
  const factory = new FakeRuntimeFactory({ sessionId: env.sessionId });
  const host = hostFor(env, factory);
  t.after(async () => {
    await rm(env.root, { recursive: true, force: true });
  });

  await openSession(host, env, 'alice', 'continue');
  await host.close();

  const reopened = new PiHostService(host.config);
  t.after(async () => {
    await reopened.close();
  });
  const result = await reopened.open('alice', {
    workspace_id: 'ws-a',
    native_session_id: env.sessionId,
    mode: 'continue',
    
  });
  assert.equal(result.native_session_id, env.sessionId);
});

test('create is idempotent and denies peers without a create grant', { skip: needsPi }, async (t) => {
  const env = await createTestEnvironment();
  const factory = new FakeRuntimeFactory();
  const host = hostFor(env, factory);
  t.after(async () => {
    await host.close();
    await rm(env.root, { recursive: true, force: true });
  });

  const first = await host.create('alice', { workspace_id: 'ws-a', request_id: 'create-1' });
  assert.equal(first.cursor, 0);
  assert.equal(first.workspace_id, 'ws-a');
  assert.ok(isSafeId(first.native_session_id));
  assert.match(first.native_session_id, /^rovewire-[a-f0-9]{24}$/);

  const second = await host.create('alice', { workspace_id: 'ws-a', request_id: 'create-1' });
  assert.deepEqual(second, first);
  assert.equal(factory.calls.length, 1);

  await assert.rejects(
    host.create('bob', { workspace_id: 'ws-a', request_id: 'create-2' }),
    hostError('grant_denied')
  );
  assert.equal(factory.calls.length, 1);

  await assert.rejects(
    host.create('alice', {
      workspace_id: 'ws-a',
      request_id: 'create-1',
      profile_json: JSON.stringify({
        schema: 'rovewire.agent-profile.v1',
        workspace_id: 'ws-a',
        thinking: 'low'
      })
    }),
    hostError('conflict')
  );
});

test('concurrent create rejects a different fingerprint for the same request', { skip: needsPi }, async (t) => {
  const env = await createTestEnvironment();
  const factory = new FakeRuntimeFactory();
  const base = factory.factory;
  const host = hostFor(env, factory, {
    runtimeFactory: async (options) => {
      await delay(50);
      return base(options);
    }
  });
  t.after(async () => {
    await host.close();
    await rm(env.root, { recursive: true, force: true });
  });

  const profile = (thinking: string) =>
    JSON.stringify({ schema: 'rovewire.agent-profile.v1', workspace_id: 'ws-a', thinking });
  const results = await Promise.allSettled([
    host.create('alice', { workspace_id: 'ws-a', request_id: 'race-1', profile_json: profile('low') }),
    host.create('alice', { workspace_id: 'ws-a', request_id: 'race-1', profile_json: profile('high') })
  ]);
  assert.equal(results.filter((item) => item.status === 'fulfilled').length, 1);
  const rejected = results.find((item) => item.status === 'rejected');
  assert.ok(rejected && rejected.status === 'rejected');
  assert.ok(rejected.reason instanceof HostError);
  assert.equal(rejected.reason.code, 'conflict');
  assert.equal(factory.calls.length, 1);
});

test('two adapter instances cannot create the same deterministic session', { skip: needsPi }, async (t) => {
  const env = await createTestEnvironment();
  const factoryA = new FakeRuntimeFactory();
  const factoryB = new FakeRuntimeFactory();
  const hostA = hostFor(env, factoryA);
  const hostB = new PiHostService({ ...hostA.config, runtimeFactory: factoryB.factory });
  t.after(async () => {
    await hostA.close();
    await hostB.close();
    await rm(env.root, { recursive: true, force: true });
  });

  const results = await Promise.allSettled([
    hostA.create('alice', { workspace_id: 'ws-a', request_id: 'shared-create' }),
    hostB.create('alice', { workspace_id: 'ws-a', request_id: 'shared-create' })
  ]);
  assert.equal(results.filter((item) => item.status === 'fulfilled').length, 1);
  const rejected = results.find((item) => item.status === 'rejected');
  assert.ok(rejected && rejected.status === 'rejected');
  assert.ok(rejected.reason instanceof HostError);
  assert.equal(rejected.reason.code, 'busy');
  assert.equal(factoryA.calls.length + factoryB.calls.length, 1);
});

test('revocation removes catalog, history, detail, and submit without executing', { skip: needsPi }, async (t) => {
  const env = await createTestEnvironment();
  const factory = new FakeRuntimeFactory({
    sessionId: env.sessionId,
    entries: writableSyntheticEntries(),
    onPrompt: (message, runtime) => {
      runtime.append(...turnEntries(1, message));
      runtime.settle({ type: 'agent_settled', aborted: false });
    }
  });
  const host = hostFor(env, factory);
  t.after(async () => {
    await host.close();
    await rm(env.root, { recursive: true, force: true });
  });

  const { sessionId } = await openSession(host, env, 'alice', 'continue');
  const first = await host.submit('alice', sessionId, 'revoke-1', 'authorized', undefined);
  assert.equal(first.state, 'completed');
  const read = await host.read('alice', sessionId, 0, 128);
  const tool = read.events.find((entry) => entry.event.type === 'tool_call');
  if (!tool || tool.event.type !== 'tool_call') throw new Error('missing tool event');
  const reference = tool.event.detail_ref as string;

  const workspace = host.config.workspaces[0];
  assert.ok(workspace);
  workspace.read_peers = [];
  workspace.continue_peers = [];
  workspace.create_peers = [];

  assert.deepEqual((await host.catalog('alice')).workspaces, []);
  await assert.rejects(
    host.open('alice', { workspace_id: 'ws-a', native_session_id: env.sessionId }),
    hostError('grant_denied')
  );
  await assert.rejects(host.read('alice', sessionId, 0, 64), hostError('grant_denied'));
  await assert.rejects(host.detail('alice', reference), hostError('grant_denied'));
  await assert.rejects(
    host.submit('alice', sessionId, 'revoke-2', 'must not execute', undefined),
    hostError('grant_denied')
  );
  await assert.rejects(
    host.create('alice', { workspace_id: 'ws-a', request_id: 'revoke-create' }),
    hostError('grant_denied')
  );
  assert.equal(factory.promptCount, 1);
});

test('a crashed Pi runtime is dropped and replaced on the next submit', { skip: needsPi }, async (t) => {
  const env = await createTestEnvironment();
  const factory = new FakeRuntimeFactory({
    sessionId: env.sessionId,
    entries: writableSyntheticEntries(),
    onPrompt: (message, runtime) => {
      runtime.append(...turnEntries(1, message));
      runtime.settle({ type: 'agent_settled', aborted: false });
    }
  });
  const host = hostFor(env, factory);
  t.after(async () => {
    await host.close();
    await rm(env.root, { recursive: true, force: true });
  });

  const { sessionId } = await openSession(host, env, 'alice', 'continue');
  await host.submit('alice', sessionId, 'crash-1', 'first', undefined);
  const crashed = factory.lastRuntime;
  assert.ok(crashed);
  crashed.exit();

  const second = await host.submit('alice', sessionId, 'crash-2', 'second', undefined);
  assert.equal(second.state, 'completed');
  assert.equal(factory.calls.length, 2);
  assert.equal(factory.promptCount, 2);
});

test('live deltas are delivered once and never enter durable history', { skip: needsPi }, async (t) => {
  const env = await createTestEnvironment();
  const factory = new FakeRuntimeFactory({
    sessionId: env.sessionId,
    entries: writableSyntheticEntries(),
    onPrompt: (message, runtime) => {
      runtime.emit({
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', delta: 'LIVE_DELTA_ONLY' }
      });
      runtime.append(...turnEntries(1, message));
      runtime.settle({ type: 'agent_settled', aborted: false });
    }
  });
  const host = hostFor(env, factory);
  t.after(async () => {
    await host.close();
    await rm(env.root, { recursive: true, force: true });
  });

  const { sessionId } = await openSession(host, env, 'alice', 'continue');
  await host.submit('alice', sessionId, 'live-1', 'stream only', undefined);

  const first = await host.read('alice', sessionId, 0, 128);
  assert.equal(first.live.filter((event) => event.text === 'LIVE_DELTA_ONLY').length, 1);
  assert.equal(JSON.stringify(first.events).includes('LIVE_DELTA_ONLY'), false);

  const second = await host.read('alice', sessionId, first.next_cursor, 128);
  assert.deepEqual(second.live, []);
  assert.deepEqual(second.events, []);
});

test('unknown required native entries surface as adaptation gaps', { skip: needsPi }, async (t) => {
  const env = await createTestEnvironment();
  const factory = new FakeRuntimeFactory({ sessionId: env.sessionId });
  const host = hostFor(env, factory);
  t.after(async () => {
    await host.close();
    await rm(env.root, { recursive: true, force: true });
  });

  const { sessionId } = await openSession(host, env);
  const read = await host.read('alice', sessionId, 0, 128);
  assert.equal(read.adaptation_complete, false);
  assert.deepEqual(read.gaps, ['unknown required native entry type: mystery_required']);
  assert.equal(
    read.events.some((entry) => entry.event.type === 'adaptation_gap'),
    true
  );
});

test('read paginates full history with stable cursors', { skip: needsPi }, async (t) => {
  const env = await createTestEnvironment();
  const factory = new FakeRuntimeFactory({ sessionId: env.sessionId });
  const host = hostFor(env, factory);
  t.after(async () => {
    await host.close();
    await rm(env.root, { recursive: true, force: true });
  });

  const { sessionId } = await openSession(host, env);
  const full = await host.read('alice', sessionId, 0, 128);
  const expected = full.events.map((entry) => entry.native_position);
  assert.equal(expected.length, 10);

  const first = await host.read('alice', sessionId, 0, 3);
  assert.deepEqual(
    first.events.map((entry) => entry.native_position),
    expected.slice(0, 3)
  );
  assert.equal(first.next_cursor, expected[2]);
  assert.equal(first.latest_cursor, expected.at(-1));
  assert.equal(first.has_more, true);

  const positions: number[] = [...first.events.map((entry) => entry.native_position)];
  let cursor = first.next_cursor;
  for (let page = 0; page < 10; page += 1) {
    const next = await host.read('alice', sessionId, cursor, 3);
    positions.push(...next.events.map((entry) => entry.native_position));
    cursor = next.next_cursor;
    if (!next.has_more) break;
  }
  assert.deepEqual(positions, expected);
  assert.equal(cursor, expected.at(-1));
});

test(
  'slow turns expose transient live events before one durable settlement',
  { skip: needsPi },
  async (t) => {
    const env = await createTestEnvironment();
    let releaseSettlement!: () => void;
    let partialReady!: () => void;
    const settlementGate = new Promise<void>((resolve) => {
      releaseSettlement = resolve;
    });
    const partial = new Promise<void>((resolve) => {
      partialReady = resolve;
    });
    const factory = new FakeRuntimeFactory({
      sessionId: env.sessionId,
      entries: writableSyntheticEntries(),
      onPrompt: async (message, runtime) => {
        runtime.emit({
          type: 'message_update',
          assistantMessageEvent: { type: 'text_delta', delta: 'LIVE_TRANSIENT_TEXT' }
        });
        runtime.emit({
          type: 'tool_execution_start',
          toolCallId: 'live-tool-1',
          toolName: 'read'
        });
        runtime.append(
          userEntry('live-user-1', message),
          assistantEntry(
            'live-assistant-1',
            [{ type: 'toolCall', id: 'live-tool-1', name: 'read', arguments: { path: 'live.txt' } }],
            'toolUse'
          )
        );
        partialReady();
        await settlementGate;
        runtime.append(
          toolResultEntry('live-tool-result-1', 'live-tool-1', 'read', 'live tool body'),
          assistantEntry('live-final-1', 'durable final answer', 'stop')
        );
        runtime.settle({ type: 'agent_settled', aborted: false });
      }
    });
    const host = hostFor(env, factory);
    t.after(async () => {
      await host.close();
      await rm(env.root, { recursive: true, force: true });
    });

    const { sessionId } = await openSession(host, env, 'alice', 'continue');
    const pending = host.submit('alice', sessionId, 'live-slow-1', 'stream this turn', undefined);
    await partial;
    const liveRead = await host.read('alice', sessionId, 0, 128);
    assert.ok(liveRead.busy);
    assert.ok(liveRead.live.some((event) => event.type === 'message_delta' && event.text === 'LIVE_TRANSIENT_TEXT'));
    assert.ok(
      liveRead.live.some(
        (event) => event.type === 'tool_started' && event.tool_call_id === 'live-tool-1'
      )
    );
    assert.equal(JSON.stringify(liveRead.events).includes('LIVE_TRANSIENT_TEXT'), false);
    assert.equal(
      liveRead.events.some(
        (entry) => entry.event.type === 'tool_call' && entry.event.tool_call_id === 'live-tool-1'
      ),
      false
    );
    const cursor = liveRead.next_cursor;
    releaseSettlement();
    const result = await pending;
    assert.equal(result.state, 'completed');
    assert.equal(
      result.events.filter(
        (entry) => entry.event.type === 'agent_output' && entry.event.text === 'durable final answer'
      ).length,
      1
    );
    assert.equal(
      result.events.filter(
        (entry) => entry.event.type === 'tool_call' && entry.event.tool_call_id === 'live-tool-1'
      ).length,
      1
    );

    const settledRead = await host.read('alice', sessionId, cursor, 128);
    assert.deepEqual(settledRead.live, []);
    assert.equal(
      settledRead.events.filter(
        (entry) => entry.event.type === 'agent_output' && entry.event.text === 'durable final answer'
      ).length,
      1
    );
    assert.equal(
      settledRead.events.filter(
        (entry) => entry.event.type === 'tool_call' && entry.event.tool_call_id === 'live-tool-1'
      ).length,
      1
    );

    // Reconnect with a fresh adapter and the persisted native history: the
    // transient fragments are gone and each terminal event appears once.
    const runtime = factory.lastRuntime;
    assert.ok(runtime);
    await writeSessionFixture(env.sessionFile, env.sessionId, env.workspace, runtime.entryList);
    await host.close();
    const detached = new FakeRuntimeFactory({ sessionId: env.sessionId });
    const reopened = hostFor(env, detached);
    t.after(async () => {
      await reopened.close();
    });
    await reopened.open('alice', {
      workspace_id: 'ws-a',
      native_session_id: env.sessionId,
      mode: 'read'
    });
    const history = await reopened.read('alice', sessionId, 0, 256);
    assert.deepEqual(history.live, []);
    assert.equal(
      history.events.filter(
        (entry) => entry.event.type === 'agent_output' && entry.event.text === 'durable final answer'
      ).length,
      1
    );
    assert.equal(
      history.events.filter(
        (entry) => entry.event.type === 'tool_call' && entry.event.tool_call_id === 'live-tool-1'
      ).length,
      1
    );
    assert.equal(JSON.stringify(history.events).includes('LIVE_TRANSIENT_TEXT'), false);
    assert.equal(detached.calls.length, 0);
    assert.equal(detached.promptCount, 0);
  }
);

test('cancellation after an adapter restart is explicitly unsupported', { skip: needsPi }, async (t) => {
  const env = await createTestEnvironment();
  const factory = new FakeRuntimeFactory({
    sessionId: env.sessionId,
    entries: writableSyntheticEntries(),
    onPrompt: (message, runtime) => {
      runtime.append(...turnEntries(1, message));
      runtime.settle({ type: 'agent_settled', aborted: false });
    }
  });
  const first = hostFor(env, factory);
  const { sessionId } = await openSession(first, env, 'alice', 'continue');
  const submitted = await first.submit('alice', sessionId, 'cancel-restart', 'finish first', undefined);
  await first.close();

  const detached = new FakeRuntimeFactory({ sessionId: env.sessionId });
  const second = hostFor(env, detached);
  t.after(async () => {
    await second.close();
    await rm(env.root, { recursive: true, force: true });
  });
  await assert.rejects(
    second.cancel('alice', sessionId, submitted.attempt_id, 'cancel-restart'),
    hostError('unsupported_capability')
  );
  assert.equal(detached.calls.length, 0);
  assert.equal(detached.promptCount, 0);
});

test('unpaired, read-only, and revoked peers execute zero turns', { skip: needsPi }, async (t) => {
  const env = await createTestEnvironment();
  const factory = new FakeRuntimeFactory({
    sessionId: env.sessionId,
    entries: writableSyntheticEntries(),
    onPrompt: (message, runtime) => {
      runtime.append(...turnEntries(1, message));
      runtime.settle({ type: 'agent_settled', aborted: false });
    }
  });
  const host = hostFor(env, factory);
  t.after(async () => {
    await host.close();
    await rm(env.root, { recursive: true, force: true });
  });
  const { sessionId } = await openSession(host, env, 'alice', 'continue');
  const workspace = host.config.workspaces[0];
  assert.ok(workspace);

  // Bob may read but holds no continue grant.
  workspace.read_peers = ['alice', 'bob'];
  workspace.continue_peers = ['alice'];
  workspace.create_peers = ['alice'];
  await assert.rejects(
    host.submit('bob', sessionId, 'bob-turn', 'must not execute', undefined),
    hostError('grant_denied')
  );

  // Carol is unpaired and cannot even see the workspace.
  await assert.rejects(
    host.submit('carol', sessionId, 'carol-turn', 'must not execute', undefined),
    hostError('grant_denied')
  );

  // Revoking Alice disables the previously authorized peer.
  workspace.read_peers = [];
  workspace.continue_peers = [];
  workspace.create_peers = [];
  assert.deepEqual((await host.catalog('alice')).workspaces, []);
  await assert.rejects(
    host.submit('alice', sessionId, 'revoked-turn', 'must not execute', undefined),
    hostError('grant_denied')
  );
  assert.equal(factory.calls.length, 0);
  assert.equal(factory.promptCount, 0);
});

test(
  'private system, custom, and context content stays out of history, live, and detail',
  { skip: needsPi },
  async (t) => {
    const env = await createTestEnvironment();
    const entries = appendLinked(
      writableSyntheticEntries(),
      {
        type: 'message',
        id: 'private-system-host',
        message: { role: 'system', content: `${PRIVATE_MARKER} host system instruction` }
      },
      {
        type: 'custom',
        id: 'private-custom-host',
        customType: 'private_state',
        display: false,
        data: { private: PRIVATE_MARKER }
      },
      {
        type: 'custom_message',
        id: 'private-custom-message-host',
        customType: 'private_message',
        display: false,
        content: `${PRIVATE_MARKER} private custom message`
      },
      {
        type: 'context_edit',
        id: 'private-context-host',
        targetId: 'entry-user-1',
        replacement: { content: `${PRIVATE_MARKER} rewritten context` }
      }
    );
    await writeSessionFixture(env.sessionFile, env.sessionId, env.workspace, entries);
    const factory = new FakeRuntimeFactory({ sessionId: env.sessionId });
    const host = hostFor(env, factory);
    t.after(async () => {
      await host.close();
      await rm(env.root, { recursive: true, force: true });
    });
    const { sessionId } = await openSession(host, env);
    const read = await host.read('alice', sessionId, 0, 128);
    assert.equal(
      JSON.stringify({ events: read.events, live: read.live, gaps: read.gaps }).includes(PRIVATE_MARKER),
      false
    );
    assert.ok(
      read.events.some(
        (entry) => entry.event.type === 'host_event' && entry.event.event === 'pi.context_edit.v1'
      )
    );
    const tool = read.events.find((entry) => entry.event.type === 'tool_call');
    assert.ok(tool);
    if (!tool || tool.event.type !== 'tool_call') throw new Error('missing tool event');
    const detail = await host.detail('alice', tool.event.detail_ref as string);
    assert.equal(detail.content.includes(PRIVATE_MARKER), false);
    const files = await readDetailFiles(env.stateDir);
    assert.equal(files.some((content) => content.includes(PRIVATE_MARKER)), false);
    assert.equal(factory.calls.length, 0);
    assert.equal(factory.promptCount, 0);
  }
);
test('continue, create, and read grants stay independent', { skip: needsPi }, async (t) => {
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
  const host = hostFor(env, factory);
  t.after(async () => {
    await host.close();
    await rm(env.root, { recursive: true, force: true });
  });

  const workspace = host.config.workspaces[0];
  assert.ok(workspace);
  workspace.read_peers = ['alice', 'reader'];
  workspace.continue_peers = [];
  workspace.create_peers = [];

  // Read-only peer: history is readable, writes are not.
  const readerOpen = await host.open('reader', {
    workspace_id: 'ws-a',
    native_session_id: env.sessionId,
    mode: 'read'
  });
  const readerHistory = await host.read('reader', readerOpen.session_id, 0, 64);
  assert.ok(readerHistory.events.length > 0);
  await assert.rejects(
    host.open('reader', {
      workspace_id: 'ws-a',
      native_session_id: env.sessionId,
      mode: 'continue',
      
    }),
    hostError('grant_denied')
  );
  await assert.rejects(
    host.submit('reader', readerOpen.session_id, 'reader-turn', 'must not execute', undefined),
    hostError('grant_denied')
  );

  // Continue-only peer: no create grant, but can write-open and submit.
  workspace.continue_peers = ['continuer'];
  await assert.rejects(
    host.create('continuer', { workspace_id: 'ws-a', request_id: 'continuer-create' }),
    hostError('grant_denied')
  );
  const continued = await host.open('continuer', {
    workspace_id: 'ws-a',
    native_session_id: env.sessionId,
    mode: 'continue',
    
  });
  const continuedTurn = await host.submit(
    'continuer',
    continued.session_id,
    'continue-1',
    'continue prompt',
    undefined
  );
  assert.equal(continuedTurn.state, 'completed');
  assert.equal(factory.promptCount, 1);

  // A different continue peer does not inherit the recorded write peer.
  workspace.continue_peers = ['continuer', 'alice'];
  await assert.rejects(
    host.submit('alice', continued.session_id, 'alice-turn', 'must not execute', undefined),
    hostError('session_not_exclusive')
  );
  assert.equal(factory.promptCount, 1);

  // Create-only peer: create works, submit stays denied until continue is granted.
  workspace.create_peers = ['creator'];
  const created = await host.create('creator', {
    workspace_id: 'ws-a',
    request_id: 'creator-create'
  });
  await assert.rejects(
    host.submit('creator', created.session_id, 'creator-denied', 'must not execute', undefined),
    hostError('grant_denied')
  );
  assert.equal(factory.promptCount, 1);

  workspace.continue_peers = ['continuer', 'alice', 'creator'];
  const creatorTurn = await host.submit(
    'creator',
    created.session_id,
    'creator-allowed',
    'creator prompt',
    undefined
  );
  assert.equal(creatorTurn.state, 'completed');
  assert.equal(factory.promptCount, 2);
  assert.equal(factory.calls.length, 2);
});
test('submit uses the Gateway attempt id as the adapter attempt id', { skip: needsPi }, async (t) => {
  const env = await createTestEnvironment();
  const factory = new FakeRuntimeFactory({
    sessionId: env.sessionId,
    entries: writableSyntheticEntries(),
    onPrompt: (message, runtime) => {
      runtime.append(...turnEntries(1, message));
      runtime.settle({ type: 'agent_settled', aborted: false });
    }
  });
  const host = hostFor(env, factory);
  t.after(async () => {
    await host.close();
    await rm(env.root, { recursive: true, force: true });
  });

  const { sessionId } = await openSession(host, env, 'alice', 'continue');
  // The Gateway bridge passes the Core attempt id as its submit request id.
  const attemptId = 'core-attempt-0123456789abcdef';
  const result = await host.submit('alice', sessionId, attemptId, 'correlate me', undefined);
  assert.equal(result.attempt_id, attemptId, 'the adapter adopts the Gateway attempt id');
  const record = await host.lookup('alice', sessionId, attemptId);
  assert.equal(record?.attempt_id, attemptId);
});
