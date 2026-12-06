import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { findSessionPath, listSessions, readSessionFile, samePath } from '../src/pi/discovery.js';
import { RpcPiRuntime, type OpenRuntimeOptions } from '../src/pi/runtime.js';
import { detectPiPackageEntry } from './support/fake-runtime.js';
import type { PiSessionEntry } from '../src/types.js';

const REAL_ENV = 'PI_ROVEWIRE_REAL';
const SESSION_ID = 'a4-real-session';
const MODEL_ID = 'a4-model';
const PROVIDER_ID = 'a4mock';

interface MockRequestRecord {
  path: string;
  body: unknown;
  toolResult: boolean;
  aborted: boolean;
}

interface MockOpenAIServer {
  url: string;
  baseUrl: string;
  model: string;
  requests: MockRequestRecord[];
  readonly requestCount: number;
  readonly slowRequestSeen: boolean;
  waitForSlowRequest(timeoutMs?: number): Promise<void>;
  close(): Promise<void>;
}

interface MockModule {
  startMockOpenAI(options?: { model?: string }): Promise<MockOpenAIServer>;
}

async function loadMockModule(): Promise<MockModule> {
  const candidates = [
    new URL('../support/mock-openai.mjs', import.meta.url),
    new URL('../../tests/support/mock-openai.mjs', import.meta.url)
  ];
  for (const candidate of candidates) {
    if (!existsSync(fileURLToPath(candidate))) continue;
    return (await import(candidate.href)) as unknown as MockModule;
  }
  throw new Error('tests/support/mock-openai.mjs was not found next to the compiled or source test');
}

function entryText(entry: PiSessionEntry): string {
  const content = entry.message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => (part && typeof part.text === 'string' ? part.text : ''))
    .join('');
}

function messageEntries(entries: PiSessionEntry[], role: string): PiSessionEntry[] {
  return entries.filter((entry) => entry.message?.role === role);
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

async function promptAndSettle(runtime: RpcPiRuntime, text: string): Promise<Record<string, unknown>> {
  const settled = runtime.waitForSettled(30_000);
  const accepted = await runtime.prompt(text);
  assert.equal(accepted.disposition, 'started', `prompt was not started: ${text}`);
  return (await settled) as Record<string, unknown>;
}

test(
  'real Pi integration: list, open, prompts, bash tool, abort, reopen history',
  {
    skip:
      process.env[REAL_ENV] === '1'
        ? false
        : `set ${REAL_ENV}=1 to run the real installed Pi integration test`,
    timeout: 180_000
  },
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
    assert.ok(existsSync(piCli), `Pi CLI not found at ${piCli}`);
    assert.ok(existsSync(piPackage), `Pi package entry not found at ${piPackage}`);

    const mockModule = await loadMockModule();
    const mock = await mockModule.startMockOpenAI({ model: MODEL_ID });

    const root = await mkdtemp(join(tmpdir(), 'rovewire-a4-real-'));
    const agentDir = join(root, 'agent');
    const sessionDir = join(root, 'sessions');
    const workspace = join(root, 'workspace');
    const homeDir = join(root, 'home');
    await Promise.all([
      mkdir(agentDir),
      mkdir(sessionDir),
      mkdir(workspace),
      mkdir(homeDir)
    ]);
    t.after(async () => {
      await mock.close();
      await rm(root, { recursive: true, force: true });
    });

    await writeFile(
      join(agentDir, 'models.json'),
      JSON.stringify(
        {
          providers: {
            [PROVIDER_ID]: {
              baseUrl: mock.baseUrl,
              api: 'openai-completions',
              apiKey: 'a4-mock-key',
              models: [
                {
                  id: MODEL_ID,
                  name: 'A4 Mock',
                  reasoning: false,
                  input: ['text'],
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  contextWindow: 128000,
                  maxTokens: 4096
                }
              ]
            }
          }
        },
        null,
        2
      )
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
    const base: OpenRuntimeOptions = {
      piCli,
      workspace,
      agentDir,
      sessionDir,
      provider: PROVIDER_ID,
      model: MODEL_ID,
      tools: ['bash'],
      env
    };

    const runtimes: RpcPiRuntime[] = [];
    const open = async (extra: Partial<OpenRuntimeOptions>): Promise<RpcPiRuntime> => {
      const runtime = await RpcPiRuntime.open({ ...base, ...extra });
      runtimes.push(runtime);
      return runtime;
    };

    try {
      // Create the session through the real CLI so SessionManager can discover it.
      const creator = await open({ nativeSessionId: SESSION_ID });
      const created = await promptAndSettle(creator, 'A4_SETUP create this session');
      assert.equal(created.aborted, false);
      const createdState = await creator.state();
      assert.equal(createdState.session_id, SESSION_ID);
      assert.ok(createdState.session_file, 'Pi did not report a session file');
      const sessionFile = createdState.session_file;
      assert.ok(isInside(sessionDir, sessionFile), `session file escaped the isolated dir: ${sessionFile}`);
      assert.ok(existsSync(sessionFile), `session file was not persisted: ${sessionFile}`);
      await creator.close();

      const listed = await listSessions(workspace, sessionDir, piPackage);
      const found = listed.find((info) => info.id === SESSION_ID);
      assert.ok(
        found,
        `SessionManager.list did not find the pre-created session; saw ${JSON.stringify(
          listed.map((info) => ({ id: info.id, cwd: info.cwd }))
        )}`
      );
      assert.ok(samePath(found.cwd, workspace), `session cwd ${found.cwd} does not match ${workspace}`);
      assert.ok(samePath(found.path, sessionFile), `listed path ${found.path} does not match ${sessionFile}`);
      const discoveredPath = await findSessionPath(SESSION_ID, workspace, sessionDir, piPackage);
      assert.ok(samePath(discoveredPath, sessionFile));

      // Open the existing session by native ID.
      const runtime = await open({ nativeSessionId: SESSION_ID });
      assert.equal(
        runtime.stderr().includes('creating a new session'),
        false,
        `Pi created a fresh session instead of opening the existing one: ${runtime.stderr()}`
      );
      const openedState = await runtime.state();
      assert.equal(openedState.session_id, SESSION_ID);
      assert.ok(openedState.session_file, 'reopened Pi session has no session file');
      assert.ok(samePath(openedState.session_file, sessionFile));
      assert.ok(openedState.message_count >= 2, `expected setup history, saw ${openedState.message_count}`);

      // Two serial prompts, each settled before the next is submitted.
      const first = await promptAndSettle(runtime, 'A4_FIRST first serial prompt');
      assert.equal(first.aborted, false);
      const afterFirst = await runtime.state();
      const second = await promptAndSettle(runtime, 'A4_SECOND second serial prompt');
      assert.equal(second.aborted, false);
      const afterSecond = await runtime.state();
      assert.ok(
        afterSecond.message_count >= afterFirst.message_count + 2,
        `second prompt did not append history: ${afterFirst.message_count} -> ${afterSecond.message_count}`
      );

      // One side-effect-free bash tool call.
      const bash = await promptAndSettle(runtime, 'A4_RUN_BASH run the side-effect-free bash tool');
      assert.equal(bash.aborted, false);
      const afterBash = await runtime.state();
      assert.ok(afterBash.message_count >= afterSecond.message_count + 3);
      const liveEntries = (await runtime.entries()).entries;
      const toolResults = messageEntries(liveEntries, 'toolResult');
      assert.ok(
        toolResults.some((entry) => entryText(entry).includes('a4-tool-ok')),
        `bash tool result was not recorded: ${JSON.stringify(
          toolResults.map((entry) => entryText(entry))
        )}`
      );
      assert.ok(
        mock.requests.some(
          (request) =>
            request.toolResult && JSON.stringify(request.body).includes('A4_RUN_BASH')
        ),
        'mock provider never received the tool result follow-up request'
      );

      // Abort a prompt whose provider stream never finishes.
      const abortedSettled = runtime.waitForSettled(30_000);
      const slow = await runtime.prompt('A4_SLOW_ABORT hold the response open');
      assert.equal(slow.disposition, 'started');
      await mock.waitForSlowRequest(15_000);
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 250));
      await runtime.abort();
      const aborted = (await abortedSettled) as Record<string, unknown>;
      assert.equal(aborted.aborted, true, 'agent_settled did not report the abort');
      const afterAbort = await runtime.state();
      assert.equal(afterAbort.is_streaming, false);
      assert.ok(mock.requests.some((request) => request.aborted), 'mock provider never saw the aborted stream close');

      const historyBefore = (await runtime.entries()).entries;
      await runtime.close();

      // Reopen the same native session ID and read its history.
      const reopened = await open({ nativeSessionId: SESSION_ID });
      assert.equal(
        reopened.stderr().includes('No project session found'),
        false,
        `Pi created a new session on reopen: ${reopened.stderr()}`
      );
      const reopenedState = await reopened.state();
      assert.equal(reopenedState.session_id, SESSION_ID);
      assert.ok(reopenedState.session_file);
      assert.ok(samePath(reopenedState.session_file, sessionFile));
      assert.ok(
        reopenedState.message_count >= historyBefore.filter((entry) => entry.message).length,
        `reopened session lost messages: ${reopenedState.message_count} < ${historyBefore.length}`
      );

      const history = (await reopened.entries()).entries;
      const userTexts = messageEntries(history, 'user').map(entryText);
      for (const marker of ['A4_SETUP', 'A4_FIRST', 'A4_SECOND', 'A4_RUN_BASH', 'A4_SLOW_ABORT']) {
        assert.ok(
          userTexts.some((text) => text.includes(marker)),
          `reopened history is missing user prompt ${marker}: ${JSON.stringify(userTexts)}`
        );
      }
      const assistantTexts = messageEntries(history, 'assistant').map(entryText);
      assert.ok(assistantTexts.some((text) => text.includes('A4 first reply.')));
      assert.ok(assistantTexts.some((text) => text.includes('A4 second reply.')));
      assert.ok(assistantTexts.some((text) => text.includes('A4 bash tool result received.')));
      assert.ok(
        messageEntries(history, 'toolResult').some((entry) => entryText(entry).includes('a4-tool-ok'))
      );

      const onDisk = await readSessionFile(sessionFile);
      assert.equal(onDisk.header.id, SESSION_ID);
      assert.ok(samePath(onDisk.header.cwd, workspace));
      assert.ok(onDisk.entries.length >= 6);

      const agentFiles = await readdir(agentDir);
      assert.ok(agentFiles.includes('models.json'));
      assert.equal(agentFiles.some((name) => name.endsWith('.jsonl')), false);
      const homeFiles = await readdir(homeDir);
      assert.equal(
        homeFiles.includes('.pi'),
        false,
        `Pi fell back to the isolated HOME instead of --agent-dir: ${JSON.stringify(homeFiles)}`
      );
    } finally {
      for (const runtime of runtimes) {
        await runtime.close().catch(() => undefined);
      }
    }
  }
);
