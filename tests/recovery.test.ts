import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { PiHostService, type PiHostConfig } from '../src/host.js';
import { RequestJournal } from '../src/journal.js';
import { Outbox, type PendingEvent } from '../src/outbox.js';
import { validateProfile } from '../src/profile.js';
import { LocalReplayLog, type ReplayEntry, type ReplaySink } from '../src/recovery.js';
import type { RequestRecord } from '../src/types.js';
import {
  FakeRuntimeFactory,
  PRIVATE_MARKER,
  appendLinked,
  assistantEntry,
  createTestEnvironment,
  detectPiPackageEntry,
  turnEntries,
  userEntry,
  writeSessionFixture,
  writableSyntheticEntries,
  type FakeRuntime,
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

async function openWrite(
  host: PiHostService,
  env: TestEnvironment
): Promise<{ sessionId: string }> {
  const opened = await host.open('alice', {
    workspace_id: 'ws-a',
    native_session_id: env.sessionId,
    mode: 'write',
    attestation: 'operator_closed'
  });
  return { sessionId: opened.session_id };
}

async function readJournalRecord(
  env: TestEnvironment,
  sessionId: string,
  requestId: string
): Promise<RequestRecord | undefined> {
  return new RequestJournal(join(env.stateDir, 'requests')).lookup(
    'alice',
    sessionId,
    requestId
  );
}

async function prepareRunningRequest(
  env: TestEnvironment,
  sessionId: string,
  requestId: string,
  prompt: string,
  attemptId: string,
  baselineEntryId?: string
): Promise<void> {
  const journal = new RequestJournal(join(env.stateDir, 'requests'));
  const profile = validateProfile(
    {
      schema: 'rovewire.agent-profile.v1',
      workspace_id: 'ws-a',
      approval_policy: 'never',
      streaming: 'final_only',
      mcp: 'disabled'
    },
    'ws-a'
  );
  const begun = await journal.begin({
    request_id: requestId,
    requester: 'alice',
    session_id: sessionId,
    native_session_id: env.sessionId,
    prompt,
    profile_digest: profile.digest
  });
  await journal.update(begun.record, {
    state: 'running',
    task_id: `task-${requestId}`,
    attempt_id: attemptId,
    ...(baselineEntryId ? { baseline_entry_id: baselineEntryId } : {})
  });
}

async function stagePending(
  env: TestEnvironment,
  attemptId: string,
  pending: PendingEvent
): Promise<void> {
  const outbox = new Outbox(join(env.stateDir, 'outbox'));
  if (await outbox.reserve(attemptId)) {
    // The attempt marker is not part of the assertion; reserve is one-shot.
  }
  await outbox.stage(attemptId, pending);
}

test(
  'recover keeps a completed request terminal and never reopens a runtime',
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
    const first = hostFor(env, factory);
    const { sessionId } = await openWrite(first, env);
    const submitted = await first.submit('alice', sessionId, 'done-1', 'first prompt', undefined);
    assert.equal(submitted.state, 'completed');
    assert.equal(factory.promptCount, 1);
    const stored = await readJournalRecord(env, sessionId, 'done-1');
    assert.equal(stored?.state, 'completed');
    assert.equal(stored?.baseline_entry_id, writableSyntheticEntries().at(-1)?.id);
    await first.close();

    const detached = new FakeRuntimeFactory({ sessionId: env.sessionId });
    const second = hostFor(env, detached);
    t.after(async () => {
      await second.close();
      await rm(env.root, { recursive: true, force: true });
    });
    const report = await second.recover();
    assert.equal(report.scanned, 1);
    assert.equal(report.terminal_skipped, 1);
    assert.equal(report.resolved, 0);
    const record = report.records.find((item) => item.request_id === 'done-1');
    assert.ok(record);
    assert.equal(record?.receipt, 'skipped');
    assert.equal(record?.state, 'completed');
    assert.equal(detached.calls.length, 0);
    assert.equal(detached.promptCount, 0);

    const repeated = await second.submit('alice', sessionId, 'done-1', 'first prompt', undefined);
    assert.equal(repeated.state, 'completed');
    assert.equal(repeated.attempt_id, submitted.attempt_id);
    assert.deepEqual(repeated.events, []);
    assert.equal(detached.calls.length, 0);
    assert.equal(detached.promptCount, 0);
    assert.equal((await readJournalRecord(env, sessionId, 'done-1'))?.state, 'completed');
  }
);

test(
  'recover replays a lost outbox acknowledgement once without re-execution',
  { skip: needsPi },
  async (t) => {
    const env = await createTestEnvironment();
    const prompt = 'RECOVERY_LOST_ACK_PROMPT';
    const prior = appendLinked(
      writableSyntheticEntries(),
      userEntry('recovery-prior-user', 'earlier question'),
      assistantEntry('recovery-prior-assistant', 'earlier answer', 'stop')
    );
    const entries = appendLinked(
      prior,
      userEntry('recovery-user-1', prompt),
      assistantEntry('recovery-assistant-1', 'durable recovered reply', 'stop')
    );
    await writeSessionFixture(env.sessionFile, env.sessionId, env.workspace, entries);
    const factory = new FakeRuntimeFactory({ sessionId: env.sessionId });
    const host = hostFor(env, factory);
    t.after(async () => {
      await host.close();
      await rm(env.root, { recursive: true, force: true });
    });
    const { sessionId } = await openWrite(host, env);
    const attemptId = 'attempt-lost-ack';
    await prepareRunningRequest(
      env,
      sessionId,
      'lost-ack',
      prompt,
      attemptId,
      prior.at(-1)?.id
    );
    const outbox = new Outbox(join(env.stateDir, 'outbox'));
    const pending: PendingEvent = {
      position: 1,
      ingress_id: outbox.ingressId(attemptId, 1),
      event: { type: 'agent_output', text: 'durable recovered reply' }
    };
    await stagePending(env, attemptId, pending);

    const log = new LocalReplayLog(join(env.stateDir, 'replay'));
    const seen: ReplayEntry[] = [];
    const hook: ReplaySink = {
      replay: async (entry) => {
        seen.push(entry);
        return log.replay(entry);
      }
    };
    const report = await host.recover(hook);
    assert.equal(report.scanned, 1);
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.ingress_id, pending.ingress_id);
    assert.equal(seen[0]?.request_id, 'lost-ack');
    assert.equal(seen[0]?.native_session_id, env.sessionId);
    assert.equal(report.resolved, 1);
    assert.equal(report.replayed, 1);
    assert.equal(report.duplicated, 0);
    const record = report.records[0];
    assert.ok(record);
    assert.equal(record?.receipt, 'proven');
    assert.equal(record?.outcome, 'completed');
    assert.deepEqual(record?.replayed_ingress_ids, [pending.ingress_id]);

    const journalRecord = await readJournalRecord(env, sessionId, 'lost-ack');
    assert.equal(journalRecord?.state, 'completed');
    const outboxAfter = await outbox.load(attemptId);
    assert.equal(outboxAfter.terminal, 'completed');
    assert.equal(outboxAfter.position, 1);
    assert.equal(outboxAfter.pending, undefined);

    const delivered = await log.list();
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0]?.ingress_id, pending.ingress_id);
    assert.equal(factory.calls.length, 0);
    assert.equal(factory.promptCount, 0);

    // A crash between sink delivery and outbox acknowledgement re-offers the
    // same ingress ID; the sink reports it as a duplicate and still advances.
    await outbox.stage(attemptId, pending);
    const duplicateReport = await host.recover();
    assert.equal(duplicateReport.replayed, 0);
    assert.equal(duplicateReport.duplicated, 1);
    assert.equal(duplicateReport.terminal_skipped, 1);
    assert.equal((await log.list()).length, 1);
    assert.equal((await outbox.load(attemptId)).pending, undefined);

    const replay = await host.submit('alice', sessionId, 'lost-ack', prompt, undefined);
    assert.equal(replay.state, 'completed');
    assert.equal(replay.outcome, 'completed');
    assert.equal(replay.attempt_id, attemptId);
    assert.deepEqual(replay.events, []);
    assert.equal(factory.calls.length, 0);
    assert.equal(factory.promptCount, 0);
  }
);

test(
  'recover marks a crash before receipt outcome_unknown and never prompts',
  { skip: needsPi },
  async (t) => {
    const env = await createTestEnvironment();
    const factory = new FakeRuntimeFactory({ sessionId: env.sessionId });
    const host = hostFor(env, factory);
    t.after(async () => {
      await host.close();
      await rm(env.root, { recursive: true, force: true });
    });
    const { sessionId } = await openWrite(host, env);
    const attemptId = 'attempt-before-receipt';
    await prepareRunningRequest(
      env,
      sessionId,
      'unproven-1',
      'RECOVERY_UNPROVEN_PROMPT',
      attemptId,
      writableSyntheticEntries().at(-1)?.id
    );

    const report = await host.recover();
    assert.equal(report.resolved, 1);
    assert.equal(report.outcome_unknown, 1);
    const record = report.records[0];
    assert.ok(record);
    assert.equal(record?.receipt, 'absent');
    assert.equal(record?.state, 'outcome_unknown');
    assert.equal((await readJournalRecord(env, sessionId, 'unproven-1'))?.state, 'outcome_unknown');
    assert.equal((await new Outbox(join(env.stateDir, 'outbox')).load(attemptId)).terminal, 'outcome_unknown');
    assert.equal(factory.calls.length, 0);
    assert.equal(factory.promptCount, 0);

    const replay = await host.submit(
      'alice',
      sessionId,
      'unproven-1',
      'RECOVERY_UNPROVEN_PROMPT',
      undefined
    );
    assert.equal(replay.state, 'outcome_unknown');
    assert.equal(replay.outcome, 'outcome_unknown');
    assert.equal(factory.calls.length, 0);
    assert.equal(factory.promptCount, 0);

    const sticky = await host.recover();
    assert.equal(sticky.terminal_skipped, 1);
    assert.equal(sticky.resolved, 0);
    assert.equal((await readJournalRecord(env, sessionId, 'unproven-1'))?.state, 'outcome_unknown');
  }
);

test(
  'an adapter restart reopens the same native session and preserves history',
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
    const first = hostFor(env, factory);
    const { sessionId } = await openWrite(first, env);
    const one = await first.submit('alice', sessionId, 'restart-1', 'restart prompt one', undefined);
    assert.equal(one.outcome, 'completed');
    const two = await first.submit('alice', sessionId, 'restart-2', 'restart prompt two', undefined);
    assert.equal(two.outcome, 'completed');
    const runtime = factory.lastRuntime as FakeRuntime | undefined;
    assert.ok(runtime);
    await writeSessionFixture(
      env.sessionFile,
      env.sessionId,
      env.workspace,
      runtime.entryList
    );
    await first.close();

    const detached = new FakeRuntimeFactory({ sessionId: env.sessionId });
    const second = hostFor(env, detached);
    t.after(async () => {
      await second.close();
      await rm(env.root, { recursive: true, force: true });
    });
    const reopened = await second.open('alice', {
      workspace_id: 'ws-a',
      native_session_id: env.sessionId,
      mode: 'read'
    });
    assert.equal(reopened.session_id, sessionId);
    const history = await second.read('alice', sessionId, 0, 128);
    assert.equal(history.native_session_id, env.sessionId);
    const userTexts = history.events
      .filter((item) => item.event.type === 'user_input')
      .map((item) => (item.event.type === 'user_input' ? item.event.text : ''));
    assert.equal(userTexts.filter((text) => text === 'restart prompt one').length, 1);
    assert.equal(userTexts.filter((text) => text === 'restart prompt two').length, 1);
    assert.equal(detached.calls.length, 0);
    assert.equal(detached.promptCount, 0);
  }
);

test(
  'recover never republishes private system, custom, or context content',
  { skip: needsPi },
  async (t) => {
    const env = await createTestEnvironment();
    const entries = appendLinked(
      writableSyntheticEntries(),
      {
        type: 'message',
        id: 'private-system-1',
        message: { role: 'system', content: `${PRIVATE_MARKER} system instruction` }
      },
      {
        type: 'context_edit',
        id: 'private-context-1',
        targetId: 'submit-user-1',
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
    const { sessionId } = await openWrite(host, env);
    await prepareRunningRequest(
      env,
      sessionId,
      'private-1',
      'RECOVERY_PRIVATE_PROMPT',
      'attempt-private',
      entries.at(-1)?.id
    );
    const outbox = new Outbox(join(env.stateDir, 'outbox'));
    await stagePending(env, 'attempt-private', {
      position: 1,
      ingress_id: outbox.ingressId('attempt-private', 1),
      event: { type: 'agent_output', text: 'public recovered text' }
    });
    await host.recover();
    const read = await host.read('alice', sessionId, 0, 128);
    const serialized = JSON.stringify({ events: read.events, live: read.live, gaps: read.gaps });
    assert.equal(serialized.includes(PRIVATE_MARKER), false);
    assert.equal(
      read.events.some((item) => item.event.type === 'user_input' && item.event.text.includes('system')),
      false
    );
  }
);