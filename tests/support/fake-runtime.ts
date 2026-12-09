import { createRequire } from 'node:module';
import { mkdir, mkdtemp, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { OpenRuntimeOptions, PiRuntime, RuntimeFactory } from '../../src/pi/runtime.js';
import type { PiRpcRecord, PiSessionEntry, PiSessionState } from '../../src/types.js';

export const PRIVATE_MARKER = 'ROVEWIRE_PRIVATE_SYNTHETIC_MARKER';
export const SYNTHETIC_SESSION_ID = 'sess-rovewire-synthetic';

export type AbortBehavior = 'abort_evidence' | 'settled_without_abort' | 'throw';

export interface FakeRuntimeOptions {
  sessionId: string;
  sessionFile: string;
  workspace?: string;
  entries?: PiSessionEntry[];
  state?: Partial<PiSessionState>;
  promptDisposition?: string;
  abortBehavior?: AbortBehavior;
  settleOnPrompt?: PiRpcRecord;
  onPrompt?: (message: string, runtime: FakeRuntime) => void | Promise<void>;
  entriesThrowsAfter?: number;
}

export class FakeRuntime implements PiRuntime {
  readonly promptCalls: string[] = [];
  readonly entryList: PiSessionEntry[];
  readonly listeners = new Set<(record: PiRpcRecord) => void>();
  readonly exitListeners = new Set<() => void>();
  readonly sessionId: string;
  readonly sessionFile: string;
  readonly workspace: string | undefined;
  readonly promptDisposition: string;
  readonly entriesThrowsAfter: number | undefined;
  readonly abortBehavior: AbortBehavior;
  readonly settleOnPrompt: PiRpcRecord | undefined;
  readonly onPrompt: FakeRuntimeOptions['onPrompt'];
  private entriesCalls = 0;
  abortCalls = 0;
  closeCalls = 0;
  private exited = false;
  private settledCount = 0;
  lastSettledRecord: PiRpcRecord | undefined;

  private readonly stateValue: PiSessionState;
  private readonly waiters: Array<(record: PiRpcRecord) => void> = [];

  constructor(options: FakeRuntimeOptions) {
    this.sessionId = options.sessionId;
    this.sessionFile = options.sessionFile;
    this.workspace = options.workspace;
    this.entryList = [...(options.entries ?? [])];
    this.promptDisposition = options.promptDisposition ?? 'queued';
    this.abortBehavior = options.abortBehavior ?? 'abort_evidence';
    this.settleOnPrompt = options.settleOnPrompt;
    this.onPrompt = options.onPrompt;
    this.entriesThrowsAfter = options.entriesThrowsAfter;
    this.stateValue = {
      session_id: options.sessionId,
      session_file: options.sessionFile,
      is_streaming: false,
      is_compacting: false,
      message_count: this.entryList.filter((entry) => entry.type === 'message').length,
      pending_message_count: 0
    };
    if (options.state) Object.assign(this.stateValue, options.state);
    this.stateValue.session_id = options.sessionId;
    this.stateValue.session_file = this.stateValue.session_file ?? options.sessionFile;
  }

  async state(): Promise<PiSessionState> {
    return { ...this.stateValue };
  }

  async entries(_since?: string): Promise<{ entries: PiSessionEntry[]; leafId: string | null }> {
    this.entriesCalls += 1;
    if (this.entriesThrowsAfter !== undefined && this.entriesCalls > this.entriesThrowsAfter) {
      throw new Error('Pi entries are unavailable');
    }
    return {
      entries: [...this.entryList],
      leafId: this.entryList.at(-1)?.id ?? null
    };
  }

  async prompt(message: string): Promise<{ disposition: string }> {
    this.promptCalls.push(message);
    this.stateValue.is_streaming = true;
    this.stateValue.pending_message_count = 1;
    if (this.onPrompt) await this.onPrompt(message, this);
    if (this.settleOnPrompt) this.settle(this.settleOnPrompt);
    return { disposition: this.promptDisposition };
  }

  async abort(): Promise<void> {
    this.abortCalls += 1;
    if (this.abortBehavior === 'throw') throw new Error('fake abort is unavailable');
    this.settle({
      type: 'agent_settled',
      aborted: this.abortBehavior === 'abort_evidence'
    });
  }

  waitForSettled(timeoutMs = 30_000, afterCount?: number): Promise<PiRpcRecord> {
    if (afterCount !== undefined && this.settledCount > afterCount && this.lastSettledRecord) {
      return Promise.resolve(this.lastSettledRecord);
    }
    return new Promise((resolve, reject) => {
      const waiter = (record: PiRpcRecord) => {
        clearTimeout(timer);
        resolve(record);
      };
      const timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new Error('timed out waiting for agent_settled'));
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }

  settlementCount(): number {
    return this.settledCount;
  }

  onEvent(listener: (record: PiRpcRecord) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  onExit(listener: () => void): () => void {
    if (this.exited) {
      queueMicrotask(listener);
      return () => undefined;
    }
    this.exitListeners.add(listener);
    return () => {
      this.exitListeners.delete(listener);
    };
  }

  lastSettled(): PiRpcRecord | undefined {
    return this.lastSettledRecord;
  }

  exit(): void {
    this.exited = true;
    for (const listener of [...this.exitListeners]) listener();
  }

  async close(): Promise<void> {
    this.closeCalls += 1;
    this.exited = true;
    this.listeners.clear();
    this.exitListeners.clear();
  }

  async nativeSessionId(): Promise<string> {
    return this.sessionId;
  }

  append(...entries: PiSessionEntry[]): void {
    for (const entry of entries) {
      const parent = this.entryList.at(-1);
      const linked = entry.parentId || !parent ? entry : { ...entry, parentId: parent.id };
      this.entryList.push(linked);
    }
    this.stateValue.message_count = this.entryList.filter((entry) => entry.type === 'message').length;
  }

  settle(record: PiRpcRecord): void {
    this.lastSettledRecord = record;
    this.settledCount += 1;
    this.stateValue.is_streaming = false;
    this.stateValue.pending_message_count = 0;
    const pending = this.waiters.splice(0);
    for (const resolve of pending) resolve(record);
  }

  emit(record: PiRpcRecord): void {
    for (const listener of this.listeners) listener(record);
  }
}

export interface FakeRuntimeFactoryOptions {
  sessionId?: string;
  entries?: PiSessionEntry[];
  state?: Partial<PiSessionState>;
  promptDisposition?: string;
  abortBehavior?: AbortBehavior;
  settleOnPrompt?: PiRpcRecord;
  onPrompt?: (message: string, runtime: FakeRuntime) => void | Promise<void>;
  entriesThrowsAfter?: number;
}

export class FakeRuntimeFactory {
  readonly calls: OpenRuntimeOptions[] = [];
  readonly runtimes: FakeRuntime[] = [];
  readonly factory: RuntimeFactory;

  constructor(private readonly options: FakeRuntimeFactoryOptions = {}) {
    this.factory = async (options) => this.create(options);
  }

  get promptCount(): number {
    return this.runtimes.reduce((sum, runtime) => sum + runtime.promptCalls.length, 0);
  }

  get abortCount(): number {
    return this.runtimes.reduce((sum, runtime) => sum + runtime.abortCalls, 0);
  }

  get lastRuntime(): FakeRuntime | undefined {
    return this.runtimes.at(-1);
  }

  private async create(options: OpenRuntimeOptions): Promise<FakeRuntime> {
    this.calls.push(options);
    const sessionId = options.nativeSessionId ?? this.options.sessionId;
    if (!sessionId) throw new Error('fake runtime factory requires a native session id');
    const sessionFile = options.sessionFile ?? join(options.sessionDir, `${sessionId}.jsonl`);
    const runtime = new FakeRuntime({
      sessionId,
      sessionFile,
      ...(options.workspace ? { workspace: options.workspace } : {}),
      ...(this.options.entries ? { entries: this.options.entries } : {}),
      ...(this.options.state ? { state: this.options.state } : {}),
      ...(this.options.promptDisposition ? { promptDisposition: this.options.promptDisposition } : {}),
      ...(this.options.abortBehavior ? { abortBehavior: this.options.abortBehavior } : {}),
      ...(this.options.settleOnPrompt ? { settleOnPrompt: this.options.settleOnPrompt } : {}),
      ...(this.options.onPrompt ? { onPrompt: this.options.onPrompt } : {}),
      ...(this.options.entriesThrowsAfter !== undefined ? { entriesThrowsAfter: this.options.entriesThrowsAfter } : {})
    });
    this.runtimes.push(runtime);
    return runtime;
  }
}

export interface TestEnvironment {
  root: string;
  workspace: string;
  otherWorkspace: string;
  sessionDir: string;
  stateDir: string;
  agentDir: string;
  sessionId: string;
  sessionFile: string;
}

export async function createTestEnvironment(
  sessionId = SYNTHETIC_SESSION_ID
): Promise<TestEnvironment> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pi-rovewire-test-')));
  const workspace = join(root, 'workspace');
  const otherWorkspace = join(root, 'other-workspace');
  const sessionDir = join(root, 'sessions');
  const stateDir = join(root, 'state');
  const agentDir = join(root, 'agent');
  await Promise.all([
    mkdir(workspace, { recursive: true }),
    mkdir(otherWorkspace, { recursive: true }),
    mkdir(sessionDir, { recursive: true }),
    mkdir(stateDir, { recursive: true }),
    mkdir(agentDir, { recursive: true })
  ]);
  const canonical = await realpath(workspace);
  const sessionFile = join(sessionDir, `${sessionId}.jsonl`);
  await writeSessionFixture(sessionFile, sessionId, canonical, syntheticEntries());
  return {
    root,
    workspace: canonical,
    otherWorkspace: await realpath(otherWorkspace),
    sessionDir,
    stateDir,
    agentDir,
    sessionId,
    sessionFile
  };
}

export async function writeSessionFixture(
  path: string,
  sessionId: string,
  cwd: string,
  entries: readonly PiSessionEntry[]
): Promise<void> {
  const header = {
    type: 'session',
    version: 3,
    id: sessionId,
    timestamp: new Date('2026-01-01T00:00:00.000Z').toISOString(),
    cwd
  };
  const lines = [JSON.stringify(header), ...entries.map((entry) => JSON.stringify(entry))];
  await writeFile(path, `${lines.join('\n')}\n`, 'utf8');
}

export function syntheticEntries(): PiSessionEntry[] {
  let parent: string | null = null;
  const next = (entry: PiSessionEntry): PiSessionEntry => {
    const withParent = {
      parentId: parent,
      timestamp: new Date('2026-01-01T00:00:01.000Z').toISOString(),
      ...entry
    };
    parent = entry.id;
    return withParent;
  };
  return [
    next({
      type: 'session_info',
      id: 'entry-session-info',
      name: `Private title ${PRIVATE_MARKER}`
    }),
    next({
      type: 'custom',
      id: 'entry-custom',
      customType: 'private_state',
      display: false,
      data: { private: PRIVATE_MARKER }
    }),
    next({
      type: 'custom_message',
      id: 'entry-custom-message',
      customType: 'private_message',
      display: false,
      content: `${PRIVATE_MARKER} should never be projected`
    }),
    next(userEntry('entry-user-1', 'First synthetic question')),
    next(
      assistantEntry(
        'entry-assistant-1',
        [
          { type: 'thinking', thinking: `${PRIVATE_MARKER} hidden chain of thought` },
          { type: 'text', text: 'Reading a file.' },
          { type: 'toolCall', id: 'call-1', name: 'read', arguments: { path: 'notes.txt' } }
        ],
        'toolUse'
      )
    ),
    next(toolResultEntry('entry-tool-1', 'call-1', 'read', 'file body')),
    next(assistantEntry('entry-assistant-2', 'Done with the first turn.', 'stop')),
    next(userEntry('entry-user-2', 'Second synthetic question')),
    next(assistantEntry('entry-assistant-3', 'Second reply.', 'stop')),
    next({
      type: 'mystery_required',
      id: 'entry-required',
      outcome: 'pending',
      note: PRIVATE_MARKER
    }),
    next({
      type: 'mystery_benign',
      id: 'entry-benign',
      note: 'ignored optional native entry'
    })
  ];
}

export function writableSyntheticEntries(): PiSessionEntry[] {
  return syntheticEntries().filter(
    (entry) => entry.type !== 'mystery_required' && entry.type !== 'mystery_benign'
  );
}

export function appendLinked(
  base: readonly PiSessionEntry[],
  ...extra: readonly PiSessionEntry[]
): PiSessionEntry[] {
  const all = [...base];
  let parent = all.at(-1)?.id ?? null;
  for (const entry of extra) {
    const linked = entry.parentId || !parent ? entry : { ...entry, parentId: parent };
    all.push(linked);
    parent = entry.id;
  }
  return all;
}

export function userEntry(id: string, text: string): PiSessionEntry {
  return {
    type: 'message',
    id,
    timestamp: new Date('2026-01-01T00:00:02.000Z').toISOString(),
    message: { role: 'user', content: text }
  };
}

export function assistantEntry(
  id: string,
  content: string | Array<Record<string, unknown>>,
  stopReason: string
): PiSessionEntry {
  return {
    type: 'message',
    id,
    timestamp: new Date('2026-01-01T00:00:02.000Z').toISOString(),
    message: { role: 'assistant', content, stopReason }
  };
}

export function toolResultEntry(
  id: string,
  toolCallId: string,
  toolName: string,
  content: string,
  isError = false
): PiSessionEntry {
  return {
    type: 'message',
    id,
    timestamp: new Date('2026-01-01T00:00:02.000Z').toISOString(),
    message: { role: 'toolResult', toolCallId, toolName, content, isError }
  };
}

export function turnEntries(index: number, prompt: string, stopReason = 'stop'): PiSessionEntry[] {
  return [
    userEntry(`submit-user-${index}`, prompt),
    assistantEntry(`submit-assistant-${index}`, `reply ${index}`, stopReason)
  ];
}

export interface PiPackageDetection {
  entry: string | undefined;
  reason: string | undefined;
}

export async function detectPiPackageEntry(): Promise<PiPackageDetection> {
  const explicit = process.env.PI_PACKAGE_ENTRY;
  if (explicit && (await exists(explicit))) return { entry: explicit, reason: undefined };
  try {
    const require = createRequire(import.meta.url);
    for (const specifier of [
      '@earendil-works/pi-coding-agent',
      '@earendil-works/pi-coding-agent/dist/index.js'
    ]) {
      try {
        const entry = require.resolve(specifier, { paths: [process.cwd()] });
        return { entry, reason: undefined };
      } catch {
        // Try the next documented entry point.
      }
    }
  } catch {
    // Fall through to the local node_modules and pnpm store lookups.
  }
  const localEntry = await findLocalPackageEntry();
  if (localEntry) return { entry: localEntry, reason: undefined };
  const localAppData = process.env.LOCALAPPDATA;
  if (localAppData) {
    const entry = await findInPnpmStore(join(localAppData, 'pnpm', 'store'));
    if (entry) return { entry, reason: undefined };
  }
  return {
    entry: undefined,
    reason: 'set PI_PACKAGE_ENTRY to an installed @earendil-works/pi-coding-agent dist/index.js'
  };
}

async function findLocalPackageEntry(): Promise<string | undefined> {
  let current = process.cwd();
  for (;;) {
    const candidate = join(
      current,
      'node_modules',
      '@earendil-works',
      'pi-coding-agent',
      'dist',
      'index.js'
    );
    if (await exists(candidate)) return candidate;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

async function findInPnpmStore(store: string): Promise<string | undefined> {
  let versions: string[];
  try {
    versions = await readdir(store);
  } catch {
    return undefined;
  }
  for (const version of versions) {
    const root = join(store, version, 'links', '@earendil-works', 'pi-coding-agent');
    const releases = await readNames(root);
    const ordered = releases.includes('1.8.0')
      ? ['1.8.0', ...releases.filter((release) => release !== '1.8.0')]
      : releases;
    for (const release of ordered) {
      const hashes = await readNames(join(root, release));
      for (const hash of hashes) {
        const entry = join(
          root,
          release,
          hash,
          'node_modules',
          '@earendil-works',
          'pi-coding-agent',
          'dist',
          'index.js'
        );
        if (await exists(entry)) return entry;
      }
    }
  }
  return undefined;
}

async function readNames(path: string): Promise<string[]> {
  try {
    return await readdir(path);
  } catch {
    return [];
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

export async function readDetailFiles(stateDir: string): Promise<string[]> {
  const dir = join(stateDir, 'details');
  try {
    const names = await readdir(dir);
    const contents: string[] = [];
    for (const name of names) {
      contents.push(await readFile(join(dir, name), 'utf8'));
    }
    return contents;
  } catch {
    return [];
  }
}
