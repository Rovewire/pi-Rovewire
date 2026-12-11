#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isSafeId } from './canonical.js';
import { HostError } from './errors.js';
import { PiHostService, type PiHostConfig, type WorkspaceConfig } from './host.js';
import { resolvePiPackageEntry } from './pi/discovery.js';
import { LocalHostServer } from './server.js';
import type { AdapterStatus } from './protocol.js';

export interface ServeAddress {
  host: string;
  port: number;
}

export interface ServeOptions {
  address: ServeAddress;
  tokenFile: string;
  instanceId: string;
  dataDir: string;
  agentDir: string;
  sessionDir: string;
  workspaces: WorkspaceConfig[];
  piCli?: string;
  piPackage?: string;
  provider?: string;
  model?: string;
  tools?: string[];
  extensionPaths?: string[];
}

export interface RunningServe {
  host: PiHostService;
  server: LocalHostServer;
  address: ServeAddress;
  /** Read-only link/runtime diagnostics; also available over the `status` op. */
  status(): AdapterStatus;
  close(): Promise<void>;
}

const VALUE_FLAGS = new Set([
  '--address',
  '--token-file',
  '--instance-id',
  '--data-dir',
  '--agent-dir',
  '--session-dir',
  '--workspaces-json',
  '--pi-cli',
  '--pi-package',
  '--provider',
  '--model',
  '--tools',
  '--extensions-json'
]);

const USAGE = `Usage:
  pi-rovewire --help
  pi-rovewire serve [options]
  pi-rovewire serve --help

Start a local Pi host adapter for the Rovewire Gateway.

Required serve options:
  --address <host:port>       Loopback listener, e.g. 127.0.0.1:43123 or [::1]:43123
  --token-file <path>         File containing a 64-character hex token
  --instance-id <id>          Adapter instance ID
  --data-dir <path>           Adapter state directory
  --agent-dir <path>          Pi agent directory
  --session-dir <path>        Pi session directory
  --workspaces-json <json>    Array of workspaces with id, title, path, and
                             read_peers, continue_peers, create_peers grants
                             (each grant is an array of peer labels or "*")

Optional serve options:
  --pi-cli <path>             Explicit Pi CLI entry point
  --pi-package <path>         Pi package entry point used for discovery
  --provider <name>           Pi model provider
  --model <id>                Pi model ID
  --tools <names>             Comma-separated Pi tools to enable
  --extensions-json <json>   Array of absolute paths to operator-approved Pi extensions
  -h, --help                 Show this help
`;

export function parseAddress(value: string): ServeAddress {
  let host: string;
  let portText: string;
  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    if (end < 0 || value[end + 1] !== ':') {
      throw new HostError('invalid_request', '--address must be [host]:port');
    }
    host = value.slice(1, end);
    portText = value.slice(end + 2);
  } else {
    const split = value.lastIndexOf(':');
    if (split <= 0) throw new HostError('invalid_request', '--address must be host:port');
    host = value.slice(0, split);
    portText = value.slice(split + 1);
  }
  if (!host) throw new HostError('invalid_request', '--address host is empty');
  if (!/^\d+$/.test(portText)) {
    throw new HostError('invalid_request', '--address port must be an integer');
  }
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new HostError('invalid_request', '--address port is out of range');
  }
  return { host, port };
}

export function parseWorkspacesJson(value: string): WorkspaceConfig[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new HostError('invalid_request', '--workspaces-json is not valid JSON');
  }
  if (!Array.isArray(parsed)) {
    throw new HostError('invalid_request', '--workspaces-json must be a JSON array');
  }
  return parsed.map((item, index) => {
    if (!item || typeof item !== 'object') {
      throw new HostError('invalid_request', `workspace ${index} must be an object`);
    }
    const value = item as Record<string, unknown>;
    const stringField = (field: string): string => {
      if (typeof value[field] !== 'string' || !value[field]) {
        throw new HostError('invalid_request', `workspace ${index} ${field} must be a non-empty string`);
      }
      return value[field] as string;
    };
    const peersField = (field: string): string[] | '*' => {
      const peers = value[field];
      if (peers === '*') return '*';
      if (
        Array.isArray(peers) &&
        peers.every((peer) => typeof peer === 'string' && peer.length > 0)
      ) {
        return [...peers];
      }
      throw new HostError(
        'invalid_request',
        `workspace ${index} ${field} must be "*" or an array of peer labels`
      );
    };
    return {
      id: stringField('id'),
      title: stringField('title'),
      path: stringField('path'),
      read_peers: peersField('read_peers'),
      continue_peers: peersField('continue_peers'),
      create_peers: peersField('create_peers')
    };
  });
}

function parseExtensionPaths(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  try {
    const paths: unknown = JSON.parse(value);
    if (Array.isArray(paths) && paths.length <= 32 &&
        paths.every((path: unknown) => typeof path === 'string' && isAbsolute(path) && !path.includes('\0'))) {
      return paths;
    }
  } catch {
    // Report the argument error consistently for malformed JSON and paths.
  }
  throw new HostError('invalid_request', '--extensions-json must list up to 32 absolute paths');
}

export function parseServeArgs(argv: readonly string[]): ServeOptions {
  if (argv[0] !== 'serve') {
    throw new HostError('invalid_request', 'expected the "serve" command');
  }
  const values = new Map<string, string>();
  for (let index = 1; index < argv.length; index += 1) {
    const flag = argv[index];
    if (!flag || !VALUE_FLAGS.has(flag)) {
      throw new HostError('invalid_request', `unknown serve argument: ${flag ?? ''}`);
    }
    if (values.has(flag)) {
      throw new HostError('invalid_request', `duplicate serve argument: ${flag}`);
    }
    const next = argv[index + 1];
    if (next === undefined || next.startsWith('--')) {
      throw new HostError('invalid_request', `missing value for ${flag}`);
    }
    values.set(flag, next);
    index += 1;
  }
  const required = (flag: string): string => {
    const value = values.get(flag);
    if (value === undefined || value === '') {
      throw new HostError('invalid_request', `missing required ${flag}`);
    }
    return value;
  };
  const instanceId = required('--instance-id');
  if (!isSafeId(instanceId)) {
    throw new HostError('invalid_request', '--instance-id contains unsupported characters');
  }
  const toolsValue = values.get('--tools');
  const tools = toolsValue
    ?.split(',')
    .map((tool) => tool.trim())
    .filter((tool) => tool.length > 0);
  const piCli = values.get('--pi-cli');
  const piPackage = values.get('--pi-package');
  const extensionPaths = parseExtensionPaths(values.get('--extensions-json'));
  const provider = values.get('--provider');
  const model = values.get('--model');
  return {
    address: parseAddress(required('--address')),
    tokenFile: required('--token-file'),
    instanceId,
    dataDir: required('--data-dir'),
    agentDir: required('--agent-dir'),
    sessionDir: required('--session-dir'),
    workspaces: parseWorkspacesJson(required('--workspaces-json')),
    ...(piCli ? { piCli } : {}),
    ...(piPackage ? { piPackage } : {}),
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(tools ? { tools } : {}),
    ...(extensionPaths ? { extensionPaths } : {})
  };
}

async function readToken(path: string): Promise<string> {
  const token = (await readFile(path, 'utf8')).trim();
  if (!/^[a-fA-F0-9]{64}$/.test(token)) {
    throw new HostError('invalid_request', 'token file must contain exactly 64 hex characters');
  }
  return token;
}

function defaultPiCli(options: ServeOptions): string {
  if (options.piCli) return options.piCli;
  const entry = options.piPackage ?? resolvePiPackageEntry();
  return join(dirname(entry), 'bundle', extname(entry) === '.ts' ? 'cli.ts' : 'cli.js');
}

export async function startServe(options: ServeOptions): Promise<RunningServe> {
  const token = await readToken(options.tokenFile);
  const config: PiHostConfig = {
    workspaces: options.workspaces.map((workspace) => ({
      ...workspace,
      read_peers: Array.isArray(workspace.read_peers) ? [...workspace.read_peers] : workspace.read_peers,
      continue_peers: Array.isArray(workspace.continue_peers)
        ? [...workspace.continue_peers]
        : workspace.continue_peers,
      create_peers: Array.isArray(workspace.create_peers) ? [...workspace.create_peers] : workspace.create_peers
    })),
    sessionDir: options.sessionDir,
    agentDir: options.agentDir,
    stateDir: options.dataDir,
    piCli: defaultPiCli(options),
    instanceId: options.instanceId,
    ...(options.piPackage ? { piPackageEntry: options.piPackage } : {}),
    ...(options.provider ? { provider: options.provider } : {}),
    ...(options.model ? { model: options.model } : {}),
    ...(options.tools ? { tools: options.tools } : {}),
    ...(options.extensionPaths ? { extensionPaths: options.extensionPaths } : {})
  };
  const host = new PiHostService(config);
  const server = new LocalHostServer({
    host,
    token,
    address: options.address.host,
    port: options.address.port
  });
  let bound: { address: string; port: number };
  try {
    bound = await server.listen();
  } catch (error) {
    await host.close().catch(() => undefined);
    throw error;
  }
  let closed = false;
  return {
    host,
    server,
    address: { host: bound.address, port: bound.port },
    status(): AdapterStatus {
      return server.adapterStatus();
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      let failure: unknown;
      try {
        await server.close();
      } catch (error) {
        failure = error;
      }
      try {
        await host.close();
      } catch (error) {
        failure ??= error;
      }
      if (failure) throw failure;
    }
  };
}

export async function runServe(options: ServeOptions): Promise<void> {
  let running: RunningServe | undefined;
  let requested = false;
  let resolveSignal!: () => void;
  let rejectSignal!: (error: unknown) => void;
  const signalDone = new Promise<void>((resolveSignalValue, rejectSignalValue) => {
    resolveSignal = resolveSignalValue;
    rejectSignal = rejectSignalValue;
  });
  const stop = () => {
    if (requested) return;
    requested = true;
    if (!running) {
      // Startup is still in flight; close it after startServe resolves.
      resolveSignal();
      return;
    }
    void running.close().then(resolveSignal, rejectSignal);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    running = await startServe(options);
    if (requested) {
      await running.close();
      return;
    }
    await signalDone;
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}

/**
 * Compare two files by their real path so an npm-installed bin symlink
 * (`node_modules/.bin/pi-rovewire -> ../@rovewire-labs/pi-rovewire/dist/cli.js`)
 * still counts as the entry module. A lexical `resolve()` keeps the symlink
 * path and wrongly reports the CLI as not-main, which silently no-ops on
 * Linux/macOS where npm links the bin.
 */
export function sameResolvedFile(entry: string, moduleFile: string): boolean {
  if (!entry) return false;
  try {
    const normalize = (value: string): string =>
      process.platform === 'win32' ? value.toLowerCase() : value;
    return normalize(realpathSync(resolve(entry))) === normalize(realpathSync(resolve(moduleFile)));
  } catch {
    return false;
  }
}

function isMainModule(): boolean {
  return sameResolvedFile(process.argv[1] ?? '', fileURLToPath(import.meta.url));
}

async function main(argv: readonly string[]): Promise<void> {
  const helpArgs = argv[0] === 'serve' ? argv.slice(1) : argv;
  if (helpArgs.length === 1 && (helpArgs[0] === '--help' || helpArgs[0] === '-h')) {
    process.stdout.write(USAGE);
    return;
  }
  try {
    await runServe(parseServeArgs(argv));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const hint = argv[0] === 'serve' ? 'serve --help' : '--help';
    const usage = error instanceof HostError && error.code === 'invalid_request'
      ? ` (see pi-rovewire ${hint})`
      : '';
    process.stderr.write(`pi-rovewire: ${message.replace(/[\r\n\u2028\u2029]+/g, ' ')}${usage}\n`);
    process.exitCode = 1;
  }
}

if (isMainModule()) {
  void main(process.argv.slice(2));
}
