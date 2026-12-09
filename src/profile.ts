import { canonicalJson, sha256Hex } from './canonical.js';
import { HostError } from './errors.js';
import type { PiAgentProfile, ThinkingLevel } from './types.js';

const THINKING: ReadonlySet<string> = new Set([
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max'
]);

const TOP_LEVEL = new Set([
  'schema',
  'workspace_id',
  'model',
  'thinking',
  'tools',
  'mcp',
  'approval_policy',
  'streaming',
  'extensions'
]);

export interface ProfileValidation {
  profile: PiAgentProfile;
  digest: string;
}

export function validateProfile(
  input: unknown,
  workspaceId: string,
  options: { allowExtensions?: boolean } = {}
): ProfileValidation {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new HostError('invalid_profile', 'profile must be an object');
  }
  const record = input as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!TOP_LEVEL.has(key)) {
      throw new HostError('invalid_profile', `unknown required profile field: ${key}`);
    }
  }
  if (record.schema !== 'rovewire.agent-profile.v1') {
    throw new HostError('invalid_profile', 'profile schema must be rovewire.agent-profile.v1');
  }
  if (record.workspace_id !== workspaceId) {
    throw new HostError('invalid_profile', 'profile workspace does not match the target workspace');
  }

  const profile: PiAgentProfile = {
    schema: 'rovewire.agent-profile.v1',
    workspace_id: workspaceId
  };

  if (record.model !== undefined) {
    if (!record.model || typeof record.model !== 'object' || Array.isArray(record.model)) {
      throw new HostError('invalid_profile', 'model must be an object');
    }
    const model = record.model as Record<string, unknown>;
    if (typeof model.provider !== 'string' || typeof model.id !== 'string') {
      throw new HostError('invalid_profile', 'model.provider and model.id are required');
    }
    profile.model = { provider: model.provider, id: model.id };
  }

  if (record.thinking !== undefined) {
    if (typeof record.thinking !== 'string' || !THINKING.has(record.thinking)) {
      throw new HostError('invalid_profile', 'unknown thinking level');
    }
    profile.thinking = record.thinking as ThinkingLevel;
  }

  if (record.tools !== undefined) {
    if (!Array.isArray(record.tools) || record.tools.some((tool) => typeof tool !== 'string')) {
      throw new HostError('invalid_profile', 'tools must be a list of names');
    }
    const tools = [...new Set(record.tools as string[])];
    if (tools.length === 0) {
      throw new HostError('invalid_profile', 'tools must not be empty');
    }
    if (tools.some((tool) => tool.length === 0 || /[\s,*+!-]/.test(tool))) {
      throw new HostError(
        'unsupported_capability',
        'tools must be explicit names; patterns and wildcards are not allowed'
      );
    }
    if (tools.some((tool) => tool.startsWith('mcp__'))) {
      throw new HostError('unsupported_capability', 'MCP tools are not enabled by this profile');
    }
    profile.tools = tools;
  }

  if (record.mcp !== undefined) {
    if (record.mcp !== 'disabled') {
      throw new HostError('unsupported_capability', 'MCP is unsupported in the first Pi profile');
    }
    profile.mcp = 'disabled';
  }

  if (record.approval_policy !== undefined) {
    if (record.approval_policy !== 'never') {
      throw new HostError('unsupported_capability', 'Pi has no per-turn approval gate; only never is allowed');
    }
    profile.approval_policy = 'never';
  }

  if (record.streaming !== undefined) {
    if (record.streaming !== 'final_only') {
      throw new HostError('unsupported_capability', 'durable token streaming is not supported');
    }
    profile.streaming = 'final_only';
  }

  if (record.extensions !== undefined) {
    if (!options.allowExtensions) {
      throw new HostError('unsupported_capability', 'profile extensions are unsupported for Pi v1');
    }
    if (!record.extensions || typeof record.extensions !== 'object' || Array.isArray(record.extensions)) {
      throw new HostError('invalid_profile', 'extensions must be an object');
    }
    profile.extensions = record.extensions as Record<string, unknown>;
  }

  return { profile, digest: sha256Hex(canonicalJson(profile)) };
}
