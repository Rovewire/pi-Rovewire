import { stat } from 'node:fs/promises';
import { alias, exchange, page, respond, row, state, Rejection } from './session-exchange.js';
import { projectPi, LiveWindow } from './pi-exchange.js';
import { loadAttachments, withAttachmentContext, type AttachedFile } from './attachments.js';
import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute, join, resolve } from 'node:path';
import { boundedText, canonicalJson, oneLine, safeLabel, sha256Hex } from './canonical.js';
import { decodeCheckpoint, encodeCheckpoint } from './checkpoints.js';
import { HostError, asHostError } from './errors.js';
import { RequestJournal } from './journal.js';
import { SessionLease, type LeaseAttestation } from './lease.js';
import { Outbox, type OutboxState } from './outbox.js';
import { projectLive, projectSession, inferSettled, nativeIndexMap, selectActiveBranch, terminalOutcome } from './projection.js';
import { validateProfile } from './profile.js';
import {
  LocalReplayLog,
  emptyRecoveryReport,
  inspectReceipt,
  isTerminalRequestState,
  type RecoveryRecord,
  type RecoveryReport,
  type ReplayEntry,
  type ReplaySink
} from './recovery.js';
import {
  canonicalWorkspace,
  findSessionPath,
  listSessions,
  readSessionFile,
  samePath,
  sanitizeTitle,
  toSummary
} from './pi/discovery.js';
import { PiDialogs } from './pi/dialogs.js';
import { RpcPiRuntime, type OpenRuntimeOptions, type PiRuntime, type RuntimeFactory } from './pi/runtime.js';
import type { HostDescribe, HostInputCandidate, HostInputKind, HostLive, HostLiveFrame, PiRuntimeStatus } from './protocol.js';
import { fileCandidates, resolveReferences } from './pi/references.js';
import { atomicWrite, ensureDir, readJson } from './store.js';
import type {
  AttemptOutcome,
  Catalog,
  HostDetail,
  LiveEvent,
  PiAgentProfile,
  PiRpcRecord,
  PiSessionEntry,
  PiSessionState,
  ProjectedEvent,
  RequestRecord,
  RovewireEvent
} from './types.js';

export interface WorkspaceConfig {
  id: string;
  title: string;
  path: string;
  read_peers: string[] | '*';
  continue_peers: string[] | '*';
  create_peers: string[] | '*';
}

export interface PiHostConfig {
  workspaces: WorkspaceConfig[];
  sessionDir: string;
  agentDir: string;
  stateDir: string;
  piCli: string;
  instanceId?: string;
  piPackageEntry?: string;
  provider?: string;
  model?: string;
  thinking?: string;
  tools?: string[];
  extensionPaths?: string[];
  publishReasoning?: boolean;
  leaseTtlMs?: number;
  runtimeFactory?: RuntimeFactory;
  now?: () => Date;
}

export interface Binding {
  session_id: string;
  workspace_id: string;
  workspace_path: string;
  native_session_id: string;
  session_file: string;
  attestation?: LeaseAttestation;
  write_peer?: string;
  profile?: PiAgentProfile;
  profile_digest?: string;
  create_fingerprint?: string;
  created_at: string;
  native_head?: string;
  native_head_position?: number;
  import_started_at?: string;
  imported_through?: number;
}

export interface OpenRequest {
  workspace_id?: string;
  native_session_id: string;
  mode?: 'read' | 'continue';
  import_after?: string;
  max_entries?: number;
  // Internal-only defense in depth: the local RPC v1 `open` never transports an
  // attestation, and a requester can never assert adapter-created ownership.
  attestation?: LeaseAttestation;
}

export interface OpenResult {
  session_id: string;
  workspace_id: string;
  native_session_id: string;
  created_at: string;
  busy: boolean;
  cursor: number;
  native_head: string;
  imported_through: number;
  has_more: boolean;
  next_import_after?: string;
  adaptation_complete: boolean;
  gaps: string[];
  entries: ProjectedEvent[];
}

export interface CreateRequest {
  workspace_id: string;
  request_id: string;
  profile_json?: string;
}

export interface ReadResult {
  events: ProjectedEvent[];
  live: LiveEvent[];
  gaps: string[];
  next_cursor: number;
  latest_cursor: number;
  has_more: boolean;
  busy: boolean;
  // False when projection stopped at an unknown required native entry, so the
  // durable fingerprint is never presented as a complete history.
  adaptation_complete: boolean;
  native_session_id: string;
  workspace_id: string;
}

export interface SubmitResult {
  task_id: string;
  attempt_id: string;
  state: RequestRecord['state'];
  cursor: number;
  events: ProjectedEvent[];
  gaps: string[];
  outcome?: AttemptOutcome;
}

export interface CancelResult {
  cancelled: true;
  evidence: { agent_settled_aborted: true; attempt_id: string };
}

export interface DetailResult {
  reference: string;
  content: string;
  digest: string;
}

interface DetailRecord {
  session_ids: string[];
  session_id?: string;
  content: string;
  digest: string;
}

interface BufferedLive {
  checkpoint: number;
  attempt_id: string;
  event: LiveEvent;
}

interface ImportToken {
  v: 1;
  binding_id: string;
  position: number;
  deadline: number;
}

export const IMPORT_MAX_ENTRIES = 64;
export const IMPORT_MAX_BYTES = 1024 * 1024;
export const IMPORT_MAX_PARTIAL_MS = 900_000;
const IMPORT_TOKEN_VERSION = 1;

export class PiHostService {
  readonly instanceId: string;
  readonly hostRef: string;
  readonly displayName: string;
  private readonly owner: string;
  private readonly runtimes = new Map<string, PiRuntime>();
  // Reuse the active branch only while the native file and binding are unchanged.
  private readonly historyCache = new Map<string, {
    stamp: string; entries: ReturnType<typeof selectActiveBranch>; bytes: number;
  }>();
  private readonly windows = new Map<string, LiveWindow>();
  private readonly liveHints = new Map<string, LiveEvent[]>();
  private readonly liveFrames = new Map<string, BufferedLive[]>();
  private liveSequence = 0;
  private readonly unsubscribers = new Map<string, () => void>();
  private readonly exitUnsubscribers = new Map<string, () => void>();
  private readonly journal: RequestJournal;
  private readonly lease: SessionLease;
  private readonly outbox: Outbox;
  private readonly factory: RuntimeFactory;
  private readonly dialogs = new WeakMap<PiRuntime, PiDialogs>();
  private readonly managing = new Set<string>();
  private readonly activeAttempts = new Map<string, string>();
  private readonly attemptSettleBaselines = new Map<string, number>();
  private readonly inflightSubmits = new Set<Promise<unknown>>();
  private readonly runtimeOpens = new Map<string, Promise<PiRuntime>>();
  private readonly runtimeProfiles = new Map<string, string>();
  private readonly leasedSessions = new Set<string>();
  private readonly openFlights = new Map<string, Promise<OpenResult>>();
  private readonly createFlights = new Map<
    string,
    { fingerprint: string; promise: Promise<OpenResult> }
  >();
  private closing = false;
  private recovering: Promise<RecoveryReport> | undefined;
  // Journal updates for one request are serialized so submit and cancel cannot
  // race the atomic file replacement.
  private readonly journalTails = new Map<string, Promise<void>>();

  constructor(readonly config: PiHostConfig) {
    this.instanceId = config.instanceId ?? 'local-default';
    this.hostRef = `pi-rovewire:${sha256Hex(this.instanceId).slice(0, 24)}`;
    this.displayName = `Pi Agent (${this.instanceId})`;
    this.owner = `pi-rovewire-${config.instanceId ?? process.pid}-${randomUUID()}`;
    for (const [label, value] of [
      ['stateDir', config.stateDir],
      ['agentDir', config.agentDir],
      ['sessionDir', config.sessionDir]
    ] as const) {
      if (!value || !isAbsolute(value)) {
        throw new HostError('invalid_request', `${label} must be a non-empty absolute path`);
      }
    }
    const ids = new Set<string>();
    const paths = new Set<string>();
    for (const workspace of config.workspaces) {
      if (!workspace.id || ids.has(workspace.id)) {
        throw new HostError('invalid_request', 'workspace ids must be present and unique');
      }
      ids.add(workspace.id);
      if (!workspace.path || !isAbsolute(workspace.path)) {
        throw new HostError('invalid_request', `workspace ${workspace.id} path must be absolute`);
      }
      const normalized =
        process.platform === 'win32'
          ? resolve(workspace.path).toLowerCase()
          : resolve(workspace.path);
      if (paths.has(normalized)) {
        throw new HostError('invalid_request', 'workspace paths must be unique');
      }
      paths.add(normalized);
    }
    this.journal = new RequestJournal(join(config.stateDir, 'requests'));
    this.lease = new SessionLease(join(config.stateDir, 'leases'));
    this.outbox = new Outbox(join(config.stateDir, 'outbox'));
    this.factory = config.runtimeFactory ?? RpcPiRuntime.open;
  }

  async catalog(peer: string): Promise<Catalog> {
    const workspaces = [];
    const sessions = [];
    for (const workspace of this.config.workspaces) {
      if (!this.canRead(peer, workspace)) continue;
      workspaces.push({
        workspace_id: workspace.id,
        title: workspace.title,
        can_read: this.canRead(peer, workspace),
        can_continue: this.canContinue(peer, workspace),
        can_create: this.canCreate(peer, workspace)
      });
      const list = await listSessions(workspace.path, this.config.sessionDir, this.config.piPackageEntry);
      for (const info of list) {
        const sessionId = this.localSessionId(workspace.id, info.id);
        const runtime = this.runtimes.get(sessionId);
        let busy = false;
        if (runtime) {
          try {
            busy = (await runtime.state()).is_streaming;
          } catch {
            busy = false;
          }
        }
        sessions.push(toSummary(info, workspace.id, busy));
      }
    }
    return { workspaces, sessions };
  }

  async inputCandidates(peer: string, sessionId: string, kind: HostInputKind, query: string): Promise<HostInputCandidate[]> {
    if (typeof sessionId !== 'string' || typeof query !== 'string' ||
        Buffer.byteLength(query) > 512 || /[\u0000-\u001f\u007f]/.test(query) ||
        (kind !== 'command' && kind !== 'file' && kind !== 'session')) {
      throw new HostError('invalid_request', 'invalid input query');
    }
    const binding = await this.requireBinding(peer, sessionId);
    const workspace = this.workspaceById(binding.workspace_id);
    if (!this.canContinue(peer, workspace) || binding.write_peer !== peer) {
      throw new HostError('grant_denied', 'input discovery requires a write binding');
    }
    const search = query.toLowerCase();
    if (kind === 'file') return fileCandidates(workspace.path, search);
    if (kind === 'session') {
      const sessions = await listSessions(workspace.path, this.config.sessionDir, this.config.piPackageEntry);
      return sessions.filter((session) => session.id !== binding.native_session_id)
        .map((session) => ({ id: session.id, label: sanitizeTitle(session.name || session.firstMessage || session.id) || session.id }))
        .filter((candidate) => candidate.label.toLowerCase().includes(search) || candidate.id.toLowerCase().includes(search))
        .slice(0, 50);
    }
    await this.ensureWriteLease(binding);
    const profile = this.parseProfile(binding.profile ? canonicalJson(binding.profile) : undefined, workspace.id);
    const runtime = await this.ensureRuntime(binding, profile.profile, profile.digest);
    const commands = await runtime.commands?.() ?? [];
    return commands.filter((command) => command.name.toLowerCase().includes(search)).slice(0, 50)
      .map((command) => ({
        id: command.name,
        label: command.name,
        ...(command.description ? { description: oneLine(command.description, 256) } : {})
      }));
  }

  describe(): HostDescribe {
    return {
      instance_id: this.instanceId,
      host_ref: this.hostRef,
      display_name: this.displayName,
      operations: ['catalog', 'open', 'create', 'read', 'submit', 'live', 'cancel', 'detail', 'lookup', 'input_candidates'],
      constraints: {
        import: {
          max_entries: IMPORT_MAX_ENTRIES,
          max_bytes: IMPORT_MAX_BYTES,
          max_partial_ms: IMPORT_MAX_PARTIAL_MS
        },
        live: { supported: true, mode: 'ephemeral' },
        busy: { behavior: 'reject' },
        cancel: { supported: true },
        create_session: { routing: 'explicit_required' }
      }
    };
  }

  /**
   * Read-only runtime availability for adapter diagnostics. `unavailable` is
   * reported only while the adapter is closing; a not-yet-opened runtime is
   * normal and means Pi is available on demand.
   */
  runtimeStatus(): PiRuntimeStatus {
    return {
      runtime: this.closing ? 'unavailable' : 'available',
      open_sessions: this.runtimes.size,
      closing: this.closing
    };
  }

  async open(peer: string, request: OpenRequest): Promise<OpenResult> {
    const key = request.native_session_id;
    const previous = this.openFlights.get(key);
    const work = (async () => {
      await previous?.catch(() => undefined);
      return this.openInner(peer, request);
    })();
    this.openFlights.set(key, work);
    try {
      return await work;
    } finally {
      if (this.openFlights.get(key) === work) this.openFlights.delete(key);
    }
  }

  private async openInner(peer: string, request: OpenRequest): Promise<OpenResult> {
    const mode = request.mode ?? 'read';
    if (mode !== 'read' && mode !== 'continue') {
      throw new HostError('invalid_request', 'open mode must be read or continue');
    }
    const workspace = await this.resolveWorkspace(peer, request, mode);
    const sessionPath = await findSessionPath(
      request.native_session_id,
      workspace.path,
      this.config.sessionDir,
      this.config.piPackageEntry
    );
    const file = await readSessionFile(sessionPath);
    if (file.header.id !== request.native_session_id) {
      throw new HostError('conflict', 'session file identity does not match the requested ID');
    }
    if (!samePath(file.header.cwd, workspace.path)) {
      throw new HostError('grant_denied', 'session belongs to a different workspace');
    }
    const sessionId = this.localSessionId(workspace.id, request.native_session_id);
    let binding = await this.loadBinding(sessionId);
    if (mode === 'continue' && binding?.write_peer !== undefined && binding.write_peer !== peer) {
      throw new HostError('grant_denied', 'another peer owns continuation of this session');
    }
    if (!binding) {
      binding = {
        session_id: sessionId,
        workspace_id: workspace.id,
        workspace_path: workspace.path,
        native_session_id: request.native_session_id,
        session_file: sessionPath,
        created_at: this.now().toISOString()
      };
    } else if (!samePath(binding.session_file, sessionPath)) {
      binding.session_file = sessionPath;
    }
    const runtime = this.runtimes.get(sessionId);
    let busy = false;
    if (runtime) {
      try {
        busy = (await runtime.state()).is_streaming;
      } catch {
        busy = false;
      }
    }
    const branch = selectActiveBranch(file.entries);
    const projected = projectSession(branch, {
      includeUserInput: true,
      publishReasoning: this.config.publishReasoning === true,
      settled: !busy && inferSettled(branch),
      nativeIndex: nativeIndexMap(file.entries)
    });
    await this.rememberDetails(sessionId, projected.events);
    if (binding.native_head === undefined) {
      binding.native_head = branch.at(-1)?.id ?? '';
      binding.native_head_position = projected.events.at(-1)?.native_position ?? 0;
      binding.import_started_at = this.now().toISOString();
      binding.imported_through = 0;
    }
    let startPosition = binding.imported_through ?? 0;
    if (request.import_after !== undefined) {
      const position = this.parseImportToken(sessionId, request.import_after, startPosition);
      startPosition = Math.max(startPosition, position);
      binding.imported_through = startPosition;
    }
    const cutPosition = binding.native_head_position ?? 0;
    const requestedEntries =
      request.max_entries === undefined
        ? IMPORT_MAX_ENTRIES
        : Math.max(0, Math.trunc(request.max_entries));
    const remaining = projected.events.filter(
      (event) => event.native_position > startPosition && event.native_position <= cutPosition
    );
    const page = pageForImport(remaining, Math.min(IMPORT_MAX_ENTRIES, requestedEntries));
    if (page.length > 0) {
      binding.imported_through = page.at(-1)?.native_position ?? startPosition;
      binding.import_started_at ??= this.now().toISOString();
    }
    if (mode === 'continue') {
      if (this.activeAttempts.has(sessionId) || this.managing.has(sessionId)) {
        throw new HostError('busy', 'a submit is already active for this session');
      }
      const requested = request.attestation;
      if (requested !== undefined && requested !== 'operator_closed') {
        throw new HostError(
          'session_not_exclusive',
          'a requester cannot assert adapter-created ownership'
        );
      }
      const attestation: LeaseAttestation = requested ?? 'adapter_created';
      await this.lease.acquire(sessionId, this.owner, attestation, this.config.leaseTtlMs);
      binding.attestation = attestation;
      binding.write_peer = peer;
    }
    try {
      await this.saveBinding(binding);
    } catch (error) {
      if (mode === 'continue' && !this.leasedSessions.has(sessionId)) {
        await this.lease.release(sessionId, this.owner);
      }
      throw error;
    }
    if (mode === 'continue') this.leasedSessions.add(sessionId);
    const importedThrough = binding.imported_through ?? startPosition;
    const hasMore = importedThrough < cutPosition;
    const startedAt = binding.import_started_at ?? this.now().toISOString();
    return {
      session_id: sessionId,
      workspace_id: workspace.id,
      native_session_id: request.native_session_id,
      created_at: binding.created_at,
      busy,
      cursor: 0,
      native_head: binding.native_head ?? '',
      imported_through: importedThrough,
      has_more: hasMore,
      ...(hasMore
        ? { next_import_after: this.mintImportToken(sessionId, importedThrough, startedAt) }
        : {}),
      adaptation_complete: !projected.fatal,
      gaps: projected.gaps,
      entries: stripDetails(page)
    };
  }

  async create(peer: string, request: CreateRequest): Promise<OpenResult> {
    if (this.closing) {
      throw new HostError('gateway_unavailable', 'the adapter is shutting down');
    }
    const workspace = this.workspaceById(request.workspace_id);
    if (!this.canCreate(peer, workspace)) {
      throw new HostError('grant_denied', 'workspace does not allow new sessions for this peer');
    }
    const profile = this.parseProfile(request.profile_json, workspace.id);
    const nativeId = this.createdNativeId(peer, workspace.id, request.request_id);
    const sessionId = this.localSessionId(workspace.id, nativeId);
    const fingerprint = sha256Hex(
      canonicalJson({ workspace_id: workspace.id, request_id: request.request_id, profile: profile.profile })
    );
    const pending = this.createFlights.get(sessionId);
    if (pending) {
      if (pending.fingerprint !== fingerprint) {
        throw new HostError('conflict', 'create request ID was reused with a different fingerprint');
      }
      return pending.promise;
    }
    const work = this.createInner(peer, request);
    this.createFlights.set(sessionId, { fingerprint, promise: work });
    try {
      return await work;
    } finally {
      this.createFlights.delete(sessionId);
    }
  }

  private async createInner(peer: string, request: CreateRequest): Promise<OpenResult> {
    const workspace = this.workspaceById(request.workspace_id);
    if (!this.canCreate(peer, workspace)) {
      throw new HostError('grant_denied', 'workspace does not allow new sessions for this peer');
    }
    const profile = this.parseProfile(request.profile_json, workspace.id);
    const nativeId = this.createdNativeId(peer, workspace.id, request.request_id);
    const sessionId = this.localSessionId(workspace.id, nativeId);
    const createFingerprint = sha256Hex(
      canonicalJson({ workspace_id: workspace.id, request_id: request.request_id, profile: profile.profile })
    );
    const existing = await this.loadBinding(sessionId);
    if (existing) {
      if (existing.create_fingerprint && existing.create_fingerprint !== createFingerprint) {
        throw new HostError('conflict', 'create request ID was reused with a different fingerprint');
      }
      return {
        session_id: sessionId,
        workspace_id: workspace.id,
        native_session_id: nativeId,
        created_at: existing.created_at,
        busy: false,
        cursor: 0,
        native_head: '',
        imported_through: 0,
        has_more: false,
        adaptation_complete: true,
        gaps: [],
        entries: []
      };
    }
    const existingPath = await findSessionPath(
      nativeId,
      workspace.path,
      this.config.sessionDir,
      this.config.piPackageEntry
    ).catch((error: unknown) => {
      if (error instanceof HostError && error.code === 'not_found') return undefined;
      throw error;
    });
    if (existingPath) {
      throw new HostError(
        'session_not_exclusive',
        'a Pi session with this deterministic ID already exists without a binding; adopt it explicitly'
      );
    }
    // Take the session lease before spawning Pi or writing a binding. A second
    // adapter on the same state directory then fails busy without creating a
    // second child or overwriting the winner's binding.
    await this.lease.acquire(sessionId, this.owner, 'adapter_created', this.config.leaseTtlMs);
    this.leasedSessions.add(sessionId);
    try {
      const concurrent = await this.loadBinding(sessionId);
      if (concurrent) {
        if (concurrent.create_fingerprint && concurrent.create_fingerprint !== createFingerprint) {
          throw new HostError('conflict', 'create request ID was reused with a different fingerprint');
        }
        await this.releaseLease(sessionId);
        return {
          session_id: sessionId,
          workspace_id: workspace.id,
          native_session_id: nativeId,
          created_at: concurrent.created_at,
          busy: false,
          cursor: 0,
          native_head: '',
          imported_through: 0,
          has_more: false,
          adaptation_complete: true,
          gaps: [],
          entries: []
        };
      }
      const opened = await this.openRuntime({
        workspace: workspace.path,
        nativeSessionId: nativeId,
        profile: profile.profile
      });
      const runtime = opened.runtime;
      try {
        const state = await runtime.state();
        if (state.session_id !== nativeId) {
          throw new HostError('conflict', 'Pi created a different session ID');
        }
        const sessionFile = state.session_file;
        if (!sessionFile) throw new HostError('execution_failed', 'Pi did not report a session file');
        const binding: Binding = {
          session_id: sessionId,
          workspace_id: workspace.id,
          workspace_path: workspace.path,
          native_session_id: nativeId,
          session_file: sessionFile,
          attestation: 'adapter_created',
          write_peer: peer,
          profile: profile.profile,
          profile_digest: profile.digest,
          create_fingerprint: createFingerprint,
          created_at: this.now().toISOString(),
          native_head: '',
          native_head_position: 0,
          import_started_at: this.now().toISOString(),
          imported_through: 0
        };
        await this.saveBinding(binding);
        this.registerRuntime(sessionId, runtime, profile.digest);
        return {
          session_id: sessionId,
          workspace_id: workspace.id,
          native_session_id: nativeId,
          created_at: binding.created_at,
          busy: false,
          cursor: 0,
          native_head: '',
          imported_through: 0,
          has_more: false,
          adaptation_complete: true,
          gaps: [],
          entries: []
        };
      } catch (error) {
        await runtime.close();
        this.removeRuntime(runtime);
        throw error;
      }
    } catch (error) {
      await this.releaseLease(sessionId);
      throw error;
    }
  }

  async read(
    peer: string,
    sessionId: string,
    after: number,
    maxEntries: number
  ): Promise<ReadResult> {
    if (!Number.isFinite(after) || after < 0) {
      throw new HostError('invalid_request', 'after cursor must be a non-negative integer');
    }
    const binding = await this.requireBinding(peer, sessionId);
    const file = await readSessionFile(binding.session_file);
    if (file.header.id !== binding.native_session_id) {
      throw new HostError('conflict', 'session file identity no longer matches the binding');
    }
    if (!samePath(file.header.cwd, binding.workspace_path)) {
      throw new HostError('grant_denied', 'session file moved outside its workspace');
    }
    const runtime = this.runtimes.get(sessionId);
    let busy = false;
    if (runtime) {
      try {
        busy = (await runtime.state()).is_streaming;
      } catch {
        busy = false;
      }
    }
    let entries = file.entries;
    let leafId: string | null | undefined;
    if (runtime) {
      try {
        const liveEntries = await runtime.entries();
        entries = liveEntries.entries;
        leafId = liveEntries.leafId;
      } catch {
        // Fall back to the durable file if the runtime is shutting down.
      }
    }
    const branch = selectActiveBranch(entries, leafId);
    const projected = projectSession(branch, {
      includeUserInput: true,
      publishReasoning: this.config.publishReasoning === true,
      settled: !busy && inferSettled(branch),
      nativeIndex: nativeIndexMap(entries)
    });
    await this.rememberDetails(sessionId, projected.events);
    const limit = Math.min(IMPORT_MAX_ENTRIES, Math.max(1, Math.trunc(maxEntries || IMPORT_MAX_ENTRIES)));
    const latest = projected.events.at(-1)?.native_position ?? 0;
    if (after > latest) {
      throw new HostError('stale_cursor', 'cursor is ahead of the session watermark');
    }
    const remaining = projected.events.filter((event) => event.native_position > after);
    const page: ProjectedEvent[] = [];
    let bytes = 0;
    for (const event of remaining) {
      if (page.length >= limit) break;
      const size = Buffer.byteLength(JSON.stringify(event), 'utf8');
      if (page.length > 0 && bytes + size > IMPORT_MAX_BYTES) break;
      bytes += size;
      page.push(event);
    }
    // Import progress is durable so a reconnect can resume the same cut without
    // re-importing an entry it has already handed out.
    const lastPosition = page.at(-1)?.native_position;
    if (lastPosition !== undefined) {
      const previous = binding.imported_through ?? 0;
      if (lastPosition > previous) {
        binding.imported_through = lastPosition;
        binding.import_started_at ??= this.now().toISOString();
        await this.saveBinding(binding);
      }
    }
    // Live deltas are ephemeral UI hints: hand each one out exactly once so a
    // reconnecting reader cannot duplicate streamed fragments. Durable history
    // remains the source of truth and is never derived from this buffer.
    const live = [...(this.liveHints.get(sessionId) ?? [])];
    this.liveHints.delete(sessionId);
    return {
      events: stripDetails(page),
      live,
      gaps: projected.gaps,
      next_cursor: page.at(-1)?.native_position ?? after,
      latest_cursor: latest,
      has_more: page.length < remaining.length,
      busy,
      adaptation_complete: !projected.fatal,
      native_session_id: binding.native_session_id,
      workspace_id: binding.workspace_id
    };
  }

  async exchange(peer: string, input: unknown): Promise<object> {
    const x = exchange(input);
    return respond(x, async () => {
      const session = x.target.session_id;
      const binding = await this.requireBinding(peer, session);
      if (binding.workspace_id !== x.target.workspace_id) throw new Rejection('grant_denied');
      if (x.op === 'interaction.respond' || x.op === 'extension.invoke' ||
          (x.op === 'state.read' && Array.isArray(x.body.keys) && x.body.keys.includes('session.interactions'))) {
        if (binding.write_peer !== peer || !this.canContinue(peer, this.workspaceById(binding.workspace_id))) {
          throw new Rejection('grant_denied');
        }
        const runtime = this.runtimes.get(session);
        if (!runtime) throw new Rejection('interaction_expired');
        await this.lease.assertOwned(session, this.owner);
        const current = await runtime.state();
        if (runtime !== this.runtimes.get(session) || current.session_id !== binding.native_session_id) {
          throw new Rejection('stale_revision');
        }
        if (x.op === 'extension.invoke') {
          if (!runtime.stats || x.body.namespace !== 'rovewire.pi.stats' || x.body.action !== 'read' ||
              x.body.version !== 1 || !row(x.body.value) || Object.keys(x.body.value).length) {
            throw new Rejection('unsupported_semantics');
          }
          const stats = await runtime.stats();
          if (!row(stats) || stats.sessionId !== current.session_id || !row(stats.tokens)) throw new Rejection('adaptation_incomplete');
          const count = (n: unknown) => {
            if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) throw new Rejection('adaptation_incomplete');
            return String(n);
          };
          return { receipt: { receipt_id: x.request_id, state: 'completed' },
            value: { user_messages: count(stats.userMessages), assistant_messages: count(stats.assistantMessages),
              tool_calls: count(stats.toolCalls), tool_results: count(stats.toolResults), total_messages: count(stats.totalMessages),
              tokens: { input: count(stats.tokens.input), output: count(stats.tokens.output),
                cache_read: count(stats.tokens.cacheRead), cache_write: count(stats.tokens.cacheWrite), total: count(stats.tokens.total) } } };
        }
        const dialogs = this.dialogs.get(runtime);
        if (!dialogs || !runtime.answer) throw new Rejection('unsupported_capability');
        const scope = alias(peer, session, x.target.binding_id);
        const attempt = this.activeAttempts.get(session);
        if (x.op === 'state.read') {
          if (!Array.isArray(x.body.control_grants) || !x.body.control_grants.includes('interaction.respond') ||
              !Array.isArray(x.body.keys) || x.body.keys.some(k => !['session.state','session.interactions'].includes(k))) {
            throw new Rejection('unsupported_semantics');
          }
          const result: Record<string, unknown> = { projections: [], truncated: false };
          if (x.body.keys.includes('session.state')) {
            const info = await runtime.state();
            Object.assign(result, state({ ...x, body: {} }, info.is_streaming, String(info.message_count ?? 0)));
          }
          return { ...result, pending: dialogs.list(scope, this.activeAttempts.get(session)) };
        }
        const input = dialogs.take(scope, attempt, x);
        try { await runtime.answer(input); } catch { throw new Rejection('outcome_unknown'); }
        return { receipt: { receipt_id: x.request_id, state: 'accepted', entity_id: x.body.interaction_id } };
      }
      if (x.op === 'message.submit') {
        const mode = x.body.mode;
        const blocks = x.body.content;
        const attempt = x.if_match?.attempt_id;
        if ((mode !== 'steer' && mode !== 'follow_up') || !Array.isArray(blocks) || blocks.length !== 1 ||
            !row(blocks[0]) || blocks[0].type !== 'text' || typeof blocks[0].text !== 'string' ||
            !blocks[0].text.trim() || /^[!/]/.test(blocks[0].text.trimStart()) || blocks[0].text.includes('[rovewire-ref:') ||
            typeof attempt !== 'string' || !attempt) throw new Rejection('unsupported_semantics');
        if (binding.write_peer !== peer || !this.canContinue(peer, this.workspaceById(binding.workspace_id))) {
          throw new Rejection('grant_denied');
        }
        const runtime = this.runtimes.get(session);
        if (attempt !== this.activeAttempts.get(session) || !runtime) throw new Rejection('stale_revision');
        if (!runtime.queue) throw new Rejection('unsupported_capability');
        await this.lease.assertOwned(session, this.owner);
        const current = await runtime.state();
        if (current.session_id !== binding.native_session_id || !current.is_streaming || current.is_compacting ||
            runtime !== this.runtimes.get(session) || attempt !== this.activeAttempts.get(session) ||
            runtime.settlementCount() !== this.attemptSettleBaselines.get(session)) throw new Rejection('stale_revision');
        const result = await runtime.queue(mode, blocks[0].text).catch(() => { throw new Rejection('outcome_unknown'); });
        if (!row(result) || (result.disposition !== 'queued' && result.disposition !== 'handled')) {
          throw new Rejection('outcome_unknown');
        }
        return { receipt_id: x.request_id, client_message_id: x.body.client_message_id, mode,
          target_attempt_id: attempt, disposition: result.disposition, state: result.disposition === 'queued' ? 'queued' : 'completed' };
      }
      if (x.op === 'live.baseline' || x.op === 'live.pull') {
        for (const [id, win] of this.windows) if (win.expired) this.windows.delete(id);
        if (!this.windows.has(session) && this.windows.size >= 16) throw new Rejection('rate_limited');
        const live = this.windows.get(session) ?? new LiveWindow();
        this.windows.set(session, live);
        return x.op === 'live.baseline' ? live.baseline() : live.pull(x.body);
      }
      if (['session.resume', 'session.rename', 'model.list', 'model.select', 'context.compact'].includes(x.op)) {
        const workspace = this.workspaceById(binding.workspace_id);
        if (!this.canContinue(peer, workspace) || binding.write_peer !== peer) throw new Rejection('grant_denied');
        const instructions = x.body.instructions;
        if (x.op === 'context.compact' && (x.body.expected_range !== undefined ||
            (instructions !== undefined && typeof instructions !== 'string'))) throw new Rejection('unsupported_semantics');
        const title = x.body.title;
        const model = x.body.model;
        if (x.op === 'session.rename' && (typeof title !== 'string' || !title || title !== sanitizeTitle(title))) {
          throw new Rejection('invalid_request');
        }
        if (x.op === 'model.select' && (x.body.scope !== 'session' || !row(model) ||
            Object.keys(model).length !== 2 || typeof model.provider !== 'string' || typeof model.model_id !== 'string')) {
          throw new Rejection('unsupported_semantics');
        }
        const offset = x.body.page ?? '0';
        if (typeof offset !== 'string' || !/^(0|[1-9][0-9]{0,6})$/.test(offset)) throw new Rejection('stale_cursor');
        const profile = this.parseProfile(binding.profile ? canonicalJson(binding.profile) : undefined, workspace.id);
        await this.ensureWriteLease(binding);
        const runtime = await this.ensureRuntime(binding, profile.profile, profile.digest);
        let current = await runtime.state();
        if (current.session_id !== binding.native_session_id) throw new Rejection('grant_denied');
        if (x.op === 'model.list' || x.op === 'model.select') {
          if (!runtime.models) throw new Rejection('unsupported_capability');
          const choices = (await runtime.models()).filter(m =>
            (!this.config.provider || this.config.provider === m.provider) &&
            (!this.config.model || this.config.model === m.model_id) &&
            (!profile.profile.model || (profile.profile.model.provider === m.provider && profile.profile.model.id === m.model_id)));
          if (x.op === 'model.list') {
            const start = Number(offset);
            if (start > choices.length) throw new Rejection('stale_cursor');
            const more = choices.length > start + 64;
            return { models: choices.slice(start, start + 64), failures: [], has_more: more,
              ...(more ? { next: String(start + 64) } : {}) };
          }
          if (!row(model) || !choices.some(m => m.provider === model.provider && m.model_id === model.model_id)) {
            throw new Rejection('grant_denied');
          }
        }
        if (x.op !== 'session.resume') {
          if (current.is_streaming || current.is_compacting || this.activeAttempts.has(session) || this.managing.has(session)) {
            throw new Rejection('session_busy');
          }
          this.managing.add(session);
          try {
            if (x.op === 'context.compact') {
              if (!runtime.compact) throw new Rejection('unsupported_capability');
              if (current.pending_message_count) throw new Rejection('session_busy');
              const before = await runtime.entries();
              if (!before.leafId) throw new Rejection('unsupported_semantics');
              const branch = selectActiveBranch(before.entries, before.leafId);
              if (branch.at(-1)?.type === 'compaction') throw new Rejection('unsupported_semantics');
              // Match the persisted boundary to this RPC before acknowledging completion.
              try {
                const result = await runtime.compact(typeof instructions === 'string' ? instructions : undefined);
                const after = await runtime.entries(before.leafId);
                const boundary = after.entries.find(e => e.id === after.leafId && e.type === 'compaction');
                if (!row(result) || !boundary?.id || boundary.parentId !== before.leafId ||
                    !boundary.firstKeptEntryId || !branch.some(e => e.id === boundary.firstKeptEntryId) ||
                    boundary.firstKeptEntryId !== result.firstKeptEntryId || boundary.summary !== result.summary ||
                    typeof result.summary !== 'string' || typeof result.tokensBefore !== 'number' ||
                    !Number.isSafeInteger(result.tokensBefore) || result.tokensBefore < 0 ||
                    boundary.tokensBefore !== result.tokensBefore ||
                    (await runtime.state()).session_id !== binding.native_session_id) throw new Rejection('outcome_unknown');
                const id = alias(x.target.binding_id, boundary.id);
                return { receipt: { receipt_id: x.request_id, state: 'completed', entity_id: id },
                  compaction: { id, phase: 'completed', first_kept: alias(x.target.binding_id, boundary.firstKeptEntryId),
                    tokens_before: String(result.tokensBefore), summary_availability: 'restricted' } };
              } catch { throw new Rejection('outcome_unknown'); }
            }
            if (x.op === 'session.rename' && typeof title === 'string' && runtime.rename) await runtime.rename(title);
            else if (x.op === 'model.select' && row(model) && runtime.selectModel) {
              await runtime.selectModel(String(model.provider), String(model.model_id));
            } else throw new Rejection('unsupported_capability');
            current = await runtime.state();
            if (current.session_id !== binding.native_session_id ||
                (x.op === 'session.rename' && current.session_name !== title) ||
                (row(model) && (current.provider !== model.provider || current.model !== model.model_id))) {
              throw new Rejection('outcome_unknown');
            }
          } finally { this.managing.delete(session); }
        }
        return { receipt: { receipt_id: x.request_id, state: 'completed' },
          session: { state: current.is_streaming || current.is_compacting ? 'busy' : 'idle',
            ...(current.session_name ? { title: sanitizeTitle(current.session_name) } : {}),
            ...(current.model ? { model: { provider: current.provider, model_id: current.model, source: 'effective' } } : {}) } };
      }
      if (x.op === 'state.read') {
        const info = await this.runtimes.get(session)?.state();
        return state(x, info?.is_streaming, String(info?.message_count ?? 0));
      }
      if (x.op !== 'sync.pull') throw new Rejection('unsupported_capability');
      const stamp = async () => {
        const info = await stat(binding.session_file, { bigint: true });
        return { key: [info.dev, info.ino, info.ctimeNs, info.mtimeNs, info.size].join('/'), bytes: Number(info.size) };
      };
      const key = JSON.stringify([peer, session, binding.native_session_id, binding.workspace_path, binding.session_file]);
      const current = await stamp();
      let cached = this.historyCache.get(key);
      this.historyCache.delete(key);
      if (cached?.stamp !== current.key) {
        const file = await readSessionFile(binding.session_file);
        if (file.header.id !== binding.native_session_id || !samePath(file.header.cwd, binding.workspace_path)) {
          throw new Rejection('grant_denied');
        }
        if ((await stamp()).key !== current.key) throw new Rejection('stale_cursor');
        cached = { stamp: current.key, entries: selectActiveBranch(file.entries), bytes: current.bytes };
      }
      if (cached.bytes <= 16 * 1024 * 1024) {
        this.historyCache.set(key, cached);
        let bytes = [...this.historyCache.values()].reduce((n, v) => n + v.bytes, 0);
        for (const [old, value] of this.historyCache) {
          if (this.historyCache.size <= 16 && bytes <= 32 * 1024 * 1024) break;
          this.historyCache.delete(old);
          bytes -= value.bytes;
        }
      }
      return page(x, cached.entries, entry =>
        projectPi(x.target.binding_id, entry, this.config.publishReasoning === true));
    });
  }

  async live(
    peer: string,
    sessionId: string,
    afterLiveCheckpoint?: string,
    maxFrames = 64
  ): Promise<HostLive> {
    const after = this.decodeLiveCheckpoint(afterLiveCheckpoint);
    await this.requireBinding(peer, sessionId);
    const buffered = this.liveFrames.get(sessionId) ?? [];
    const readable = buffered.filter((frame) => frame.checkpoint > after);
    const limit = Math.min(256, Math.max(1, Math.trunc(maxFrames || 64)));
    const page = readable.slice(0, limit);
    const frames: HostLiveFrame[] = [];
    // The numeric sequence is adapter-internal; the wire carries only the opaque
    // encoded checkpoint on both each frame and the resume token.
    for (const frame of page) {
      const kind = liveKind(frame.event);
      if (!kind) continue;
      const text = frame.event.text ?? (frame.event.tool_call_id ? frame.event.name : undefined);
      frames.push({
        kind,
        attempt_id: frame.attempt_id,
        ...(frame.event.tool_call_id ? { tool_call_id: frame.event.tool_call_id } : {}),
        native_checkpoint: encodeCheckpoint(frame.checkpoint),
        transient: true,
        ...(text !== undefined ? { text } : {}),
        ...(frame.event.status ? { status: frame.event.status } : {}),
        ...(frame.event.outcome ? { outcome: frame.event.outcome } : {})
      });
    }
    // Advance across internal events even when a page contains no public frame.
    const lastCheckpoint = page.at(-1)?.checkpoint;
    return {
      frames,
      ...(lastCheckpoint !== undefined
        ? { next_live_checkpoint: encodeCheckpoint(lastCheckpoint) }
        : {}),
      has_more: page.length < readable.length
    };
  }

  // Live checkpoints are opaque strings on the wire; an absent or empty value
  // means "from the beginning", and a malformed value is a caller error.
  private decodeLiveCheckpoint(value: string | undefined): number {
    if (value === undefined || value === '') return 0;
    const decoded = decodeCheckpoint(value);
    if (decoded === undefined) {
      throw new HostError('invalid_request', 'after_live_checkpoint is not a valid checkpoint');
    }
    return decoded;
  }

  async submit(
    peer: string,
    sessionId: string,
    requestId: string,
    prompt: string,
    profileJson: string | undefined,
    attachments: readonly AttachedFile[] = []
  ): Promise<SubmitResult> {
    const work = this.submitInner(peer, sessionId, requestId, prompt, profileJson, attachments);
    this.inflightSubmits.add(work);
    try {
      return await work;
    } finally {
      this.inflightSubmits.delete(work);
    }
  }

  private async submitInner(
    peer: string,
    sessionId: string,
    requestId: string,
    prompt: string,
    profileJson: string | undefined,
    attachments: readonly AttachedFile[]
  ): Promise<SubmitResult> {
    if (!requestId || requestId.length > 128) {
      throw new HostError('invalid_request', 'request_id is required');
    }
    if (!prompt || Buffer.byteLength(prompt, 'utf8') > 64 * 1024) {
      throw new HostError('invalid_request', 'prompt is empty or too large');
    }
    if (unsupportedInteraction(prompt)) {
      throw new HostError(
        'unsupported_capability',
        'typed slash, @reference, or attachment input is unsupported; send plain prompt text'
      );
    }
    if (this.closing) {
      throw new HostError('gateway_unavailable', 'the adapter is shutting down');
    }
    const binding = await this.loadBinding(sessionId);
    if (!binding) throw new HostError('not_found', 'session binding not found');
    const workspace = this.workspaceById(binding.workspace_id);
    if (!this.canContinue(peer, workspace)) {
      throw new HostError('grant_denied', 'workspace does not allow continuing sessions for this peer');
    }
    if (binding.write_peer !== peer) {
      throw new HostError(
        'session_not_exclusive',
        'submit requires a write open by this peer before execution'
      );
    }

    let profile: { profile: PiAgentProfile; digest: string };
    if (profileJson === undefined && binding.profile) {
      profile = {
        profile: binding.profile,
        digest: binding.profile_digest ?? sha256Hex(canonicalJson(binding.profile))
      };
    } else {
      profile = this.parseProfile(profileJson, workspace.id);
    }
    if (binding.profile_digest && profile.digest !== binding.profile_digest) {
      throw new HostError(
        'conflict',
        'submit profile differs from the profile registered for this session'
      );
    }

    const { images, documents } = await loadAttachments(this.config.stateDir, attachments).catch(error => {
      if (error instanceof HostError) throw error;
      throw new HostError('invalid_request', 'Gateway attachment is unavailable');
    });
    const tools = profile.profile.tools ?? this.config.tools;
    if (documents.some(document => 'path' in document) && !tools?.includes('read')) {
      throw new HostError('unsupported_capability', 'Binary or large text attachments require the Pi read tool');
    }
    const effectivePrompt = withAttachmentContext(prompt, documents);
    const beginRequest = {
      request_id: requestId,
      requester: peer,
      session_id: sessionId,
      native_session_id: binding.native_session_id,
      prompt: effectivePrompt,
      ...(attachments.length ? { attachment_manifest: sha256Hex(canonicalJson(attachments)) } : {}),
      profile_digest: profile.digest
    };
    // Deduplicate before touching the lease or spawning Pi: a lost receipt must
    // return the original state without a second execution attempt.
    const existing = await this.journal.lookup(peer, sessionId, requestId);
    if (existing) {
      if (existing.fingerprint !== this.journal.fingerprint(beginRequest)) {
        throw new HostError('conflict', 'request ID was reused with a different fingerprint');
      }
      return this.fromRecord(existing);
    }

    await this.ensureWriteLease(binding);

    const begun = await this.journal.begin(beginRequest);
    if (!begun.created) return this.fromRecord(begun.record);
    let record = await this.updateJournal(begun.record, {
      state: 'running',
      task_id: randomUUID(),
      // The host-session contract defines the attempt id as the request id the
      // Gateway passes to `submit` (wiring doc: request_id = attempt_id). Live
      // frames and cancellation must correlate with that same id; minting a
      // separate local id would orphan every draft and make cancel unmatchable.
      attempt_id: requestId
    });
    const attemptId = record.attempt_id as string;
    if (this.activeAttempts.has(sessionId) || this.managing.has(sessionId)) {
      await this.journal.remove(peer, sessionId, requestId);
      throw new HostError('busy', 'another attempt is already active for this session');
    }
    this.activeAttempts.set(sessionId, attemptId);

    let promptAttempted = false;
    const command = /^\/([^\s]+)/.exec(prompt.trimStart())?.[1];
    const notifications: string[] = [];
    let stopNotifications: (() => void) | undefined;
    try {
      const runtime = await this.ensureRuntime(binding, profile.profile, profile.digest);
      const state = await runtime.state();
      if (state.is_streaming || state.is_compacting) {
        await this.journal.remove(peer, sessionId, requestId);
        throw new HostError('busy', 'Pi is already processing this session');
      }
      const currentBinding = await this.loadBinding(sessionId);
      if (currentBinding?.write_peer !== peer) {
        await this.journal.remove(peer, sessionId, requestId);
        throw new HostError(
          'session_not_exclusive',
          'write ownership changed before this attempt started'
        );
      }

      if (command && !(await runtime.commands?.())?.some((entry) => entry.name === command)) {
        throw new HostError('unsupported_capability', 'Pi does not offer this command in the current session');
      }
      const resolvedPrompt = await resolveReferences(prompt, {
        workspace: workspace.path, sessionDir: this.config.sessionDir,
        nativeSessionId: binding.native_session_id, packageEntry: this.config.piPackageEntry,
        canRead: this.canRead(peer, workspace)
      });
      const before = await runtime.entries();
      const baselineEntryId = before.entries.at(-1)?.id;
      const beforeProjection = projectSession(selectActiveBranch(before.entries, before.leafId), {
        includeUserInput: false,
        publishReasoning: this.config.publishReasoning === true,
        settled: true,
        nativeIndex: nativeIndexMap(before.entries)
      });
      // Persist the resume point before prompting so a crash-time lookup can read
      // the session up to the last published native position without re-running.
      const baselineCursor = beforeProjection.events.at(-1)?.native_position ?? 0;
      record = await this.updateJournal(record, {
        ...(baselineEntryId ? { baseline_entry_id: baselineEntryId } : {}),
        cursor: baselineCursor
      });
      const settleBaseline = runtime.settlementCount();
      this.attemptSettleBaselines.set(sessionId, settleBaseline);
      let notificationFailed = false;
      if (command) {
        stopNotifications = runtime.onEvent((event) => {
          if (event.type !== 'extension_ui_request' || event.method !== 'notify') return;
          if (event.notifyType === 'error') notificationFailed = true;
          if (typeof event.message === 'string' && notifications.length < 16) {
            notifications.push(boundedText(event.message.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ''), 1024));
          }
        });
      }
      const settledPromise = runtime.waitForSettled(60_000, settleBaseline);
      settledPromise.catch(() => undefined);
      promptAttempted = true;
      const accepted = await runtime.prompt(
        command ? resolvedPrompt.trimStart() : withAttachmentContext(resolvedPrompt, documents), images);
      if (accepted.disposition === 'handled') {
        if (!command) {
          const unknown = await this.updateJournal(record, { state: 'outcome_unknown' });
          return this.fromRecord(unknown);
        }
        const commandResult: ProjectedEvent = {
          native_entry_id: attemptId + ':command',
          native_position: baselineCursor + 1,
          event: { type: 'agent_output', text: notifications.filter(Boolean).join('\n') || 'Pi handled /' + command }
        };
        const state = notificationFailed ? 'failed' : 'completed';
        const updated = await this.updateJournal(record, { state, command_result: commandResult });
        await this.outbox.markTerminal(attemptId, state);
        return this.fromRecord(updated);
      }
      const settled = await settledPromise;

      const after = await runtime.entries();
      const afterProjection = projectSession(selectActiveBranch(after.entries, after.leafId), {
        includeUserInput: false,
        publishReasoning: this.config.publishReasoning === true,
        settled: true,
        nativeIndex: nativeIndexMap(after.entries)
      });
      // Diff by native entry identity: Pi can rewrite indices during compaction
      // or branching, so positional comparison would lose the new turn.
      const beforeIds = new Set(beforeProjection.events.map((event) => event.native_entry_id));
      const freshEvents = afterProjection.events.filter(
        (event) => !beforeIds.has(event.native_entry_id)
      );
      await this.rememberDetails(sessionId, freshEvents);
      const cursor = afterProjection.events.at(-1)?.native_position ?? 0;
      for (const event of freshEvents) {
        const outbox = await this.outbox.load(attemptId);
        const position = this.outbox.nextPosition(outbox);
        const pending = {
          position,
          ingress_id: this.outbox.ingressId(attemptId, position),
          event: event.event,
          ...(event.detail ? { detail: event.detail } : {})
        };
        const fresh = await this.outbox.reserve(attemptId);
        if (!fresh) {
          const previous = await this.outbox.load(attemptId);
          if (previous?.pending) await this.outbox.acknowledge(attemptId, previous.pending);
        }
        await this.outbox.stage(attemptId, pending);
        await this.outbox.acknowledge(attemptId, pending);
      }

      const branchAfter = selectActiveBranch(after.entries, after.leafId);
      let lastUserIndex = -1;
      for (let index = 0; index < branchAfter.length; index += 1) {
        if (branchAfter[index]?.message?.role === 'user') lastUserIndex = index;
      }
      const final =
        lastUserIndex >= 0
          ? [...branchAfter.slice(lastUserIndex + 1)]
              .reverse()
              .find((entry) => entry.message?.role === 'assistant')
          : undefined;
      const outcome: AttemptOutcome =
        settled.aborted === true || final?.message?.stopReason === 'aborted'
          ? 'cancelled'
          : afterProjection.fatal || !final
            ? 'outcome_unknown'
            : terminalOutcome(
                false,
                final.message?.stopReason,
                final.message?.stopReason === 'error'
              );
      const updated = await this.updateJournal(record, { state: mapOutcome(outcome), cursor });
      await this.outbox.markTerminal(attemptId, mapOutcome(outcome) as OutboxTerminal);
      return {
        task_id: updated.task_id as string,
        attempt_id: attemptId,
        state: updated.state,
        cursor,
        events: stripDetails(freshEvents),
        gaps: afterProjection.gaps,
        outcome
      };
    } catch (error) {
      const host = asHostError(error);
      if (
        !promptAttempted ||
        host.code === 'busy' ||
        host.code === 'not_accepted' ||
        host.code === 'invalid_request' ||
        host.code === 'invalid_profile' ||
        host.code === 'unsupported_capability'
      ) {
        // Pi never started a run, so the request ID stays retryable.
        await this.journal.remove(peer, sessionId, requestId).catch(() => undefined);
        throw host;
      }
      const updated = await this.updateJournal(record, { state: 'outcome_unknown' });
      if (updated.state === 'outcome_unknown') {
        throw new HostError('outcome_unknown', 'Pi may have received the prompt; refusing to resubmit');
      }
      throw host;
    } finally {
      stopNotifications?.();
      if (this.activeAttempts.get(sessionId) === attemptId) {
        this.activeAttempts.delete(sessionId);
        this.attemptSettleBaselines.delete(sessionId);
      }
    }
  }

  async cancel(
    peer: string,
    sessionId: string,
    attemptId: string,
    requestId: string
  ): Promise<CancelResult> {
    const binding = await this.loadBinding(sessionId);
    if (!binding) throw new HostError('not_found', 'session binding not found');
    const workspace = this.workspaceById(binding.workspace_id);
    if (!this.canContinue(peer, workspace)) {
      throw new HostError('grant_denied', 'workspace does not allow continuing sessions for this peer');
    }
    const runtime = this.runtimes.get(sessionId);
    if (!runtime) {
      throw new HostError(
        'unsupported_capability',
        'the Pi runtime is not held by this process; cancellation after restart is unsupported'
      );
    }
    await this.lease.assertOwned(sessionId, this.owner);
    const record = await this.journal.lookup(peer, sessionId, requestId);
    if (!record || record.attempt_id !== attemptId || record.state !== 'running') {
      throw new HostError('conflict', 'cancellation does not match an active running request');
    }
    if (this.activeAttempts.get(sessionId) !== attemptId) {
      throw new HostError('conflict', 'the target attempt is no longer the active run');
    }
    // Capture the settlement baseline before checking state. If the run settles
    // between the state check and waiter registration, the waiter sees the new
    // count and resolves immediately instead of waiting out the 30 s timeout.
    const baseline = this.attemptSettleBaselines.get(sessionId) ?? 0;
    const state = await runtime.state();
    if (!state.is_streaming) {
      const last = runtime.lastSettled();
      if (last?.aborted === true) {
        const updated = await this.updateJournal(record, { state: 'cancelled' });
        if (updated.state !== 'cancelled') {
          throw new HostError('conflict', 'the request had already settled with a different outcome');
        }
        return {
          cancelled: true,
          evidence: { agent_settled_aborted: true, attempt_id: attemptId }
        };
      }
      throw new HostError('conflict', 'the target run is no longer streaming');
    }
    if (this.activeAttempts.get(sessionId) !== attemptId || this.runtimes.get(sessionId) !== runtime ||
        runtime.settlementCount() !== baseline) {
      throw new HostError('conflict', 'the active run changed while checking cancellation');
    }
    const settledPromise = runtime.waitForSettled(30_000, baseline);
    settledPromise.catch(() => undefined);
    try {
      await runtime.abort();
      const settled = await settledPromise;
      if (settled.aborted !== true) {
        const updated = await this.updateJournal(record, { state: 'outcome_unknown' });
        if (updated.state !== 'outcome_unknown') {
          throw new HostError('conflict', 'the request settled before cancellation evidence arrived');
        }
        throw new HostError('outcome_unknown', 'abort returned without aborted settlement evidence');
      }
      const updated = await this.updateJournal(record, { state: 'cancelled' });
      if (updated.state !== 'cancelled') {
        throw new HostError('conflict', 'the request had already settled with a different outcome');
      }
      return {
        cancelled: true,
        evidence: { agent_settled_aborted: true, attempt_id: attemptId }
      };
    } catch (error) {
      if (error instanceof HostError && error.code === 'conflict') throw error;
      if (error instanceof HostError && error.code === 'outcome_unknown') throw error;
      const updated = await this.updateJournal(record, { state: 'outcome_unknown' }).catch(
        () => undefined
      );
      if (updated && updated.state !== 'outcome_unknown') {
        throw new HostError('conflict', 'the request settled before abort evidence arrived');
      }
      throw new HostError('unsupported_capability', 'Pi abort evidence is unavailable');
    } finally {
      if (this.activeAttempts.get(sessionId) === attemptId) {
        this.activeAttempts.delete(sessionId);
        this.attemptSettleBaselines.delete(sessionId);
      }
    }
  }

  async detail(peer: string, reference: string, expectedDigest?: string): Promise<DetailResult> {
    if (!/^sha256\/[a-f0-9]{64}$/.test(reference)) {
      throw new HostError('invalid_request', 'detail reference must be sha256/<hex>');
    }
    const record = await readJson<DetailRecord>(this.detailPath(reference));
    if (!record) throw new HostError('not_found', 'detail is not available');
    const owners = record.session_ids ?? (record.session_id ? [record.session_id] : []);
    let authorized = false;
    for (const owner of owners) {
      try {
        await this.requireBinding(peer, owner);
        authorized = true;
        break;
      } catch {
        // Try the next owning session; a detail can be shared by many sessions.
      }
    }
    if (!authorized) throw new HostError('grant_denied', 'peer cannot read this detail');
    const digest = sha256Hex(record.content);
    if (`sha256/${digest}` !== reference || (expectedDigest && digest !== expectedDigest)) {
      throw new HostError('gateway_unavailable', 'detail digest verification failed');
    }
    return { reference, content: record.content, digest };
  }

  async lookup(peer: string, sessionId: string, requestId: string): Promise<RequestRecord | null> {
    await this.requireBinding(peer, sessionId);
    return (await this.journal.lookup(peer, sessionId, requestId)) ?? null;
  }

  async recover(replay?: ReplaySink): Promise<RecoveryReport> {
    if (this.recovering) return this.recovering;
    const sink = replay ?? new LocalReplayLog(join(this.config.stateDir, 'replay'));
    const work = this.recoverInner(sink);
    this.recovering = work;
    try {
      return await work;
    } finally {
      this.recovering = undefined;
    }
  }

  private async recoverInner(sink: ReplaySink): Promise<RecoveryReport> {
    const report = emptyRecoveryReport();
    const records = await this.journal.list();
    report.scanned = records.length;
    for (const record of records) {
      const entry: RecoveryRecord = {
        request_id: record.request_id,
        requester: record.requester,
        session_id: record.session_id,
        ...(record.attempt_id ? { attempt_id: record.attempt_id } : {}),
        previous_state: record.state,
        state: record.state,
        receipt: 'skipped',
        replayed_ingress_ids: [],
        duplicated_ingress_ids: []
      };
      try {
        if (record.attempt_id && this.activeAttempts.get(record.session_id) === record.attempt_id) {
          entry.receipt = 'active';
          entry.note = 'attempt is still active in this process';
          report.records.push(entry);
          continue;
        }
        await this.replayOutbox(record, sink, entry, report);
        if (isTerminalRequestState(record.state)) {
          report.terminal_skipped += 1;
          report.records.push(entry);
          continue;
        }
        const inspection = await this.inspectJournalRecord(record);
        entry.receipt = inspection.receipt;
        if (inspection.note) entry.note = inspection.note;
        const target = mapOutcome(inspection.outcome ?? 'outcome_unknown');
        const updated = await this.updateJournal(record, { state: target });
        entry.state = updated.state;
        if (updated.state === target) {
          if (record.attempt_id) {
            await this.outbox.markTerminal(record.attempt_id, target as OutboxTerminal);
          }
        } else {
          entry.note = 'journal state changed during recovery; terminal state kept';
        }
        if (inspection.outcome) entry.outcome = inspection.outcome;
        report.resolved += 1;
        if (updated.state === 'outcome_unknown') report.outcome_unknown += 1;
      } catch (error) {
        entry.note = error instanceof Error ? error.message : 'recovery failed';
      }
      report.records.push(entry);
    }
    return report;
  }

  /**
   * Deliver staged outbox events to an idempotent sink and advance the outbox.
   * A failed delivery keeps the pending event for the next recovery pass.
   */
  private async replayOutbox(
    record: RequestRecord,
    sink: ReplaySink,
    entry: RecoveryRecord,
    report: RecoveryReport
  ): Promise<void> {
    if (!record.attempt_id) return;
    for (let guard = 0; guard < 128; guard += 1) {
      const outbox = await this.outbox.load(record.attempt_id);
      const pending = outbox.pending;
      if (!pending) return;
      const replay: ReplayEntry = {
        ingress_id: pending.ingress_id,
        attempt_id: record.attempt_id,
        request_id: record.request_id,
        requester: record.requester,
        session_id: record.session_id,
        native_session_id: record.native_session_id,
        event: pending.event,
        ...(pending.detail ? { detail: pending.detail } : {}),
        ...(pending.gap ? { gap: pending.gap } : {})
      };
      let disposition: 'delivered' | 'duplicated';
      try {
        disposition = await sink.replay(replay);
      } catch {
        report.replay_failures += 1;
        entry.note = 'replay sink did not accept the pending ingress event';
        return;
      }
      if (disposition === 'delivered') {
        report.replayed += 1;
        entry.replayed_ingress_ids.push(pending.ingress_id);
      } else {
        report.duplicated += 1;
        entry.duplicated_ingress_ids.push(pending.ingress_id);
      }
      await this.outbox.acknowledge(record.attempt_id, pending);
    }
  }

  private async inspectJournalRecord(record: RequestRecord): Promise<{
    receipt: RecoveryRecord['receipt'];
    outcome?: AttemptOutcome;
    note?: string;
  }> {
    const binding = await this.loadBinding(record.session_id);
    if (!binding) return { receipt: 'unavailable', note: 'session binding is missing' };
    let file;
    try {
      file = await readSessionFile(binding.session_file);
    } catch {
      return { receipt: 'unavailable', note: 'native session file is unreadable' };
    }
    if (
      file.header.id !== binding.native_session_id ||
      binding.native_session_id !== record.native_session_id
    ) {
      return { receipt: 'unavailable', note: 'native session identity does not match the binding' };
    }
    if (!samePath(file.header.cwd, binding.workspace_path)) {
      return { receipt: 'unavailable', note: 'native session moved outside its workspace' };
    }
    const inspection = inspectReceipt(
      selectActiveBranch(file.entries),
      record.prompt,
      record.baseline_entry_id
    );
    if (inspection.receipt === 'absent') return { receipt: 'absent' };
    if (!inspection.terminal) return { receipt: 'unsettled' };
    return {
      receipt: 'proven',
      outcome: inspection.outcome ?? 'outcome_unknown'
    };
  }

  private async releaseLease(sessionId: string): Promise<void> {
    if (!this.leasedSessions.delete(sessionId)) return;
    await this.lease.release(sessionId, this.owner).catch(() => undefined);
  }

  async close(): Promise<void> {
    this.closing = true;
    const closeRuntimes = async () => {
      for (const [sessionId, runtime] of this.runtimes) {
        this.unsubscribers.get(sessionId)?.();
        await runtime.close().catch(() => undefined);
      }
      this.runtimes.clear();
      this.unsubscribers.clear();
      this.exitUnsubscribers.clear();
      this.runtimeProfiles.clear();
      this.windows.clear();
      this.historyCache.clear();
    };
    await closeRuntimes();
    for (const sessionId of [...this.leasedSessions]) {
      await this.releaseLease(sessionId);
    }
    this.leasedSessions.clear();
    if (this.inflightSubmits.size > 0) {
      // Closing a runtime rejects any pending settlement wait, so in-flight
      // submits settle into outcome_unknown before close returns.
      await Promise.allSettled([...this.inflightSubmits]);
      await closeRuntimes();
    }
  }

  private async ensureWriteLease(binding: Binding): Promise<void> {
    const sessionId = binding.session_id;
    await this.lease.assertOwned(sessionId, this.owner).catch(async () => {
      const adopt = binding.attestation;
      if (!adopt) {
        throw new HostError(
          'session_not_exclusive',
          'submit requires an adapter-owned lease or a recorded write open'
        );
      }
      await this.lease.acquire(sessionId, this.owner, adopt, this.config.leaseTtlMs);
      this.leasedSessions.add(sessionId);
    });
  }

  private async ensureRuntime(
    binding: Binding,
    profile: PiAgentProfile,
    digest?: string
  ): Promise<PiRuntime> {
    if (this.closing) {
      throw new HostError('gateway_unavailable', 'the adapter is shutting down');
    }
    const existing = this.runtimes.get(binding.session_id);
    if (existing) {
      const known = this.runtimeProfiles.get(binding.session_id);
      if (digest && known && digest !== known) {
        throw new HostError(
          'conflict',
          'the open Pi runtime was started with a different profile'
        );
      }
      return existing;
    }
    const pending = this.runtimeOpens.get(binding.session_id);
    if (pending) return pending;
    const opening = (async () => {
      const file = await readSessionFile(binding.session_file);
      if (file.header.id !== binding.native_session_id) {
        throw new HostError('conflict', 'session file identity no longer matches the binding');
      }
      if (!samePath(file.header.cwd, binding.workspace_path)) {
        throw new HostError('grant_denied', 'session file moved outside its workspace');
      }
      const opened = await this.openRuntime({
        workspace: binding.workspace_path,
        sessionFile: binding.session_file,
        profile
      });
      const state = await opened.runtime.state();
      if (state.session_id !== binding.native_session_id) {
        await opened.runtime.close().catch(() => undefined);
        throw new HostError('conflict', 'the opened Pi session does not match the binding');
      }
      this.registerRuntime(opened.sessionId, opened.runtime, digest);
      return opened.runtime;
    })().finally(() => {
      this.runtimeOpens.delete(binding.session_id);
    });
    this.runtimeOpens.set(binding.session_id, opening);
    return opening;
  }

  private async openRuntime(options: {
    workspace: string;
    nativeSessionId?: string;
    sessionFile?: string;
    profile: PiAgentProfile;
  }): Promise<{ runtime: PiRuntime; sessionId: string }> {
    const configuredTools = this.config.tools;
    let tools: string[] | undefined;
    if (options.profile.tools) {
      if (configuredTools && configuredTools.length === 0) {
        throw new HostError('unsupported_capability', 'the operator tool policy denies all tools');
      }
      if (configuredTools) {
        const allowed = new Set(configuredTools);
        const denied = options.profile.tools.filter((tool) => !allowed.has(tool));
        if (denied.length > 0) {
          throw new HostError(
            'unsupported_capability',
            `profile tools exceed the operator allowlist: ${denied.join(', ')}`
          );
        }
      }
      tools = options.profile.tools;
    } else if (configuredTools && configuredTools.length > 0) {
      tools = configuredTools;
    }
    const open: OpenRuntimeOptions = {
      piCli: this.config.piCli,
      ...(this.config.extensionPaths ? { extensionPaths: this.config.extensionPaths } : {}),
      workspace: options.workspace,
      agentDir: this.config.agentDir,
      sessionDir: this.config.sessionDir,
      ...(options.nativeSessionId ? { nativeSessionId: options.nativeSessionId } : {}),
      ...(options.sessionFile ? { sessionFile: options.sessionFile } : {}),
      ...(options.profile.model?.provider && options.profile.model.id
        ? { provider: options.profile.model.provider, model: options.profile.model.id }
        : this.config.provider && this.config.model
          ? { provider: this.config.provider, model: this.config.model }
          : {}),
      ...(options.profile.thinking
        ? { thinking: options.profile.thinking }
        : this.config.thinking
          ? { thinking: this.config.thinking }
          : {}),
      ...(tools ? { tools } : {})
    };
    const runtime = await this.factory(open);
    if (this.closing) {
      await runtime.close().catch(() => undefined);
      throw new HostError('gateway_unavailable', 'the adapter is shutting down');
    }
    const state = await runtime.state();
    const sessionId = this.localSessionId(
      this.workspaceIdForPath(options.workspace),
      state.session_id
    );
    return { runtime, sessionId };
  }

  private registerRuntime(
    sessionId: string,
    runtime: PiRuntime,
    profileDigest?: string
  ): void {
    this.runtimes.set(sessionId, runtime);
    this.liveHints.set(sessionId, []);
    this.liveFrames.set(sessionId, []);
    if (profileDigest) this.runtimeProfiles.set(sessionId, profileDigest);
    const dialogs = new PiDialogs();
    this.dialogs.set(runtime, dialogs);
    const unsubscribe = runtime.onEvent((record) => {
      if (this.runtimes.get(sessionId) !== runtime) return;
      dialogs.capture(record, this.activeAttempts.get(sessionId));
      this.windows.get(sessionId)?.push(record, this.config.publishReasoning === true);
      const event = projectLive(record);
      if (!event) return;
      const buffer = this.liveHints.get(sessionId) ?? [];
      buffer.push(event);
      if (buffer.length > 512) buffer.splice(0, buffer.length - 512);
      this.liveHints.set(sessionId, buffer);
      // Ephemeral frames are kept in memory only: they never touch the journal,
      // the outbox, or any durable cursor, so losing them cannot fail a turn.
      // A replacement Pi child must advance past the old child's checkpoints.
      const checkpoint = ++this.liveSequence;
      const frames = this.liveFrames.get(sessionId) ?? [];
      frames.push({
        checkpoint,
        attempt_id: this.activeAttempts.get(sessionId) ?? '',
        event
      });
      if (frames.length > 2048) frames.splice(0, frames.length - 2048);
      this.liveFrames.set(sessionId, frames);
    });
    this.unsubscribers.set(sessionId, unsubscribe);
    const offExit = runtime.onExit(() => {
      // A crashed child leaves the runtime map unusable; drop it so the next
      // submit spawns a fresh Pi and reads the durable session file.
      this.removeRuntime(runtime);
    });
    this.exitUnsubscribers.set(sessionId, offExit);
  }

  private removeRuntime(runtime: PiRuntime): void {
    for (const [sessionId, candidate] of this.runtimes) {
      if (candidate !== runtime) continue;
      this.unsubscribers.get(sessionId)?.();
      this.unsubscribers.delete(sessionId);
      this.exitUnsubscribers.get(sessionId)?.();
      this.exitUnsubscribers.delete(sessionId);
      this.runtimes.delete(sessionId);
      this.runtimeProfiles.delete(sessionId);
      this.liveHints.delete(sessionId);
      this.liveFrames.delete(sessionId);
      this.windows.delete(sessionId);
    }
  }

  private workspaceIdForPath(path: string): string {
    const workspace = this.config.workspaces.find((item) => samePath(item.path, path));
    if (!workspace) throw new HostError('grant_denied', 'workspace is not registered');
    return workspace.id;
  }

  private parseProfile(input: string | undefined, workspaceId: string): { profile: PiAgentProfile; digest: string } {
    if (input !== undefined) {
      let value: unknown;
      try {
        value = JSON.parse(input);
      } catch {
        throw new HostError('invalid_profile', 'profile_json is not valid JSON');
      }
      return validateProfile(value, workspaceId);
    }
    const fallback: PiAgentProfile = {
      schema: 'rovewire.agent-profile.v1',
      workspace_id: workspaceId,
      approval_policy: 'never',
      streaming: 'final_only',
      mcp: 'disabled'
    };
    return validateProfile(fallback, workspaceId);
  }

  private localSessionId(workspaceId: string, nativeSessionId: string): string {
    return `pi-${createHash('sha256')
      .update(`${workspaceId}\n${nativeSessionId}`)
      .digest('hex')
      .slice(0, 32)}`;
  }

  private async resolveWorkspace(
    peer: string,
    request: OpenRequest,
    mode: 'read' | 'continue'
  ): Promise<WorkspaceConfig> {
    if (request.workspace_id !== undefined) {
      const workspace = this.workspaceById(request.workspace_id);
      if (!this.modePermits(peer, workspace, mode)) {
        throw new HostError(
          'grant_denied',
          mode === 'continue'
            ? 'workspace does not allow continuing sessions for this peer'
            : 'workspace is not readable'
        );
      }
      return workspace;
    }
    const allowed = this.config.workspaces.filter((workspace) =>
      this.modePermits(peer, workspace, mode)
    );
    if (allowed.length === 0) {
      throw new HostError('grant_denied', 'peer has no workspace grant for this open mode');
    }
    for (const workspace of allowed) {
      try {
        const sessionPath = await findSessionPath(
          request.native_session_id,
          workspace.path,
          this.config.sessionDir,
          this.config.piPackageEntry
        );
        await readSessionFile(sessionPath);
        return workspace;
      } catch (error) {
        if (error instanceof HostError && error.code === 'not_found') continue;
        throw error;
      }
    }
    throw new HostError('not_found', 'session is not present in any readable workspace');
  }

  private modePermits(
    peer: string,
    workspace: WorkspaceConfig,
    mode: 'read' | 'continue'
  ): boolean {
    return mode === 'continue' ? this.canContinue(peer, workspace) : this.canRead(peer, workspace);
  }

  private mintImportToken(sessionId: string, position: number, startedAt: string): string {
    const started = Date.parse(startedAt);
    const deadline = (Number.isFinite(started) ? started : Date.now()) + IMPORT_MAX_PARTIAL_MS;
    const token: ImportToken = {
      v: IMPORT_TOKEN_VERSION,
      binding_id: sessionId,
      position,
      deadline
    };
    return Buffer.from(JSON.stringify(token), 'utf8').toString('base64url');
  }

  private parseImportToken(sessionId: string, token: string, importedThrough: number): number {
    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
    } catch {
      throw new HostError('invalid_request', 'import_after is not a valid resume token');
    }
    if (!parsed || typeof parsed !== 'object') {
      throw new HostError('invalid_request', 'import_after is not a valid resume token');
    }
    const value = parsed as Record<string, unknown>;
    if (
      value.v !== IMPORT_TOKEN_VERSION ||
      typeof value.binding_id !== 'string' ||
      typeof value.position !== 'number' ||
      typeof value.deadline !== 'number'
    ) {
      throw new HostError('invalid_request', 'import_after is not a valid resume token');
    }
    if (value.binding_id !== sessionId) {
      throw new HostError('invalid_request', 'import_after belongs to another binding');
    }
    if (!Number.isInteger(value.position) || value.position < 0) {
      throw new HostError('invalid_request', 'import_after position is invalid');
    }
    if (value.position < importedThrough || Date.now() > value.deadline) {
      throw new HostError('stale_cursor', 'import_after has regressed or its import window elapsed');
    }
    return value.position;
  }

  private createdNativeId(peer: string, workspaceId: string, requestId: string): string {
    const hash = createHash('sha256')
      .update(`${peer}\n${workspaceId}\n${requestId}`)
      .digest('hex')
      .slice(0, 24);
    return `rovewire-${hash}`;
  }

  private bindingPath(sessionId: string): string {
    return join(this.config.stateDir, 'bindings', `${safeLabel(sessionId)}.json`);
  }

  private async loadBinding(sessionId: string): Promise<Binding | undefined> {
    return readJson<Binding>(this.bindingPath(sessionId));
  }

  private async saveBinding(binding: Binding): Promise<void> {
    await ensureDir(join(this.config.stateDir, 'bindings'));
    await atomicWrite(this.bindingPath(binding.session_id), JSON.stringify(binding));
  }

  private async requireBinding(peer: string, sessionId: string): Promise<Binding> {
    const binding = await this.loadBinding(sessionId);
    if (!binding) throw new HostError('not_found', 'session binding not found');
    const workspace = this.requireWorkspace(peer, binding.workspace_id);
    if (!this.canRead(peer, workspace)) throw new HostError('grant_denied', 'workspace is not readable');
    return binding;
  }

  private workspaceById(workspaceId: string): WorkspaceConfig {
    const workspace = this.config.workspaces.find((item) => item.id === workspaceId);
    if (!workspace) throw new HostError('not_found', 'workspace is not registered');
    return workspace;
  }

  private requireWorkspace(peer: string, workspaceId: string): WorkspaceConfig {
    const workspace = this.workspaceById(workspaceId);
    if (!this.canRead(peer, workspace)) throw new HostError('grant_denied', 'workspace is not readable');
    return workspace;
  }

  private canRead(peer: string, workspace: WorkspaceConfig): boolean {
    return workspace.read_peers === '*' || workspace.read_peers.includes(peer);
  }

  private canContinue(peer: string, workspace: WorkspaceConfig): boolean {
    return workspace.continue_peers === '*' || workspace.continue_peers.includes(peer);
  }

  private canCreate(peer: string, workspace: WorkspaceConfig): boolean {
    return workspace.create_peers === '*' || workspace.create_peers.includes(peer);
  }

  private detailPath(reference: string): string {
    return join(this.config.stateDir, 'details', `${reference.slice('sha256/'.length)}.json`);
  }

  private async rememberDetails(sessionId: string, events: readonly ProjectedEvent[]): Promise<void> {
    for (const event of events) {
      if (!event.detail) continue;
      const path = this.detailPath(event.detail.reference);
      const digest = event.detail.reference.slice('sha256/'.length);
      if (sha256Hex(event.detail.content) !== digest) {
        throw new HostError('gateway_unavailable', 'projected detail digest is invalid');
      }
      const existing = await readJson<DetailRecord>(path);
      const owners = new Set<string>(
        existing?.session_ids ?? (existing?.session_id ? [existing.session_id] : [])
      );
      owners.add(sessionId);
      const record: DetailRecord = {
        session_ids: [...owners],
        content: event.detail.content,
        digest
      };
      await atomicWrite(path, JSON.stringify(record));
    }
  }

  private async updateJournal(
    record: RequestRecord,
    patch: Partial<RequestRecord>
  ): Promise<RequestRecord> {
    const key = `${record.requester}\n${record.session_id}\n${record.request_id}`;
    const previous = this.journalTails.get(key) ?? Promise.resolve();
    const next = previous.then(() => this.journal.update(record, patch));
    const tail = next.then(
      () => undefined,
      () => undefined
    );
    this.journalTails.set(key, tail);
    void tail.then(() => {
      if (this.journalTails.get(key) === tail) this.journalTails.delete(key);
    });
    return next;
  }

  private fromRecord(record: RequestRecord): SubmitResult {
    const outcome =
      record.state === 'completed' ||
      record.state === 'failed' ||
      record.state === 'cancelled' ||
      record.state === 'outcome_unknown'
        ? (record.state as AttemptOutcome)
        : undefined;
    return {
      task_id: record.task_id ?? '',
      attempt_id: record.attempt_id ?? '',
      state: record.state,
      cursor: record.cursor ?? 0,
      events: record.command_result ? [record.command_result] : [],
      gaps: [],
      ...(outcome ? { outcome } : {})
    };
  }

  private now(): Date {
    return this.config.now?.() ?? new Date();
  }
}

type OutboxTerminal = NonNullable<OutboxState['terminal']>;

function stripDetails(events: ProjectedEvent[]): ProjectedEvent[] {
  return events.map(({ detail: _detail, ...event }) => event);
}

/**
 * Take the next import page from the remaining events, honouring both the entry
 * count cap and the serialized byte cap. `limit <= 0` yields an empty page so a
 * caller can discover the native remainder without importing it.
 */
function pageForImport(events: readonly ProjectedEvent[], limit: number): ProjectedEvent[] {
  if (limit <= 0) return [];
  const page: ProjectedEvent[] = [];
  let bytes = 0;
  for (const event of events) {
    if (page.length >= limit) break;
    const size = Buffer.byteLength(JSON.stringify(event), 'utf8');
    if (page.length > 0 && bytes + size > IMPORT_MAX_BYTES) break;
    bytes += size;
    page.push(event);
  }
  return page;
}

function mapOutcome(outcome: AttemptOutcome): RequestRecord['state'] {
  switch (outcome) {
    case 'completed':
      return 'completed';
    case 'failed':
      return 'failed';
    case 'cancelled':
      return 'cancelled';
    default:
      return 'outcome_unknown';
  }
}

function unsupportedInteraction(prompt: string): boolean {
  const trimmed = prompt.trimStart();
  if (/^@[A-Za-z0-9_.:/-]+(\s|$)/.test(trimmed)) return true;
  if (/\[attachment[:=]|<attachment\b|\[file:/i.test(prompt)) return true;
  return false;
}

function liveKind(event: LiveEvent): string | undefined {
  switch (event.type) {
    case 'message_delta':
      return 'text_delta';
    case 'thinking_delta':
      return 'thinking_delta';
    case 'tool_started':
      return 'tool_started';
    case 'tool_updated':
      return 'tool_updated';
    case 'tool_finished':
      return 'tool_finished';
    case 'run_started':
      return 'run_started';
    case 'run_finished':
      return 'run_settled';
    default:
      return undefined;
  }
}
