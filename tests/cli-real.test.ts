import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, connect } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { PiHostClient } from '../src/client.js';
import { RpcPiRuntime } from '../src/pi/runtime.js';
import { detectPiPackageEntry } from './support/fake-runtime.js';

const REAL_ENV = 'PI_ROVEWIRE_REAL';
const SESSION_ID = 'dsh2pi-cli-real';
const MODEL_ID = 'dsh2pi-cli-model';
const PROVIDER_ID = 'dsh2piclimock';
const HISTORY_MARKER = 'DSH2PI_CLI_HISTORY_MARKER_91c4';
const FIRST_MARKER = 'DSH2PI_CLI_FIRST_MESSAGE';
const TOOL_MARKER = 'DSH2PI_CLI_TOOL_MESSAGE';
const TOKEN = 'c'.repeat(64);

interface MockModule {
  startMockOpenAI(options?: { model?: string }): Promise<{
    baseUrl: string;
    requests: Array<{ toolResult: boolean; aborted: boolean; body: unknown }>;
    readonly requestCount: number;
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

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no free port');
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return address.port;
}

async function waitForPort(port: number, child: ChildProcess, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`CLI exited early with ${child.exitCode}`);
    const connected = await new Promise<boolean>((resolve) => {
      const socket = connect({ host: '127.0.0.1', port });
      socket.once('connect', () => {
        socket.destroy();
        resolve(true);
      });
      socket.once('error', () => resolve(false));
    });
    if (connected) return;
    if (Date.now() > deadline) throw new Error(`CLI did not listen on port ${port}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

test(
  'real CLI serve: discover, open, submit, tool detail, stop',
  {
    skip: process.env[REAL_ENV] === '1' ? false : `set ${REAL_ENV}=1`,
    timeout: 240_000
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

    const mock = await (await loadMockModule()).startMockOpenAI({ model: MODEL_ID });
    const root = await mkdtemp(join(tmpdir(), 'rovewire-cli-real-'));
    const agentDir = join(root, 'agent');
    const sessionDir = join(root, 'sessions');
    const workspace = join(root, 'workspace');
    const stateDir = join(root, 'state');
    const homeDir = join(root, 'home');
    await Promise.all([
      mkdir(agentDir),
      mkdir(sessionDir),
      mkdir(workspace),
      mkdir(stateDir),
      mkdir(homeDir)
    ]);
    let child: ChildProcess | undefined;
    let client: PiHostClient | undefined;
    t.after(async () => {
      if (child && child.exitCode === null) child.kill('SIGKILL');
      await mock.close();
      // Windows can retain the subprocess working directory briefly after exit.
      await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    });

    await writeFile(
      join(agentDir, 'models.json'),
      JSON.stringify({
        providers: {
          [PROVIDER_ID]: {
            baseUrl: mock.baseUrl,
            api: 'openai-completions',
            apiKey: 'dsh2pi-cli-key',
            models: [
              {
                id: MODEL_ID,
                name: 'DSH2PI CLI Mock',
                reasoning: false,
                input: ['text'],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 128000,
                maxTokens: 4096
              }
            ]
          }
        }
      })
    );

    const isolatedEnv: Record<string, string> = {
      PI_CODING_AGENT_DIR: agentDir,
      PI_CODING_AGENT_SESSION_DIR: sessionDir,
      HOME: homeDir,
      USERPROFILE: homeDir,
      XDG_CONFIG_HOME: join(homeDir, '.config'),
      XDG_DATA_HOME: join(homeDir, '.local', 'share'),
      XDG_STATE_HOME: join(homeDir, '.local', 'state'),
      XDG_CACHE_HOME: join(homeDir, '.cache')
    };

    // Pre-create a native session with a unique history marker through real Pi.
    const creator = await RpcPiRuntime.open({
      piCli,
      workspace,
      agentDir,
      sessionDir,
      nativeSessionId: SESSION_ID,
      provider: PROVIDER_ID,
      model: MODEL_ID,
      tools: ['bash'],
      env: isolatedEnv
    });
    const settled = creator.waitForSettled(60_000);
    const accepted = await creator.prompt(`${HISTORY_MARKER} answer the pre-existing CLI question`);
    assert.equal(accepted.disposition, 'started');
    await settled;
    const sessionFile = (await creator.state()).session_file;
    assert.ok(sessionFile);
    await creator.close();

    const tokenFile = join(root, 'token');
    await writeFile(tokenFile, TOKEN);
    const port = await freePort();
    const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
    const workspaces = JSON.stringify([
      {
        id: 'ws-cli-real',
        title: 'CLI real workspace',
        path: workspace,
        read_peers: ['desktop'],
        continue_peers: ['desktop'],
        create_peers: ['desktop']
      }
    ]);
    child = spawn(
      process.execPath,
      [
        cli,
        'serve',
        '--address',
        `127.0.0.1:${port}`,
        '--token-file',
        tokenFile,
        '--instance-id',
        'cli-real-instance',
        '--data-dir',
        stateDir,
        '--agent-dir',
        agentDir,
        '--session-dir',
        sessionDir,
        '--workspaces-json',
        workspaces,
        '--pi-cli',
        piCli,
        '--pi-package',
        piPackage,
        '--provider',
        PROVIDER_ID,
        '--model',
        MODEL_ID,
        '--tools',
        'bash'
      ],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, ...isolatedEnv }
      }
    );
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    await waitForPort(port, child);
    assert.equal(stdout, '', `CLI wrote to stdout: ${stdout}`);

    client = new PiHostClient({ port, token: TOKEN, peer: 'desktop', timeoutMs: 120_000 });
    const catalog = await client.catalog();
    const listed = catalog.sessions.find((session) => session.native_session_id === SESSION_ID);
    assert.ok(listed, `catalog did not list ${SESSION_ID}: ${JSON.stringify(catalog.sessions)}`);
    const opened = await client.open({
      op: 'open',
      workspace_id: 'ws-cli-real',
      native_session_id: SESSION_ID,
      mode: 'continue'
    });
    const imported = await client.read(opened.binding_id, 0, 128);
    assert.equal(
      imported.events.some(
        (event) => event.event.type === 'user_input' && event.event.text.includes(HISTORY_MARKER)
      ),
      true
    );

    const first = await client.submit({
      op: 'submit',
      session_id: opened.binding_id,
      request_id: 'cli-real-first',
      prompt: `${FIRST_MARKER} answer the CLI first prompt`
    });
    assert.equal(first.outcome, 'completed');
    const tool = await client.submit({
      op: 'submit',
      session_id: opened.binding_id,
      request_id: 'cli-real-tool',
      prompt: `${TOOL_MARKER} A4_RUN_BASH run the safe bash echo`
    });
    assert.equal(tool.outcome, 'completed');
    const toolEvent = tool.events.find((event) => event.event.type === 'tool_call');
    assert.ok(toolEvent);
    if (!toolEvent || toolEvent.event.type !== 'tool_call') throw new Error('missing tool event');
    const detail = await client.detail(toolEvent.event.detail_ref as string);
    assert.equal(
      createHash('sha256').update(detail.content).digest('hex'),
      (toolEvent.event.detail_ref as string).slice('sha256/'.length)
    );
    assert.match(detail.content, /a4-tool-ok/);

    assert.equal(stdout, '', `CLI wrote to stdout during requests: ${stdout}`);
    const exited = new Promise<{ code: number | null }>((resolve) => {
      child?.once('exit', (code) => resolve({ code }));
    });
    child.kill('SIGTERM');
    const result = await Promise.race([
      exited,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 15_000))
    ]);
    assert.ok(result, `CLI did not exit after SIGTERM; stderr: ${stderr}`);
    assert.equal(stdout, '', `CLI wrote to stdout during shutdown: ${stdout}`);
    if (process.platform !== 'win32') {
      assert.equal(result.code, 0, `CLI exited with ${result.code}; stderr: ${stderr}`);
    }
    child = undefined;
  }
);