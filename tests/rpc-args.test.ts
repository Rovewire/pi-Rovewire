import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildArgs, PiRpcProcess } from '../src/pi/rpc.js';
import { RpcPiRuntime } from '../src/pi/runtime.js';
import { HostError } from '../src/errors.js';

const ISOLATION_FLAGS = [
  '--no-extensions',
  '--no-mcp',
  '--no-skills',
  '--no-prompt-templates',
  '--no-context-files',
  '--no-themes',
  '--no-approve',
  '--offline',
  '--no-tools'
];

test('spawns Pi with the default isolation and no-tool flags', () => {
  const args = buildArgs({ cli: 'pi', cwd: '/workspace' });
  for (const flag of ISOLATION_FLAGS) assert.ok(args.includes(flag), `missing ${flag}`);
});

test('only widening is opt-in through explicit options', () => {
  const args = buildArgs({
    cli: 'pi',
    cwd: '/workspace',
    isolate: false,
    offline: false,
    tools: ['read', 'bash']
  });
  for (const flag of ISOLATION_FLAGS) assert.equal(args.includes(flag), false, `unexpected ${flag}`);
  assert.ok(args.includes('--tools'));
  assert.equal(args[args.indexOf('--tools') + 1], 'read,bash');
});

test('opening a Pi runtime explains missing CLI paths and startup failures', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pi-rovewire-startup-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const open = (piCli: string) => RpcPiRuntime.open({
    piCli, workspace: root, agentDir: root, sessionDir: root
  });
  const expected = (path: string, reason: RegExp) => (error: unknown) => {
    assert.ok(error instanceof HostError);
    assert.equal(error.code, 'execution_failed');
    assert.ok(error.message.includes(path), error.message);
    assert.match(error.message, reason);
    return true;
  };
  const missingScript = join(root, 'missing.js');
  await assert.rejects(open(missingScript), expected(missingScript, /cannot access Pi CLI.*ENOENT/));
  const missingCommand = join(root, 'missing-pi');
  await assert.rejects(open(missingCommand), expected(missingCommand, /failed to start.*ENOENT/));
  const brokenScript = join(root, 'broken.js');
  await writeFile(brokenScript, 'process.exit(42);');
  await assert.rejects(open(brokenScript), expected(brokenScript, /failed to start.*exit code 42/));
});

test('Pi must echo the command as well as the RPC id and a boolean verdict', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'pi-rovewire-verdict-'));
  const cli = join(cwd, 'fixture.cjs');
  await writeFile(cli, [
    "require('node:readline').createInterface({input: process.stdin}).on('line', line => {",
    "  const {id, type} = JSON.parse(line);",
    "  console.log('null');",
    "  console.log(JSON.stringify({type: 'response', id, command: type === 'compact' ? 'prompt' : type,",
    "    success: type === 'steer' ? 'true' : true, data: {disposition:'queued'}}));",
    "});"
  ].join('\n'));
  const rpc = new PiRpcProcess({ cli, cwd });
  t.after(async () => {
    await rpc.close();
    await rm(cwd, { recursive: true, force: true, maxRetries: 3 });
  });
  await assert.rejects(rpc.compact(), /malformed Pi response/);
  await assert.rejects(rpc.queue('steer', 'next'), /malformed Pi response/);
  assert.deepEqual(await rpc.queue('follow_up', 'next'), { disposition: 'queued' });
});
