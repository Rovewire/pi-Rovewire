import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer, connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PiHostClient } from '../src/client.js';
import { parseServeArgs, startServe, type ServeOptions } from '../src/cli.js';
import { HostError } from '../src/errors.js';
import { createTestEnvironment, detectPiPackageEntry } from './support/fake-runtime.js';

const TOKEN = 'a'.repeat(64);
const pi = await detectPiPackageEntry();
const needsPi = pi.entry ? false : (pi.reason ?? 'missing @earendil-works/pi-coding-agent');

function workspaceJson(workspace: string): string {
  return JSON.stringify([
    {
      id: 'ws-cli',
      title: 'CLI workspace',
      path: workspace,
      read_peers: ['alice'],
      continue_peers: ['alice'],
      create_peers: ['alice']
    }
  ]);
}

function baseArgs(overrides: Record<string, string> = {}): string[] {
  const values: Record<string, string> = {
    '--address': '127.0.0.1:43123',
    '--token-file': 'token.txt',
    '--instance-id': 'gateway-instance-1',
    '--data-dir': '/tmp/pi-data',
    '--agent-dir': '/tmp/pi-agent',
    '--session-dir': '/tmp/pi-sessions',
    '--workspaces-json': workspaceJson('/tmp/pi-workspace'),
    ...overrides
  };
  const argv = ['serve'];
  for (const [flag, value] of Object.entries(values)) argv.push(flag, value);
  return argv;
}

async function temporaryRoot(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'pi-rovewire-cli-'));
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no free port');
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return address.port;
}

async function waitForPort(port: number, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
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
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

test('serve arguments parse the Gateway supervisor contract', () => {
  const parsed = parseServeArgs([
    ...baseArgs(),
    '--pi-cli',
    '/opt/pi/dist/bundle/cli.js',
    '--pi-package',
    '/opt/pi/dist/index.js',
    '--provider',
    'local',
    '--model',
    'model-a',
    '--tools',
    'read,bash',
    '--publish-live-reasoning',
    'true'
  ]);
  assert.deepEqual(parsed.address, { host: '127.0.0.1', port: 43123 });
  assert.equal(parsed.tokenFile, 'token.txt');
  assert.equal(parsed.instanceId, 'gateway-instance-1');
  assert.equal(parsed.dataDir, '/tmp/pi-data');
  assert.equal(parsed.agentDir, '/tmp/pi-agent');
  assert.equal(parsed.sessionDir, '/tmp/pi-sessions');
  assert.equal(parsed.workspaces.length, 1);
  assert.deepEqual(parsed.workspaces[0]?.read_peers, ['alice']);
  assert.deepEqual(parsed.workspaces[0]?.continue_peers, ['alice']);
  assert.deepEqual(parsed.workspaces[0]?.create_peers, ['alice']);
  assert.equal(parsed.piCli, '/opt/pi/dist/bundle/cli.js');
  assert.equal(parsed.piPackage, '/opt/pi/dist/index.js');
  assert.equal(parsed.provider, 'local');
  assert.equal(parsed.model, 'model-a');
  assert.deepEqual(parsed.tools, ['read', 'bash']);
  assert.equal(parsed.publishLiveReasoning, true);
  assert.equal(parsed.address.port, 43123);
});

test('serve arguments accept a bracketed IPv6 loopback address', () => {
  const parsed = parseServeArgs(baseArgs({ '--address': '[::1]:0' }));
  assert.deepEqual(parsed.address, { host: '::1', port: 0 });
});

test('the bin shows help without starting the adapter', () => {
  const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
  for (const args of [['--help'], ['serve', '--help'], ['serve', '-h']]) {
    const result = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Usage:[\s\S]*pi-rovewire serve/);
    assert.match(result.stdout, /--workspaces-json/);
    assert.equal(result.stderr, '');
  }
});

test('the bin reports invalid arguments in one line with a help hint', () => {
  const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
  for (const args of [[], ['serve', '--address'], ['serve', '--unknown\nflag']]) {
    const result = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /^pi-rovewire: [^\r\n]+--help\)\n$/);
  }
});

test('serve argument parsing rejects incomplete or unexpected arguments', () => {
  const invalid = (argv: string[]) => (error: unknown) => {
    assert.ok(error instanceof HostError);
    assert.equal(error.code, 'invalid_request');
    return true;
  };
  assert.throws(() => parseServeArgs([]), invalid([]));
  assert.throws(() => parseServeArgs(['run']), invalid(['run']));
  assert.throws(
    () => parseServeArgs(['serve', '--address', '127.0.0.1:43123']),
    invalid([])
  );
  assert.throws(
    () => parseServeArgs(baseArgs({ '--address': '127.0.0.1' })),
    invalid([])
  );
  assert.throws(
    () => parseServeArgs(baseArgs({ '--workspaces-json': '{not json' })),
    invalid([])
  );
  assert.throws(
    () => parseServeArgs([...baseArgs(), '--secret-key', 'must-not-be-accepted']),
    invalid([])
  );
  assert.throws(
    () => parseServeArgs([...baseArgs(), '--model', '--tools', 'read']),
    invalid([])
  );
  assert.throws(
    () =>
      parseServeArgs(
        baseArgs({
          '--workspaces-json': JSON.stringify([
            {
              id: 'ws',
              title: 'W',
              path: '/tmp/ws',
              read_peers: ['alice'],
              create_peers: []
            }
          ])
        })
      ),
    invalid([])
  );
});

test('a token file must contain exactly 64 hex characters', async (t) => {
  const root = await temporaryRoot();
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  const workspace = join(root, 'workspace');
  const tokenFile = join(root, 'token');
  await Promise.all([
    mkdir(workspace),
    mkdir(join(root, 'state')),
    mkdir(join(root, 'agent')),
    mkdir(join(root, 'sessions')),
    writeFile(tokenFile, 'not-a-token\n')
  ]);
  const options: ServeOptions = {
    address: { host: '127.0.0.1', port: 0 },
    tokenFile,
    instanceId: 'instance-1',
    dataDir: join(root, 'state'),
    agentDir: join(root, 'agent'),
    sessionDir: join(root, 'sessions'),
    workspaces: JSON.parse(workspaceJson(workspace)) as ServeOptions['workspaces'],
    piCli: 'fake-pi'
  };
  await assert.rejects(
    startServe(options),
    (error: unknown) => error instanceof HostError && error.code === 'invalid_request'
  );
});

test('serve starts and stops a loopback listener', async (t) => {
  const root = await temporaryRoot();
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  const workspace = join(root, 'workspace');
  const tokenFile = join(root, 'token');
  await Promise.all([
    mkdir(workspace),
    mkdir(join(root, 'state')),
    mkdir(join(root, 'agent')),
    mkdir(join(root, 'sessions')),
    writeFile(tokenFile, `${TOKEN}\n`)
  ]);
  const running = await startServe({
    address: { host: '127.0.0.1', port: 0 },
    tokenFile,
    instanceId: 'instance-loopback',
    dataDir: join(root, 'state'),
    agentDir: join(root, 'agent'),
    sessionDir: join(root, 'sessions'),
    workspaces: JSON.parse(workspaceJson(workspace)) as ServeOptions['workspaces'],
    piCli: 'fake-pi'
  });
  assert.equal(running.address.host, '127.0.0.1');
  assert.ok(running.address.port > 0);
  await waitForPort(running.address.port);
  await running.close();
  await assert.rejects(
    new Promise<void>((resolve, reject) => {
      const socket = connect({ host: '127.0.0.1', port: running.address.port });
      socket.once('connect', () => {
        socket.destroy();
        resolve();
      });
      socket.once('error', reject);
    })
  );
});

test('serve wires the host and catalog over the loopback socket', { skip: needsPi }, async (t) => {
  const env = await createTestEnvironment();
  const tokenFile = join(env.root, 'token');
  await writeFile(tokenFile, TOKEN);
  const running = await startServe({
    address: { host: '127.0.0.1', port: 0 },
    tokenFile,
    instanceId: 'instance-catalog',
    dataDir: env.stateDir,
    agentDir: env.agentDir,
    sessionDir: env.sessionDir,
    workspaces: JSON.parse(workspaceJson(env.workspace)) as ServeOptions['workspaces'],
    piCli: 'fake-pi',
    ...(pi.entry ? { piPackage: pi.entry } : {})
  });
  t.after(async () => {
    await running.close();
    await rm(env.root, { recursive: true, force: true });
  });
  const client = new PiHostClient({
    port: running.address.port,
    token: TOKEN,
    peer: 'alice'
  });
  const catalog = await client.catalog();
  assert.deepEqual(
    catalog.workspaces.map((workspace) => workspace.workspace_id),
    ['ws-cli']
  );
  assert.equal(catalog.sessions[0]?.native_session_id, env.sessionId);
});

test('the spawned bin serves without writing stdout and stops on SIGTERM', async (t) => {
  const root = await temporaryRoot();
  const workspace = join(root, 'workspace');
  const tokenFile = join(root, 'token');
  await Promise.all([
    mkdir(workspace),
    mkdir(join(root, 'state')),
    mkdir(join(root, 'agent')),
    mkdir(join(root, 'sessions')),
    writeFile(tokenFile, `${TOKEN}\n`)
  ]);
  const port = await freePort();
  const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
  const child = spawn(
    process.execPath,
    [
      cli,
      'serve',
      '--address',
      `127.0.0.1:${port}`,
      '--token-file',
      tokenFile,
      '--instance-id',
      'instance-spawned',
      '--data-dir',
      join(root, 'state'),
      '--agent-dir',
      join(root, 'agent'),
      '--session-dir',
      join(root, 'sessions'),
      '--workspaces-json',
      workspaceJson(workspace),
      '--pi-cli',
      'fake-pi'
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (chunk: Buffer) => {
    stdout += chunk.toString('utf8');
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
  });
  t.after(async () => {
    if (child.exitCode === null) child.kill('SIGKILL');
    await rm(root, { recursive: true, force: true });
  });
  await waitForPort(port);
  assert.equal(stdout, '', `CLI wrote to stdout: ${stdout}`);
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve) => child.once('exit', (code, signal) => resolve({ code, signal }))
  );
  child.kill('SIGTERM');
  const result = await Promise.race([
    exited,
    new Promise<null>((resolve) => setTimeout(() => resolve(null), 10_000))
  ]);
  assert.ok(result, `CLI did not exit after SIGTERM; stderr: ${stderr}`);
  assert.equal(stdout, '', `CLI wrote to stdout during shutdown: ${stdout}`);
  if (process.platform !== 'win32') {
    assert.equal(result.code, 0, `CLI exited with ${result.code}; stderr: ${stderr}`);
  }
});
