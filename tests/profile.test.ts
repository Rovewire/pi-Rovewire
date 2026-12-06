import assert from 'node:assert/strict';
import test from 'node:test';
import { HostError, type HostErrorCode } from '../src/errors.js';
import { validateProfile } from '../src/profile.js';
import type { ThinkingLevel } from '../src/types.js';

const SCHEMA = 'rovewire.agent-profile.v1';
const WORKSPACE = 'workspace-alpha';
const THINKING_LEVELS: ThinkingLevel[] = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max'
];

function baseProfile(fields: Record<string, unknown> = {}): Record<string, unknown> {
  return { schema: SCHEMA, workspace_id: WORKSPACE, ...fields };
}

function expectHostError(
  action: () => unknown,
  code: HostErrorCode,
  message: RegExp
): void {
  try {
    action();
  } catch (error) {
    assert.ok(error instanceof HostError, 'expected a HostError');
    assert.equal(error.code, code);
    assert.match(error.message, message);
    return;
  }
  assert.fail(`expected HostError ${code}`);
}

test('accepts a minimal profile and fingerprints the canonical effective profile', () => {
  const first = validateProfile(baseProfile(), WORKSPACE);
  assert.deepEqual(first.profile, { schema: SCHEMA, workspace_id: WORKSPACE });
  assert.match(first.digest, /^[a-f0-9]{64}$/);

  const reordered = validateProfile(
    {
      thinking: 'high',
      tools: ['bash', 'read', 'bash'],
      model: { id: 'model-1', provider: 'provider-1' },
      workspace_id: WORKSPACE,
      schema: SCHEMA
    },
    WORKSPACE
  );
  const canonical = validateProfile(
    {
      schema: SCHEMA,
      workspace_id: WORKSPACE,
      model: { provider: 'provider-1', id: 'model-1' },
      thinking: 'high',
      tools: ['bash', 'read']
    },
    WORKSPACE
  );

  assert.deepEqual(reordered.profile.tools, ['bash', 'read']);
  assert.equal(reordered.digest, canonical.digest);
});

test('rejects unknown profile fields', () => {
  expectHostError(
    () => validateProfile(baseProfile({ future_required: true }), WORKSPACE),
    'invalid_profile',
    /unknown required profile field: future_required/
  );
});

test('rejects a profile whose workspace does not match the target', () => {
  expectHostError(
    () => validateProfile(baseProfile({ workspace_id: 'workspace-beta' }), WORKSPACE),
    'invalid_profile',
    /workspace does not match/
  );
});

test('accepts every supported thinking level and rejects unknown values', () => {
  for (const level of THINKING_LEVELS) {
    const { profile } = validateProfile(baseProfile({ thinking: level }), WORKSPACE);
    assert.equal(profile.thinking, level);
  }

  expectHostError(
    () => validateProfile(baseProfile({ thinking: 'extreme' }), WORKSPACE),
    'invalid_profile',
    /unknown thinking level/
  );
  expectHostError(
    () => validateProfile(baseProfile({ thinking: 5 }), WORKSPACE),
    'invalid_profile',
    /unknown thinking level/
  );
});

test('rejects MCP capabilities and MCP tool names', () => {
  expectHostError(
    () => validateProfile(baseProfile({ mcp: 'enabled' }), WORKSPACE),
    'unsupported_capability',
    /MCP is unsupported/
  );
  expectHostError(
    () => validateProfile(baseProfile({ tools: ['bash', 'mcp__server__tool'] }), WORKSPACE),
    'unsupported_capability',
    /MCP tools are not enabled/
  );

  const disabled = validateProfile(baseProfile({ mcp: 'disabled' }), WORKSPACE);
  assert.equal(disabled.profile.mcp, 'disabled');
});

test('rejects tool patterns that would widen the allowlist', () => {
  for (const tools of [['*'], ['bash*'], ['+bash'], ['-read'], ['bash,read'], []]) {
    expectHostError(
      () => validateProfile(baseProfile({ tools }), WORKSPACE),
      tools.length === 0 ? 'invalid_profile' : 'unsupported_capability',
      /explicit names|must not be empty/
    );
  }
});

test('rejects interactive approval policies', () => {
  expectHostError(
    () => validateProfile(baseProfile({ approval_policy: 'always' }), WORKSPACE),
    'unsupported_capability',
    /only never is allowed/
  );

  const never = validateProfile(baseProfile({ approval_policy: 'never' }), WORKSPACE);
  assert.equal(never.profile.approval_policy, 'never');
});

test('rejects token streaming profiles', () => {
  expectHostError(
    () => validateProfile(baseProfile({ streaming: 'deltas' }), WORKSPACE),
    'unsupported_capability',
    /durable token streaming is not supported/
  );

  const finalOnly = validateProfile(baseProfile({ streaming: 'final_only' }), WORKSPACE);
  assert.equal(finalOnly.profile.streaming, 'final_only');
});

test('rejects extensions unless the caller explicitly allows them', () => {
  expectHostError(
    () => validateProfile(baseProfile({ extensions: { plugin: 'enabled' } }), WORKSPACE),
    'unsupported_capability',
    /profile extensions are unsupported/
  );

  const allowed = validateProfile(
    baseProfile({ extensions: { plugin: 'enabled' } }),
    WORKSPACE,
    { allowExtensions: true }
  );
  assert.deepEqual(allowed.profile.extensions, { plugin: 'enabled' });

  expectHostError(
    () =>
      validateProfile(
        baseProfile({ extensions: ['not', 'an', 'object'] }),
        WORKSPACE,
        { allowExtensions: true }
      ),
    'invalid_profile',
    /extensions must be an object/
  );
});
