import assert from 'node:assert/strict';
import test from 'node:test';
import { buildArgs } from '../src/pi/rpc.js';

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
