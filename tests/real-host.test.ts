import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, extname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { PiHostService, type PiHostConfig } from '../src/host.js';
import { RpcPiRuntime, type OpenRuntimeOptions } from '../src/pi/runtime.js';
import { detectPiPackageEntry } from './support/fake-runtime.js';

const REAL_ENV = 'PI_ROVEWIRE_REAL';
const SESSION_ID = 'dsh2pi-real-host';
const MODEL_ID = 'dsh2pi-model';
const PROVIDER_ID = 'dsh2pimock';
const HISTORY_MARKER = 'DSH2PI_HISTORY_MARKER_7d3c';
const FIRST_MARKER = 'DSH2PI_FIRST_MESSAGE';
const SECOND_MARKER = 'DSH2PI_SECOND_MESSAGE';
const TOOL_MARKER = 'DSH2PI_TOOL_MARKER';
const SLOW_MARKER = 'DSH2PI_SLOW_MARKER';
const SAME_TEXT_MARKER = 'DSH2PI_SAME_TEXT_MARKER';

interface MockModule {
  startMockOpenAI(options?: { model?: string }): Promise<{
    baseUrl: string;
    requests: Array<{ toolResult: boolean; aborted: boolean; body: unknown }>;
    readonly requestCount: number;
    waitForSlowRequest(timeoutMs?: number): Promise<void>;
    close(): Promise<void>;
  }>;
}

async function loadMockModule(): Promise<MockModule> {
  const candidates = [
    new URL('../support/mock-openai.mjs', import.meta.url),
    new URL('../../tests/support/mock-openai.mjs', import.meta.url)
  ];
  for (const candidate of candidates) {
    if (existsSync(fileURLToPath(candidate))) {
      return (await import(candidate.href)) as unknown as MockModule;
    }
  }
  throw new Error('tests/support/mock-openai.mjs was not found');
}



test(
  'real Pi host: discover, bind, read history, submit, tools, busy, cancel, restart',
  { skip: process.env[REAL_ENV] === '1' ? false : `set ${REAL_ENV}=1`, timeout: 240_000 },
  async (t) => {
    const detected = await detectPiPackageEntry();
    const piPackage = process.env.PI_ROVEWIRE_PACKAGE ?? detected.entry;
    const piCli =
      process.env.PI_ROVEWIRE_CLI ??
      (piPackage
        ? join(dirname(piPackage), 'bundle', extname(piPackage) === '.ts' ? 'cli.ts' : 'cli.js')
        : undefined);
    assert.ok(piCli, 'set PI_ROVEWIRE_CLI to the installed Pi CLI bundle');
    assert.ok(piPackage, 'set PI_ROVEWIRE_PACKAGE to the installed Pi package entry');

    const mock = await (await loadMockModule()).startMockOpenAI({ model: MODEL_ID });
    const root = await mkdtemp(join(tmpdir(), 'rovewire-dsh2pi-host-'));
    const agentDir = join(root, 'agent');
    const sessionDir = join(root, 'sessions');
    const workspace = join(root, 'workspace');
    const readonlyWorkspace = join(root, 'readonly-workspace');
    const stateDir = join(root, 'state');
    const homeDir = join(root, 'home');
    await Promise.all([
      mkdir(agentDir),
      mkdir(sessionDir),
      mkdir(workspace),
      mkdir(readonlyWorkspace),
      mkdir(stateDir),
      mkdir(homeDir)
    ]);
    t.after(async () => {
      await mock.close();
      await rm(root, { recursive: true, force: true });
    });

    await writeFile(
      join(agentDir, 'models.json'),
      JSON.stringify({
        providers: {
          [PROVIDER_ID]: {
            baseUrl: mock.baseUrl,
            api: 'openai-completions',
            apiKey: 'dsh2pi-mock-key',
            models: [
              {
                id: MODEL_ID,
                name: 'DSH2PI Mock',
                reasoning: false,
                input: ['text', 'image'],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 128000,
                maxTokens: 4096
              }
            ]
          }
        }
      })
    );

    const env: Record<string, string> = {
      PI_CODING_AGENT_DIR: agentDir,
      PI_CODING_AGENT_SESSION_DIR: sessionDir,
      HOME: homeDir,
      USERPROFILE: homeDir,
      XDG_CONFIG_HOME: join(homeDir, '.config'),
      XDG_DATA_HOME: join(homeDir, '.local', 'share'),
      XDG_STATE_HOME: join(homeDir, '.local', 'state'),
      XDG_CACHE_HOME: join(homeDir, '.cache')
    };
    const runtimeFactory = (options: OpenRuntimeOptions) =>
      RpcPiRuntime.open({ ...options, env });

    const config: PiHostConfig = {
      workspaces: [
        {
          id: 'ws-real',
          title: 'Real Pi workspace',
          path: workspace,
          read_peers: ['desktop'],
          continue_peers: ['desktop'],
          create_peers: ['desktop']
        },
        {
          id: 'ws-readonly',
          title: 'Read-only workspace',
          path: readonlyWorkspace,
          read_peers: ['desktop'],
          continue_peers: [],
          create_peers: []
        }
      ],
      sessionDir,
      agentDir,
      stateDir,
      piCli,
      piPackageEntry: piPackage,
      provider: PROVIDER_ID,
      model: MODEL_ID,
      tools: ['bash'],
      runtimeFactory
    };

    // Phase 1: create a closed session with unique history through the real CLI.
    const creator = await RpcPiRuntime.open({
      piCli,
      workspace,
      agentDir,
      sessionDir,
      nativeSessionId: SESSION_ID,
      provider: PROVIDER_ID,
      model: MODEL_ID,
      tools: ['bash'],
      env
    });
    const settled = creator.waitForSettled(60_000);
    const accepted = await creator.prompt(
      `${HISTORY_MARKER} A4_SETUP answer this pre-existing question`
    );
    assert.equal(accepted.disposition, 'started');
    const firstSettle = (await settled) as Record<string, unknown>;
    assert.equal(firstSettle.aborted, false);
    const creatorState = await creator.state();
    assert.equal(creatorState.session_id, SESSION_ID);
    const sessionFile = creatorState.session_file;
    assert.ok(sessionFile);
    await creator.close();

    // The adapter sees the closed session by workspace path.
    let host = new PiHostService(config);
    t.after(async () => {
      await host.close().catch(() => undefined);
    });
    let catalog = await host.catalog('desktop');
    assert.deepEqual(catalog.workspaces.map((entry) => entry.workspace_id), ['ws-real', 'ws-readonly']);
    const listed = catalog.sessions.find((entry) => entry.native_session_id === SESSION_ID);
    assert.ok(listed, `catalog did not list ${SESSION_ID}: ${JSON.stringify(catalog.sessions)}`);
    assert.equal(listed.busy, false);

    const opened = await host.open('desktop', {
      workspace_id: 'ws-real',
      native_session_id: SESSION_ID,
      mode: 'continue'
    });
    assert.equal(opened.native_session_id, SESSION_ID);
    assert.equal(opened.busy, false);

    // Imported history is projected without system/private content.
    const imported = await host.read('desktop', opened.session_id, 0, 64);
    assert.deepEqual(imported.gaps, []);
    const r2 = (op: string, body: object) => host.exchange('desktop', {
      method: 'host_exchange', revision: 2, op,
      request_id: '6b968cd8-2440-43dd-8f98-25202035200c',
      target: { session_id: opened.session_id, binding_id: 'test-binding', workspace_id: 'ws-real' }, body
    });
    const requestsBeforeManagement = mock.requestCount;
    assert.match(JSON.stringify(await r2('session.resume', {})), /completed/);
    assert.match(JSON.stringify(await r2('session.rename', { title: 'R2 sample' })), /R2 sample/);
    const selected = { provider: PROVIDER_ID, model_id: MODEL_ID };
    const models = await r2('model.list', {}) as { result: { models: object[] } };
    assert.deepEqual(models.result.models, [selected]);
    assert.match(JSON.stringify(await r2('model.select', { model: selected, scope: 'session' })), /effective/);
    assert.match(JSON.stringify(await r2('model.select', { model: { ...selected, model_id: 'other' }, scope: 'session' })), /grant_denied/);
    assert.equal(mock.requestCount, requestsBeforeManagement);
    const r2History = await r2('sync.pull', { after: '0', limit: 256 });
    assert.match(JSON.stringify(r2History), /A4 setup reply/);
    const baseline = await r2('live.baseline', {}) as { result: { epoch: string } };
    assert.ok(baseline.result.epoch);
    const importedText = imported.events
      .filter((entry) => entry.event.type === 'agent_output')
      .map((entry) => (entry.event.type === 'agent_output' ? entry.event.text : ''))
      .join('\n');
    assert.match(importedText, /A4 setup reply/);
    const importedJson = JSON.stringify(imported.events);
    assert.equal(importedJson.includes('system prompt'), false);
    assert.equal(importedJson.includes('You are Pi'), false);

    const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMwqLgEAAJWAXtCQbGjAAAAAElFTkSuQmCC', 'base64');
    const attachmentsDir = join(stateDir, 'turn-attachments');
    await mkdir(attachmentsDir);
    const imagePath = join(attachmentsDir, 'test.png');
    await writeFile(imagePath, image);
    const imageRef = { path: imagePath, sha256: createHash('sha256').update(image).digest('hex'),
      bytes: image.length, media_type: 'image/png', name: 'test.png' };
    const note = Buffer.from('ATTACHMENT_TEXT_FROM_VERIFIED_DISK');
    const notePath = join(attachmentsDir, 'note.txt');
    await writeFile(notePath, note);
    const noteRef = { path: notePath, sha256: createHash('sha256').update(note).digest('hex'),
      bytes: note.length, media_type: 'application/octet-stream', name: 'note.txt' };

    // Two serial submissions persist in the original native session.
    const first = await host.submit(
      'desktop',
      opened.session_id,
      'dsh2pi-request-1',
      `${FIRST_MARKER} A4_FIRST continue in the original session`,
      undefined,
      [imageRef, noteRef]
    );
    assert.equal(first.outcome, 'completed');
    assert.equal(first.state, 'completed');
    assert.ok(mock.requests.some(request => /data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+/.test(JSON.stringify(request.body))),
      'the real Pi RPC passes the image to the local model provider');
    assert.ok(mock.requests.some(request => JSON.stringify(request.body).includes(note.toString())),
      'the real Pi RPC includes verified UTF-8 attachment text');
    const r2First = JSON.stringify(await r2('sync.pull', { after: '0', limit: 256 }));
    assert.doesNotMatch(r2First, /ATTACHMENT_TEXT_FROM_VERIFIED_DISK/);
    assert.match(r2First, /message.committed/);
    const live = await r2('live.pull', { epoch: baseline.result.epoch, after: '0', limit: 256 }) as {
      result: { frames: { kind: string; index: number; stream_id: string }[] };
    };
    const frames = live.result.frames;
    assert.equal(frames[0]?.kind, 'stream.started');
    assert.ok(frames.some(frame => frame.kind === 'content.delta'));
    assert.equal(frames.at(-1)?.kind, 'stream.ended');
    assert.ok(frames.every((frame, i) => frame.index === i && frame.stream_id === frames[0]!.stream_id));
    const idle = await r2('live.baseline', {}) as { result: { active: unknown[] } };
    assert.deepEqual(idle.result.active, []);
    const projectedAfterFirst = await host.read('desktop', opened.session_id, 0, 256);
    assert.doesNotMatch(JSON.stringify(projectedAfterFirst.events), /ATTACHMENT_TEXT_FROM_VERIFIED_DISK/);
    const second = await host.submit(
      'desktop',
      opened.session_id,
      'dsh2pi-request-2',
      `${SECOND_MARKER} A4_SECOND answer again`,
      undefined
    );
    assert.equal(second.outcome, 'completed');
    assert.equal(second.state, 'completed');

    // A real, side-effect-free bash tool call is projected with a verified detail.
    const toolTurn = await host.submit(
      'desktop',
      opened.session_id,
      'dsh2pi-request-3',
      `${TOOL_MARKER} A4_RUN_BASH run the safe bash echo`,
      undefined
    );
    assert.equal(toolTurn.outcome, 'completed');
    const toolEvent = toolTurn.events.find((entry) => entry.event.type === 'tool_call');
    assert.ok(toolEvent, `tool call was not projected: ${JSON.stringify(toolTurn.events)}`);
    if (!toolEvent || toolEvent.event.type !== 'tool_call') throw new Error('missing tool event');
    assert.equal(toolEvent.event.name, 'bash');
    assert.equal(toolEvent.event.status, 'completed');
    assert.match(toolEvent.event.summary, /^Tool call bash: completed$/);
    assert.ok(toolEvent.event.detail_ref);
    assert.equal(Object.prototype.hasOwnProperty.call(toolEvent, 'detail'), false);
    const detail = await host.detail('desktop', toolEvent.event.detail_ref as string);
    assert.equal(
      createHash('sha256').update(detail.content).digest('hex'),
      (toolEvent.event.detail_ref as string).slice('sha256/'.length)
    );
    assert.match(detail.content, /a4-tool-ok/);

    // Authorized create works; an unauthorized workspace cannot create.
    await assert.rejects(
      host.create('desktop', { workspace_id: 'ws-readonly', request_id: 'dsh2pi-create-denied' }),
      (error: unknown) =>
        error instanceof Error && (error as { code?: string }).code === 'grant_denied'
    );
    const created = await host.create('desktop', {
      workspace_id: 'ws-real',
      request_id: 'dsh2pi-create-1'
    });
    assert.match(created.native_session_id, /^rovewire-[a-f0-9]{24}$/);
    const createdTurn = await host.submit(
      'desktop',
      created.session_id,
      'dsh2pi-created-1',
      `${FIRST_MARKER} A4_FIRST created-session prompt`,
      undefined
    );
    assert.equal(createdTurn.outcome, 'completed');

    // A lost receipt is retried by request ID without a second execution.
    const requestsBeforeRetry = mock.requestCount;
    await assert.rejects(host.submit(
      'desktop', opened.session_id, 'dsh2pi-request-1',
      `${FIRST_MARKER} A4_FIRST continue in the original session`, undefined
    ), { code: 'conflict' });
    const retried = await host.submit(
      'desktop',
      opened.session_id,
      'dsh2pi-request-1',
      `${FIRST_MARKER} A4_FIRST continue in the original session`,
      undefined,
      [imageRef, noteRef]
    );
    assert.equal(retried.attempt_id, first.attempt_id);
    assert.equal(mock.requestCount, requestsBeforeRetry);

    // Two actively distinct requests with identical text both execute.
    const sameText = `${SAME_TEXT_MARKER} A4_SECOND identical text`;
    const requestsBeforeSameText = mock.requestCount;
    await host.submit('desktop', opened.session_id, 'dsh2pi-same-1', sameText, undefined);
    await host.submit('desktop', opened.session_id, 'dsh2pi-same-2', sameText, undefined);
    assert.ok(
      mock.requestCount >= requestsBeforeSameText + 2,
      `expected two provider turns, saw ${mock.requestCount - requestsBeforeSameText}`
    );

    // Busy rejection is scoped to the adapter-owned Pi run, not an external process.
    const slowSubmit = host.submit(
      'desktop',
      opened.session_id,
      'dsh2pi-request-4',
      `${SLOW_MARKER} A4_SLOW_ABORT hold the stream open`,
      undefined
    );
    await mock.waitForSlowRequest(20_000);
    const attempt = await host.lookup('desktop', opened.session_id, 'dsh2pi-request-4');
    assert.ok(attempt?.attempt_id);
    // Ephemeral frames must surface the in-flight text before settlement, and
    // they must never enter the durable read.
    let liveBefore = await host.live('desktop', opened.session_id);
    for (let poll = 0; poll < 500; poll += 1) {
      if (liveBefore.frames.some((frame) => frame.text === 'A4 slow response partial')) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
      liveBefore = await host.live('desktop', opened.session_id);
    }
    assert.ok(
      liveBefore.frames.some(
        (frame) => frame.kind === 'text_delta' && frame.text === 'A4 slow response partial'
      ),
      `expected a transient slow delta: ${JSON.stringify(liveBefore.frames)}`
    );
    assert.equal(liveBefore.frames.every((frame) => frame.transient === true), true);
    assert.equal(typeof liveBefore.next_live_checkpoint, 'string');
    const durableBefore = await host.read('desktop', opened.session_id, 0, 256);
    assert.equal(
      durableBefore.events.some(
        (entry) =>
          entry.event.type === 'agent_output' &&
          entry.event.text.includes('A4 slow response partial')
      ),
      false,
      'a transient frame leaked into durable history'
    );
    const requestsBeforeBusy = mock.requestCount;
    await assert.rejects(
      host.submit(
        'desktop',
        opened.session_id,
        'dsh2pi-request-5',
        `${FIRST_MARKER} A4_FIRST must not start while busy`,
        undefined
      ),
      (error: unknown) =>
        error instanceof Error && (error as { code?: string }).code === 'busy'
    );
    assert.equal(mock.requestCount, requestsBeforeBusy);
    const cancelled = await host.cancel(
      'desktop',
      opened.session_id,
      attempt.attempt_id,
      'dsh2pi-request-4'
    );
    assert.equal(cancelled.cancelled, true);
    assert.equal(cancelled.evidence.agent_settled_aborted, true);
    const cancelledResult = await slowSubmit;
    assert.equal(cancelledResult.outcome, 'cancelled');
    assert.ok(mock.requests.some((request) => request.aborted));

    const beforeRestartRequests = mock.requestCount;
    const beforeRestart = await host.read('desktop', opened.session_id, 0, 256);
    const beforeRestartCount = beforeRestart.events.length;
    await host.close();

    // Restart: rebind the same native session and re-read the same history.
    host = new PiHostService(config);
    const recovery = await host.recover();
    assert.equal(recovery.resolved, 0, `recovery changed terminal requests: ${JSON.stringify(recovery.records)}`);
    assert.equal(recovery.replayed, 0, 'recovery replayed an already acknowledged event');
    assert.equal(
      recovery.records.every((record) => record.state !== 'running' && record.state !== 'accepted'),
      true,
      'recovery left a terminal request non-terminal'
    );
    const reopenedCatalog = await host.catalog('desktop');
    assert.ok(reopenedCatalog.sessions.some((entry) => entry.native_session_id === SESSION_ID));
    const reopened = await host.open('desktop', {
      workspace_id: 'ws-real',
      native_session_id: SESSION_ID,
      mode: 'read'
    });
    const history = await host.read('desktop', reopened.session_id, 0, 256);
    assert.deepEqual(history.gaps, []);
    assert.equal(history.events.length, beforeRestartCount);
    assert.equal(history.latest_cursor, history.next_cursor);
    const userTexts = history.events
      .filter((entry) => entry.event.type === 'user_input')
      .map((entry) => (entry.event.type === 'user_input' ? entry.event.text : ''));
    for (const marker of [HISTORY_MARKER, FIRST_MARKER, SECOND_MARKER, TOOL_MARKER, SLOW_MARKER]) {
      assert.equal(
        userTexts.filter((text) => text.includes(marker)).length,
        1,
        `user prompt ${marker} was projected more than once: ${JSON.stringify(userTexts)}`
      );
    }
    assert.equal(
      userTexts.filter((text) => text.includes(SAME_TEXT_MARKER)).length,
      2,
      'two distinct requests with identical text must each be projected once'
    );
    assert.equal(
      mock.requestCount,
      beforeRestartRequests,
      'reopening and reading history must not re-run prompts'
    );

    // Pagination shares one durable cursor space with no duplicates or gaps.
    const expected = history.events.map((entry) => entry.native_position);
    const pageSize = 2;
    const positions: number[] = [];
    let cursor = 0;
    for (let page = 0; page < 64; page += 1) {
      const chunk = await host.read('desktop', reopened.session_id, cursor, pageSize);
      positions.push(...chunk.events.map((entry) => entry.native_position));
      cursor = chunk.next_cursor;
      if (!chunk.has_more) break;
    }
    assert.deepEqual(positions, expected);
    assert.equal(new Set(positions).size, positions.length);

    const persisted = await readFile(sessionFile, 'utf8');
    for (const marker of [HISTORY_MARKER, FIRST_MARKER, SECOND_MARKER, TOOL_MARKER]) {
      assert.equal(
        persisted.split(marker).length - 1,
        1,
        `${marker} was persisted ${persisted.split(marker).length - 1} times in the native session`
      );
    }
    assert.equal(persisted.includes(SLOW_MARKER), true);
    await host.close();
  }
);