import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { HostError } from '../errors.js';
import type {
  PiRpcRecord,
  PiRpcResponse,
  PiSessionEntry,
  PiSessionState,
  ThinkingLevel
} from '../types.js';

export interface PiProcessOptions {
  cli: string;
  cwd: string;
  agentDir?: string;
  sessionDir?: string;
  sessionId?: string;
  sessionFile?: string;
  provider?: string;
  model?: string;
  thinking?: string;
  tools?: string[];
  extraArgs?: string[];
  env?: Record<string, string>;
  offline?: boolean;
  isolate?: boolean;
  startupTimeoutMs?: number;
}

interface Pending {
  command: string;
  resolve: (data: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export class PiRpcProcess extends EventEmitter {
  readonly child: ChildProcessWithoutNullStreams;
  private buffer = '';
  private pending = new Map<string, Pending>();
  private sequence = 0;
  private stderrBuffer = '';
  private settledWaiters: Array<{
    after: number;
    resolve: (record: PiRpcRecord) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];
  private settledCount = 0;
  lastSettledRecord: PiRpcRecord | undefined;
  private exited = false;
  private resolveExit!: (value: { code: number | null; signal: NodeJS.Signals | null }) => void;
  private readonly exitPromise: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;

  constructor(readonly options: PiProcessOptions) {
    super();
    const args = buildArgs(options);
    const isScript = /\.[cm]?[jt]s$/i.test(options.cli);
    const command = isScript ? process.execPath : options.cli;
    const finalArgs = isScript ? [options.cli, ...args] : args;
    if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(options.cli)) {
      throw new HostError(
        'execution_failed',
        `cannot spawn the Windows shim ${options.cli}; pass the Pi JS CLI bundle (dist/bundle/cli.js) as piCli`
      );
    }
    const childEnv: NodeJS.ProcessEnv = {};
    const isReserved = (key: string) =>
      (process.platform === 'win32' ? key.toUpperCase() : key).startsWith('PI_ROVEWIRE_');
    for (const [key, value] of Object.entries(process.env)) {
      // The adapter token must not be readable by tools running in the child.
      if (isReserved(key)) continue;
      childEnv[key] = value;
    }
    for (const [key, value] of Object.entries(options.env ?? {})) {
      if (isReserved(key)) continue;
      childEnv[key] = value;
    }
    if (options.offline !== false) childEnv.PI_OFFLINE = '1';
    try {
      this.child = spawn(command, finalArgs, {
        cwd: options.cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: childEnv
      }) as ChildProcessWithoutNullStreams;
    } catch (error) {
      throw new HostError(
        'execution_failed',
        `could not start Pi with piCli ${options.cli}: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }

    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk: string) => this.onStdout(chunk));
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk: string) => {
      this.stderrBuffer = (this.stderrBuffer + chunk).slice(-65536);
      this.emit('stderr', chunk);
    });
    this.exitPromise = new Promise((resolve) => {
      this.resolveExit = resolve;
    });
    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      if (this.exited) return;
      this.exited = true;
      const reason = signal ? `signal ${signal}` : `exit code ${code}`;
      const error = new HostError('execution_failed', `Pi process exited (${reason})`);
      this.failAll(error);
      for (const waiter of this.settledWaiters.splice(0)) {
        clearTimeout(waiter.timer);
        waiter.reject(error);
      }
      this.resolveExit({ code, signal });
      this.emit('exit', { code, signal });
    };
    this.child.on('exit', (code, signal) => finish(code, signal));
    this.child.on('close', (code, signal) => finish(code, signal));
    this.child.on('error', (error) => {
      this.failAll(error);
      finish(null, null);
    });
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  stderr(): string {
    return this.stderrBuffer;
  }

  get settledCountValue(): number {
    return this.settledCount;
  }

  exit(): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
    return this.exitPromise;
  }

  onEvent(listener: (record: PiRpcRecord) => void): () => void {
    this.on('event', listener);
    return () => this.off('event', listener);
  }

  async getCommands(): Promise<import('./runtime.js').PiCommand[]> {
    const data = await this.command({ type: 'get_commands' }, 15000) as { commands?: unknown };
    if (!Array.isArray(data?.commands)) throw new HostError('execution_failed', 'Pi returned no command directory');
    return data.commands.flatMap((command: { name?: unknown; description?: unknown } | null) =>
      typeof command?.name === 'string' && /^[A-Za-z0-9][A-Za-z0-9_:/.-]{0,127}$/.test(command.name)
        ? [{
            name: command.name,
            ...(typeof command.description === 'string' ? { description: command.description } : {})
          }]
        : []
    );
  }

  async getState(timeoutMs = 15000): Promise<PiSessionState> {
    const data = await this.command({ type: 'get_state' }, timeoutMs);
    if (!data || typeof data !== 'object') throw new HostError('execution_failed', 'Pi returned no state');
    const state = data as Record<string, unknown>;
    if (typeof state.sessionId !== 'string') {
      throw new HostError('execution_failed', 'Pi state lacks a session ID');
    }
    return {
      session_id: state.sessionId,
      ...(typeof state.sessionFile === 'string' ? { session_file: state.sessionFile } : {}),
      ...(typeof state.sessionName === 'string' ? { session_name: state.sessionName } : {}),
      is_streaming: state.isStreaming === true,
      is_compacting: state.isCompacting === true,
      message_count: typeof state.messageCount === 'number' ? state.messageCount : 0,
      pending_message_count:
        typeof state.pendingMessageCount === 'number' ? state.pendingMessageCount : 0,
      ...(isModel(state.model) ? { provider: state.model.provider, model: state.model.id } : {}),
      ...(typeof state.thinkingLevel === 'string'
        ? { thinking_level: state.thinkingLevel as ThinkingLevel }
        : {})
    };
  }

  async getEntries(
    since?: string,
    timeoutMs = 15000
  ): Promise<{ entries: PiSessionEntry[]; leafId: string | null }> {
    const data = await this.command(
      since ? { type: 'get_entries', since } : { type: 'get_entries' },
      timeoutMs
    );
    if (!data || typeof data !== 'object') throw new HostError('execution_failed', 'Pi returned no entries');
    const value = data as Record<string, unknown>;
    if (!Array.isArray(value.entries)) {
      throw new HostError('execution_failed', 'Pi returned a malformed entry list');
    }
    return {
      entries: value.entries as PiSessionEntry[],
      leafId: typeof value.leafId === 'string' ? value.leafId : null
    };
  }

  async prompt(message: string, timeoutMs = 30000, images?: readonly import('../attachments.js').PiImage[]): Promise<{ disposition: string }> {
    try {
      const data = await this.command({ type: 'prompt', message, ...(images?.length ? { images } : {}) }, timeoutMs);
      const disposition =
        data && typeof data === 'object' && typeof (data as Record<string, unknown>).disposition === 'string'
          ? ((data as Record<string, unknown>).disposition as string)
          : 'unknown';
      return { disposition };
    } catch (error) {
      const messageText = error instanceof Error ? error.message : String(error);
      if (/already processing|streamingBehavior/i.test(messageText)) {
        throw new HostError('busy', 'Pi is already processing this session');
      }
      if ((error as { rejected?: boolean }).rejected) {
        throw new HostError('not_accepted', messageText);
      }
      if (error instanceof HostError) throw error;
      throw new HostError('execution_failed', messageText);
    }
  }

  async stats(): Promise<unknown> {
    return this.command({ type: 'get_session_stats' }, 10000);
  }

  async answer(input: Record<string, unknown>): Promise<void> {
    if (input.type !== 'extension_ui_response') throw new HostError('invalid_request', 'Expected a dialog response');
    await this.write(JSON.stringify(input) + '\n');
  }

  async queue(mode: 'steer' | 'follow_up', message: string): Promise<unknown> {
    return this.command({ type: mode, message }, 10000);
  }

  async compact(instructions?: string): Promise<unknown> {
    return this.command({ type: 'compact', ...(instructions !== undefined ? { customInstructions: instructions } : {}) }, 30000);
  }

  async abort(timeoutMs = 30000): Promise<void> {
    await this.command({ type: 'abort' }, timeoutMs);
  }

  async switchSession(sessionPath: string, timeoutMs = 15000): Promise<void> {
    await this.command({ type: 'switch_session', sessionPath }, timeoutMs);
  }

  async availableModels(): Promise<{ provider: string; model_id: string }[]> {
    const data = await this.command({ type: 'get_available_models' }, 15000) as { models?: unknown };
    if (!Array.isArray(data?.models) || !data.models.every(isModel)) {
      throw new HostError('execution_failed', 'Invalid Pi model directory');
    }
    // Native model descriptors may carry headers and provider URLs.
    return data.models.map(({ provider, id }) => ({ provider, model_id: id }));
  }

  async selectModel(provider: string, modelId: string): Promise<void> {
    await this.command({ type: 'set_model', provider, modelId }, 15000);
  }

  async setSessionName(name: string, timeoutMs = 15000): Promise<void> {
    await this.command({ type: 'set_session_name', name }, timeoutMs);
  }

  waitForSettled(timeoutMs = 30000, afterCount?: number): Promise<PiRpcRecord> {
    return new Promise((resolve, reject) => {
      if (afterCount !== undefined && this.settledCount > afterCount && this.lastSettledRecord) {
        resolve(this.lastSettledRecord);
        return;
      }
      const timer = setTimeout(() => {
        const index = this.settledWaiters.findIndex((waiter) => waiter.timer === timer);
        if (index >= 0) this.settledWaiters.splice(index, 1);
        reject(new HostError('execution_failed', 'timed out waiting for agent_settled'));
      }, timeoutMs);
      this.settledWaiters.push({
        after: afterCount ?? this.settledCount,
        resolve,
        reject,
        timer
      });
    });
  }

  async close(graceMs = 5000): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
    if (this.exited) return this.exitPromise;
    try {
      this.child.stdin.end();
    } catch {
      // already closed
    }
    let graceTimer: NodeJS.Timeout | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
      graceTimer = setTimeout(() => resolve('timeout'), graceMs);
    });
    const result = await Promise.race([this.exitPromise, timeout]);
    if (graceTimer) clearTimeout(graceTimer);
    if (result !== 'timeout') return result;
    try {
      this.child.kill('SIGKILL');
    } catch {
      // already gone
    }
    let killTimer: NodeJS.Timeout | undefined;
    const killTimeout = new Promise<'timeout'>((resolve) => {
      killTimer = setTimeout(() => resolve('timeout'), 1000);
    });
    const killed = await Promise.race([this.exitPromise, killTimeout]);
    if (killTimer) clearTimeout(killTimer);
    return killed === 'timeout' ? { code: null, signal: null } : killed;
  }

  private async command(command: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    if (this.exited) throw new HostError('execution_failed', 'Pi process has exited');
    const id = `pi-rovewire-${++this.sequence}`;
    const framed = JSON.stringify({ ...command, id }) + '\n';
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new HostError('execution_failed', `timed out waiting for ${String(command.type)}`));
      }, timeoutMs);
      this.pending.set(id, { command: String(command.type), resolve, reject, timer });
      this.write(framed).catch((error) => {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      });
    });
  }

  private write(value: string): Promise<void> {
    return new Promise((resolve, reject) => {
      if (!this.child.stdin.writable) {
        reject(new HostError('execution_failed', 'Pi stdin is closed'));
        return;
      }
      this.child.stdin.write(value, (error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }

  private onStdout(chunk: string): void {
    this.buffer += chunk;
    let index: number;
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      let line = this.buffer.slice(0, index);
      this.buffer = this.buffer.slice(index + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (!line.trim()) continue;
      let record: PiRpcRecord;
      try {
        record = JSON.parse(line) as PiRpcRecord;
        if (!record || typeof record.type !== 'string') {
          this.emit('protocol_error', 'Expected a typed Pi event');
          continue;
        }
      } catch {
        this.emit('protocol_error', line.slice(0, 200));
        continue;
      }
      this.onRecord(record);
    }
  }

  private onRecord(record: PiRpcRecord): void {
    this.emit('event', record);
    if (record.type === 'response') {
      const response = record as PiRpcResponse;
      const pending = response.id ? this.pending.get(response.id) : undefined;
      if (pending) {
        this.pending.delete(response.id as string);
        clearTimeout(pending.timer);
        if (response.command !== pending.command || typeof response.success !== 'boolean' ||
            (response.success ? response.error !== undefined : typeof response.error !== 'string')) {
          // A malformed response cannot prove rejection or authorize a retry.
          pending.reject(new HostError('execution_failed', 'Uncorrelated or malformed Pi response'));
          return;
        }
        if (response.success) pending.resolve(response.data);
        else {
          const error = new HostError(
            'execution_failed',
            response.error ?? 'Pi command failed'
          ) as HostError & { rejected?: boolean };
          // A response error proves the command was rejected before any run
          // started; callers use this to keep the request ID retryable.
          error.rejected = true;
          pending.reject(error);
        }
      }
    }
    if (record.type === 'agent_settled') {
      this.lastSettledRecord = record;
      this.settledCount += 1;
      const ready = this.settledWaiters.filter((waiter) => waiter.after < this.settledCount);
      for (const waiter of ready) {
        const index = this.settledWaiters.indexOf(waiter);
        if (index >= 0) this.settledWaiters.splice(index, 1);
        clearTimeout(waiter.timer);
        waiter.resolve(record);
      }
    }
  }

  private failAll(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }
}

function isModel(value: unknown): value is { provider: string; id: string } {
  return Boolean(value) && typeof value === 'object' &&
    typeof (value as Record<string, unknown>).provider === 'string' &&
    typeof (value as Record<string, unknown>).id === 'string';
}

export function buildArgs(options: PiProcessOptions): string[] {
  if (options.sessionId && options.sessionFile) {
    throw new HostError(
      'invalid_request',
      'Pi accepts either a session ID or a session file, not both'
    );
  }
  const args = ['--mode', 'rpc'];
  if (options.agentDir) args.push('--agent-dir', options.agentDir);
  if (options.sessionDir) args.push('--session-dir', options.sessionDir);
  if (options.sessionId) args.push('--session-id', options.sessionId);
  if (options.sessionFile) args.push('--session', options.sessionFile);
  if (options.isolate !== false) {
    args.push(
      '--no-extensions',
      '--no-mcp',
      '--no-skills',
      '--no-prompt-templates',
      '--no-context-files',
      '--no-themes',
      '--no-approve'
    );
  }
  if (options.offline !== false) args.push('--offline');
  if (options.provider) args.push('--provider', options.provider);
  if (options.model) args.push('--model', options.model);
  if (options.thinking) args.push('--thinking', options.thinking);
  if (options.tools && options.tools.length > 0) args.push('--tools', options.tools.join(','));
  else args.push('--no-tools');
  if (options.extraArgs) args.push(...options.extraArgs);
  return args;
}
