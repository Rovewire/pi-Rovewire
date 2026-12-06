import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute, join, resolve } from 'node:path';
import { canonicalJson, oneLine, safeLabel, sha256Hex } from './canonical.js';
import { HostError, asHostError } from './errors.js';
import { RequestJournal } from './journal.js';
import { SessionLease, type LeaseAttestation } from './lease.js';
import { Outbox, type OutboxState } from './outbox.js';
import { projectLive, projectSession, inferSettled, nativeIndexMap, selectActiveBranch, terminalOutcome } from './projection.js';
import { validateProfile } from './profile.js';
import {
  canonicalWorkspace,
  findSessionPath,
  listSessions,
  readSessionFile,
  samePath,
  sanitizeTitle,
  toSummary
} from './pi/discovery.js';
import { RpcPiRuntime, type OpenRuntimeOptions, type PiRuntime, type RuntimeFactory } from './pi/runtime.js';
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
  create_peers: string[] | '*';
}

export interface PiHostConfig {
  workspaces: WorkspaceConfig[];
  sessionDir: string;
  agentDir: string;
  stateDir: string;
  piCli: string;
  piPackageEntry?: string;
  provider?: string;
  model?: string;
  thinking?: string;
  tools?: string[];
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
}

export interface OpenRequest {
  workspace_id: string;
  native_session_id: string;
  mode?: 'read' | 'write';
  attestation?: LeaseAttestation;
}

export interface OpenResult {
  session_id: string;
  workspace_id: string;
  native_session_id: string;
  created_at: string;
  busy: boolean;
  cursor: number;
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
}

interface DetailRecord {
  session_ids: string[];
  session_id?: string;
  content: string;
  digest: string;
}

export class PiHostService {
  private readonly owner = `pi-rovewire-${process.pid}-${randomUUID()}`;
  private readonly runtimes = new Map<string, PiRuntime>();
  private readonly live = new Map<string, LiveEvent[]>();
  private readonly unsubscribers = new Map<string, () => void>();
  private readonly exitUnsubscribers = new Map<string, () => void>();
  private readonly journal: RequestJournal;
  private readonly lease: SessionLease;
  private readonly outbox: Outbox;
  private readonly factory: RuntimeFactory;
  private readonly activeAttempts = new Map<string, string>();
  private readonly attemptSettleBaselines = new Map<string, number>();
  private readonly inflightSubmits = new Set<Promise<unknown>>();
  private readonly runtimeOpens = new Map<string, Promise<PiRuntime>>();
  private readonly runtimeProfiles = new Map<string, string>();
  private readonly leasedSessions = new Set<string>();
  private readonly createFlights = new Map<
    string,
    { fingerprint: string; promise: Promise<OpenResult> }
  >();
  private closing = false;
  // Journal updates for one request are serialized so submit and cancel cannot
  // race the atomic file replacement.
  private readonly journalTails = new Map<string, Promise<void>>();

  constructor(readonly config: PiHostConfig) {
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

  async open(peer: string, request: OpenRequest): Promise<OpenResult> {
    const mode = request.mode ?? 'read';
    if (mode !== 'read' && mode !== 'write') {
      throw new HostError('invalid_request', 'open mode must be read or write');
    }
    const workspace = this.requireWorkspace(peer, request.workspace_id);
    if (mode === 'write' && !this.canCreate(peer, workspace)) {
      throw new HostError('grant_denied', 'workspace does not allow execution for this peer');
    }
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
    if (!binding) {
      binding = {
        session_id: sessionId,
        workspace_id: workspace.id,
        workspace_path: workspace.path,
        native_session_id: request.native_session_id,
        session_file: sessionPath,
        created_at: this.now().toISOString()
      };
      await this.saveBinding(binding);
    } else if (!samePath(binding.session_file, sessionPath)) {
      binding.session_file = sessionPath;
      await this.saveBinding(binding);
    }
    if (mode === 'write') {
      if (this.activeAttempts.has(sessionId)) {
        throw new HostError('busy', 'a submit is already active for this session');
      }
      const requested = request.attestation;
      if (requested !== undefined && requested !== 'operator_closed') {
        throw new HostError(
          'session_not_exclusive',
          'external write adoption only accepts the operator_closed attestation'
        );
      }
      const attestation =
        requested ?? (binding.attestation === 'adapter_created' ? 'adapter_created' : undefined);
      if (!attestation) {
        throw new HostError(
          'session_not_exclusive',
          'write access to a discovered session requires explicit operator_closed adoption'
        );
      }
      await this.lease.acquire(sessionId, this.owner, attestation, this.config.leaseTtlMs);
      this.leasedSessions.add(sessionId);
      binding.attestation = attestation;
      binding.write_peer = peer;
      await this.saveBinding(binding);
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
    return {
      session_id: sessionId,
      workspace_id: workspace.id,
      native_session_id: request.native_session_id,
      created_at: binding.created_at,
      busy,
      cursor: 0
    };
  }

  async create(peer: string, request: CreateRequest): Promise<OpenResult> {
    if (this.closing) {
      throw new HostError('gateway_unavailable', 'the adapter is shutting down');
    }
    const workspace = this.requireWorkspace(peer, request.workspace_id);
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
    const workspace = this.requireWorkspace(peer, request.workspace_id);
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
        cursor: 0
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
          cursor: 0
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
          created_at: this.now().toISOString()
        };
        await this.saveBinding(binding);
        this.registerRuntime(sessionId, runtime, profile.digest);
        return {
          session_id: sessionId,
          workspace_id: workspace.id,
          native_session_id: nativeId,
          created_at: binding.created_at,
          busy: false,
          cursor: 0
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
    const limit = Math.min(256, Math.max(1, Math.trunc(maxEntries || 64)));
    const latest = projected.events.at(-1)?.native_position ?? 0;
    if (after > latest) {
      throw new HostError('stale_cursor', 'cursor is ahead of the session watermark');
    }
    const remaining = projected.events.filter((event) => event.native_position > after);
    const page = remaining.slice(0, limit);
    // Live deltas are ephemeral UI hints: hand each one out exactly once so a
    // reconnecting reader cannot duplicate streamed fragments. Durable history
    // remains the source of truth and is never derived from this buffer.
    const live = [...(this.live.get(sessionId) ?? [])];
    this.live.delete(sessionId);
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

  async submit(
    peer: string,
    sessionId: string,
    requestId: string,
    prompt: string,
    profileJson: string | undefined
  ): Promise<SubmitResult> {
    const work = this.submitInner(peer, sessionId, requestId, prompt, profileJson);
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
    profileJson: string | undefined
  ): Promise<SubmitResult> {
    if (!requestId || requestId.length > 128) {
      throw new HostError('invalid_request', 'request_id is required');
    }
    if (!prompt || Buffer.byteLength(prompt, 'utf8') > 64 * 1024) {
      throw new HostError('invalid_request', 'prompt is empty or too large');
    }
    if (this.closing) {
      throw new HostError('gateway_unavailable', 'the adapter is shutting down');
    }
    const binding = await this.requireBinding(peer, sessionId);
    const workspace = this.requireWorkspace(peer, binding.workspace_id);
    if (!this.canCreate(peer, workspace)) {
      throw new HostError('grant_denied', 'workspace does not allow execution for this peer');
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

    const beginRequest = {
      request_id: requestId,
      requester: peer,
      session_id: sessionId,
      native_session_id: binding.native_session_id,
      prompt,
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

    const begun = await this.journal.begin(beginRequest);
    if (!begun.created) return this.fromRecord(begun.record);
    const record = await this.updateJournal(begun.record, {
      state: 'running',
      task_id: randomUUID(),
      attempt_id: randomUUID()
    });
    const attemptId = record.attempt_id as string;
    if (this.activeAttempts.has(sessionId)) {
      await this.journal.remove(peer, sessionId, requestId);
      throw new HostError('busy', 'another attempt is already active for this session');
    }
    this.activeAttempts.set(sessionId, attemptId);

    let promptAttempted = false;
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

      const before = await runtime.entries();
      const settleBaseline = runtime.settlementCount();
      this.attemptSettleBaselines.set(sessionId, settleBaseline);
      const settledPromise = runtime.waitForSettled(60_000, settleBaseline);
      settledPromise.catch(() => undefined);
      promptAttempted = true;
      const accepted = await runtime.prompt(prompt);
      if (accepted.disposition === 'handled') {
        const unknown = await this.updateJournal(record, { state: 'outcome_unknown' });
        return this.fromRecord(unknown);
      }
      const settled = await settledPromise;

      const after = await runtime.entries();
      const beforeProjection = projectSession(selectActiveBranch(before.entries, before.leafId), {
        includeUserInput: false,
        publishReasoning: this.config.publishReasoning === true,
        settled: true,
        nativeIndex: nativeIndexMap(before.entries)
      });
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
      const updated = await this.updateJournal(record, { state: mapOutcome(outcome) });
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
    const binding = await this.requireBinding(peer, sessionId);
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
    return { reference, content: record.content };
  }

  async lookup(peer: string, sessionId: string, requestId: string): Promise<RequestRecord | null> {
    await this.requireBinding(peer, sessionId);
    return (await this.journal.lookup(peer, sessionId, requestId)) ?? null;
  }

  async recover(): Promise<void> {
    // A full journal scan is intentionally left to the Gateway/Core recovery
    // path. The adapter never resubmits an accepted prompt; it surfaces the
    // stored outcome_unknown state through lookup.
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
    this.live.set(sessionId, []);
    if (profileDigest) this.runtimeProfiles.set(sessionId, profileDigest);
    const unsubscribe = runtime.onEvent((record) => {
      const event = projectLive(record, Date.now(), {
        publishReasoning: this.config.publishReasoning === true
      });
      if (!event) return;
      const buffer = this.live.get(sessionId) ?? [];
      buffer.push(event);
      if (buffer.length > 512) buffer.splice(0, buffer.length - 512);
      this.live.set(sessionId, buffer);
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
      this.live.delete(sessionId);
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

  private requireWorkspace(peer: string, workspaceId: string): WorkspaceConfig {
    const workspace = this.config.workspaces.find((item) => item.id === workspaceId);
    if (!workspace) throw new HostError('not_found', 'workspace is not registered');
    if (!this.canRead(peer, workspace)) throw new HostError('grant_denied', 'workspace is not readable');
    return workspace;
  }

  private canRead(peer: string, workspace: WorkspaceConfig): boolean {
    return workspace.read_peers === '*' || workspace.read_peers.includes(peer);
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
      cursor: 0,
      events: [],
      gaps: [],
      ...(outcome ? { outcome } : {})
    };
  }

  private now(): Date {
    return this.config.now?.() ?? new Date();
  }
}

type OutboxTerminal = NonNullable<OutboxState['terminal']>;

function stripDetails(events: ProjectedEvent[]): ProjectedEvent[] {  return events.map(({ detail: _detail, ...event }) => event);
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