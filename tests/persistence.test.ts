import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { HostError, type HostErrorCode } from '../src/errors.js';
import { RequestJournal, type BeginRequest } from '../src/journal.js';
import { SessionLease, type LeaseAttestation } from '../src/lease.js';
import { Outbox, type PendingEvent } from '../src/outbox.js';
import type { RovewireEvent } from '../src/types.js';

async function tempRoot(t: TestContext, label: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), `rovewire-a2-${label}-`));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  return root;
}

async function assertHostCode(
  operation: Promise<unknown>,
  code: HostErrorCode
): Promise<HostError> {
  try {
    await operation;
  } catch (error) {
    assert.ok(error instanceof HostError, `expected HostError, received ${String(error)}`);
    assert.equal(error.code, code);
    return error;
  }
  assert.fail(`expected HostError with code ${code}`);
}

function pendingEvent(ingressId: string, position: number, event: RovewireEvent): PendingEvent {
  return { position, ingress_id: ingressId, event };
}

test('outbox reserves once, stages, and acknowledges an event', async (t) => {
  const root = await tempRoot(t, 'outbox-ack');
  const outbox = new Outbox(root);
  const attemptId = 'attempt-ack';

  assert.deepEqual(await outbox.load(attemptId), {
    attempt_id: attemptId,
    started: false,
    position: 0
  });
  assert.equal(await outbox.reserve(attemptId), true);
  assert.equal(await outbox.reserve(attemptId), false);

  const started = await outbox.load(attemptId);
  assert.equal(started.started, true);
  assert.equal(started.position, 0);
  assert.equal(outbox.nextPosition(started), 1);

  const pending = pendingEvent(outbox.ingressId(attemptId, 1), 1, {
    type: 'agent_output',
    text: 'hello'
  });
  const staged = await outbox.stage(attemptId, pending);
  assert.deepEqual(staged.pending, pending);
  assert.deepEqual((await outbox.load(attemptId)).pending, pending);

  const acknowledged = await outbox.acknowledge(attemptId, pending);
  assert.equal(acknowledged.position, 1);
  assert.equal(acknowledged.pending, undefined);
  assert.equal(acknowledged.terminal, undefined);
  assert.deepEqual(await outbox.load(attemptId), {
    attempt_id: attemptId,
    started: true,
    position: 1
  });
});

test('outbox ingress ids are stable and scoped by attempt and position', async (t) => {
  const root = await tempRoot(t, 'outbox-ingress');
  const outbox = new Outbox(root);

  assert.equal(outbox.ingressId('attempt-a', 1), 'attempt-a/1');
  assert.equal(outbox.ingressId('attempt-a', 1), outbox.ingressId('attempt-a', 1));
  assert.notEqual(outbox.ingressId('attempt-a', 1), outbox.ingressId('attempt-a', 2));
  assert.notEqual(outbox.ingressId('attempt-a', 1), outbox.ingressId('attempt-b', 1));
});

test('outbox replays a staged pending event after a simulated crash', async (t) => {
  const root = await tempRoot(t, 'outbox-crash');
  const attemptId = 'attempt-crash';
  const pending = pendingEvent('attempt-crash/1', 1, {
    type: 'tool_call',
    tool_call_id: 'call-1',
    step_id: 'pi-step-1',
    name: 'read',
    status: 'completed',
    summary: 'read a file'
  });

  const beforeCrash = new Outbox(root);
  await beforeCrash.reserve(attemptId);
  await beforeCrash.stage(attemptId, pending);

  const afterCrash = new Outbox(root);
  const recovered = await afterCrash.load(attemptId);
  assert.equal(recovered.started, true);
  assert.equal(recovered.position, 0);
  assert.deepEqual(recovered.pending, pending);

  assert.ok(recovered.pending);
  const acknowledged = await afterCrash.acknowledge(attemptId, recovered.pending);
  assert.equal(acknowledged.position, 1);
  assert.equal(acknowledged.pending, undefined);
  assert.deepEqual(await afterCrash.load(attemptId), {
    attempt_id: attemptId,
    started: true,
    position: 1
  });
});

test('outbox rejects an acknowledgement for a different ingress id', async (t) => {
  const root = await tempRoot(t, 'outbox-mismatch');
  const attemptId = 'attempt-mismatch';
  const outbox = new Outbox(root);
  await outbox.reserve(attemptId);
  const pending = pendingEvent(outbox.ingressId(attemptId, 1), 1, {
    type: 'agent_output',
    text: 'first'
  });

  await outbox.stage(attemptId, pending);
  await assert.rejects(
    outbox.acknowledge(attemptId, { ...pending, ingress_id: 'attempt-mismatch/2' }),
    /outbox acknowledgement does not match the staged event/
  );

  const unchanged = await outbox.load(attemptId);
  assert.equal(unchanged.position, 0);
  assert.deepEqual(unchanged.pending, pending);
});

test('outbox persists terminal state across instances', async (t) => {
  const root = await tempRoot(t, 'outbox-terminal');
  const outbox = new Outbox(root);

  await outbox.reserve('attempt-marked');
  await outbox.markTerminal('attempt-marked', 'failed');
  assert.equal((await outbox.load('attempt-marked')).terminal, 'failed');
  await outbox.markTerminal('attempt-marked', 'completed');
  assert.equal((await outbox.load('attempt-marked')).terminal, 'failed');
  assert.equal((await new Outbox(root).load('attempt-marked')).terminal, 'failed');

  await outbox.reserve('attempt-acked');
  const pending = pendingEvent(outbox.ingressId('attempt-acked', 1), 1, {
    type: 'terminal',
    outcome: 'completed'
  });
  await outbox.stage('attempt-acked', pending);
  const acknowledged = await outbox.acknowledge('attempt-acked', pending, 'cancelled');
  assert.equal(acknowledged.terminal, 'cancelled');
  assert.equal(acknowledged.position, 1);
  assert.equal((await new Outbox(root).load('attempt-acked')).terminal, 'cancelled');
});

function beginRequest(overrides: Partial<BeginRequest> = {}): BeginRequest {
  const base: BeginRequest = {
    request_id: 'req-1',
    requester: 'gateway',
    session_id: 'session-1',
    native_session_id: 'native-1',
    prompt: 'Summarize the build output'
  };
  return { ...base, ...overrides };
}

test('journal returns the original record for the same id and fingerprint', async (t) => {
  const root = await tempRoot(t, 'journal-idempotent');
  const journal = new RequestJournal(root);

  const first = await journal.begin(beginRequest());
  assert.equal(first.created, true);
  assert.equal(first.record.state, 'accepted');
  assert.match(first.record.fingerprint, /^[0-9a-f]{64}$/);
  assert.equal(first.record.request_id, 'req-1');
  assert.equal(first.record.prompt, 'Summarize the build output');

  const reordered: BeginRequest = {
    prompt: 'Summarize the build output',
    native_session_id: 'native-1',
    session_id: 'session-1',
    requester: 'gateway',
    request_id: 'req-1'
  };
  assert.equal(journal.fingerprint(reordered), first.record.fingerprint);

  const again = await journal.begin(reordered);
  assert.equal(again.created, false);
  assert.deepEqual(again.record, first.record);

  const reloaded = await new RequestJournal(root).lookup('gateway', 'session-1', 'req-1');
  assert.deepEqual(reloaded, first.record);
});

test('journal rejects a reused id with a different fingerprint', async (t) => {
  const root = await tempRoot(t, 'journal-conflict');
  const journal = new RequestJournal(root);

  const first = await journal.begin(beginRequest());
  const error = await assertHostCode(
    journal.begin(beginRequest({ prompt: 'A completely different prompt' })),
    'conflict'
  );
  assert.match(error.message, /different fingerprint/);

  assert.deepEqual(await journal.lookup('gateway', 'session-1', 'req-1'), first.record);
});

test('journal keeps different ids with the same prompt independent', async (t) => {
  const root = await tempRoot(t, 'journal-independent');
  const journal = new RequestJournal(root);

  const first = await journal.begin(beginRequest({ request_id: 'req-a' }));
  const second = await journal.begin(beginRequest({ request_id: 'req-b' }));
  assert.equal(first.created, true);
  assert.equal(second.created, true);
  assert.notEqual(first.record.fingerprint, second.record.fingerprint);

  await journal.update(first.record, { state: 'running', attempt_id: 'attempt-a' });

  const lookupFirst = await journal.lookup('gateway', 'session-1', 'req-a');
  const lookupSecond = await journal.lookup('gateway', 'session-1', 'req-b');
  assert.equal(lookupFirst?.state, 'running');
  assert.equal(lookupFirst?.attempt_id, 'attempt-a');
  assert.deepEqual(lookupSecond, second.record);
  assert.equal(lookupSecond?.state, 'accepted');
  assert.equal(lookupSecond?.attempt_id, undefined);

  const otherNamespace = await journal.begin(beginRequest({ request_id: 'req-a', requester: 'other' }));
  assert.equal(otherNamespace.created, true);
  assert.equal((await journal.lookup('other', 'session-1', 'req-a'))?.requester, 'other');
});

test('journal update and lookup round-trip a request record', async (t) => {
  const root = await tempRoot(t, 'journal-update');
  const journal = new RequestJournal(root);

  const begun = await journal.begin(beginRequest());
  const updated = await journal.update(begun.record, {
    state: 'running',
    task_id: 'task-1',
    attempt_id: 'attempt-1'
  });
  assert.equal(updated.state, 'running');
  assert.equal(updated.task_id, 'task-1');
  assert.equal(updated.attempt_id, 'attempt-1');
  assert.ok(Number.isFinite(Date.parse(updated.updated_at)));
  assert.ok(Date.parse(updated.updated_at) >= Date.parse(updated.created_at));

  assert.deepEqual(await journal.lookup('gateway', 'session-1', 'req-1'), updated);
  assert.equal(await journal.lookup('gateway', 'session-1', 'missing'), undefined);
  assert.equal(await journal.lookup('gateway', 'session-2', 'req-1'), undefined);
});

function leasePath(root: string, sessionId: string): string {
  return join(root, `${createHash('sha256').update(sessionId).digest('hex')}.json`);
}

function findDeadPid(): number {
  for (const pid of [2_147_483_646, 999_999, 1_234_567, 4_194_304]) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return pid;
    }
  }
  throw new Error('could not find an unused process id');
}

test('lease acquire, heartbeat, assertOwned, and release', async (t) => {
  const root = await tempRoot(t, 'lease-lifecycle');
  const lease = new SessionLease(root);
  const sessionId = 'session-1';

  const record = await lease.acquire(sessionId, 'owner-a', 'adapter_created');
  assert.equal(record.session_id, sessionId);
  assert.equal(record.owner, 'owner-a');
  assert.equal(record.pid, process.pid);
  assert.equal(record.attestation, 'adapter_created');
  assert.ok(Number.isFinite(Date.parse(record.acquired_at)));
  assert.ok(Number.isFinite(Date.parse(record.heartbeat_at)));
  assert.deepEqual(await lease.read(sessionId), record);

  await lease.assertOwned(sessionId, 'owner-a');
  await assertHostCode(lease.assertOwned(sessionId, 'owner-b'), 'session_not_exclusive');

  await lease.heartbeat(sessionId, 'owner-a');
  const beaten = await lease.read(sessionId);
  assert.ok(beaten);
  assert.ok(Date.parse(beaten.heartbeat_at) >= Date.parse(record.heartbeat_at));
  await assertHostCode(lease.heartbeat(sessionId, 'owner-b'), 'busy');

  await lease.release(sessionId, 'owner-b');
  assert.ok(await lease.read(sessionId));
  await lease.release(sessionId, 'owner-a');
  assert.equal(await lease.read(sessionId), undefined);
  await assertHostCode(lease.assertOwned(sessionId, 'owner-a'), 'session_not_exclusive');
});

test('lease reports busy while another live owner holds it', async (t) => {
  const root = await tempRoot(t, 'lease-busy');
  const lease = new SessionLease(root);
  const sessionId = 'session-1';

  await lease.acquire(sessionId, 'owner-a', 'operator_closed');
  await assertHostCode(lease.acquire(sessionId, 'owner-b', 'adapter_created'), 'busy');
  assert.equal((await lease.read(sessionId))?.owner, 'owner-a');
});

test('keeps a live owner busy even when its heartbeat is stale', async (t) => {
  const root = await tempRoot(t, 'lease-stale-heartbeat');
  const lease = new SessionLease(root);
  const sessionId = 'session-1';

  await lease.acquire(sessionId, 'owner-a', 'adapter_created');
  const path = leasePath(root, sessionId);
  const stored = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
  stored.heartbeat_at = new Date(Date.now() - 60_000).toISOString();
  await writeFile(path, JSON.stringify(stored), 'utf8');

  await assertHostCode(lease.acquire(sessionId, 'owner-b', 'operator_closed', 1_000), 'busy');
  assert.equal((await lease.read(sessionId))?.owner, 'owner-a');
});

test('lease takes over an owner whose process is gone', async (t) => {
  const root = await tempRoot(t, 'lease-stale-pid');
  const lease = new SessionLease(root);
  const sessionId = 'session-1';

  await lease.acquire(sessionId, 'owner-a', 'adapter_created');
  const path = leasePath(root, sessionId);
  const stored = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
  stored.pid = findDeadPid();
  await writeFile(path, JSON.stringify(stored), 'utf8');

  const takeover = await lease.acquire(sessionId, 'owner-b', 'adapter_created', 120_000);
  assert.equal(takeover.owner, 'owner-b');
  assert.equal(takeover.pid, process.pid);
  assert.equal((await lease.read(sessionId))?.owner, 'owner-b');
});

test('lease requires an explicit attestation', async (t) => {
  const root = await tempRoot(t, 'lease-attestation');
  const lease = new SessionLease(root);
  const sessionId = 'session-1';

  await assertHostCode(
    lease.acquire(sessionId, 'owner-a', '' as LeaseAttestation),
    'session_not_exclusive'
  );
  await assertHostCode(
    lease.acquire(sessionId, 'owner-a', undefined as unknown as LeaseAttestation),
    'session_not_exclusive'
  );
  assert.equal(await lease.read(sessionId), undefined);
});
