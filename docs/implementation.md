# Implementation map

This document describes the modules in `src/`, the data flow between them, the
durable state the adapter owns, and the gaps that are known at `0.0.1`.

The reference design is the `dsh2pi` note `docs/design/dsh2pi-pi-host-adapter.md`
in the Rovewire design workspace. It is approved and implemented. This package
implements the Pi connector and its local host operations; the Rust Gateway/Core
host-session path is implemented in Rovewire #253–#257.

## Module responsibilities

| Module | Responsibility | Persists / talks to |
| --- | --- | --- |
| `src/index.ts` | Public package surface. Re-exports the service, client, server, profile validator, projection helpers, persistence primitives, Pi runtime, and protocol/types. | — |
| `src/types.ts` | Shared domain types: Pi profile, catalog summaries, `RovewireEvent`, `ProjectedEvent`, live events, Pi session entries/state, request records. | — |
| `src/protocol.ts` | Local request and response union for `catalog`, `open`, `create`, `read`, `submit`, `cancel`, `detail`, `lookup`, and `status`, plus the `LocalFrame` envelope and the `adapter_lifecycle_v1` constants/types. | — |
| `src/lifecycle.ts` | `GatewayLinkMonitor`: tracks `offline`/`handshaking`/`online`, the `gateway_stopped`/`gateway_recovered` transitions, and the bounded recovered-handshake timeout. It never touches a Pi runtime or the outbox. | — |
| `src/server.ts` | Loopback TCP server. Four-byte big-endian length framing, one request per connection, 256 KiB request and 8 MiB response bounds, 15 s socket timeout, 32-connection cap, constant-time 64-hex token check, lifecycle frame handling, dispatch into `PiHostService`. | TCP `127.0.0.1` by default |
| `src/client.ts` | Loopback client matching the server framing; 90 s default timeout; maps error frames to `HostError`. | TCP |
| `src/host.ts` | Core orchestration. Implements all host operations, independent read/continue/create workspace grants, session bindings, runtime lifecycle, live buffers, detail storage, and outcome mapping. | `stateDir` plus Pi runtime |
| `src/cli.ts` | `pi-rovewire serve` entry point for a Gateway supervisor: parses the supplied serve flags, reads the token file, constructs `PiHostService` and `LocalHostServer`, and closes both on `SIGINT`/`SIGTERM`. It never reads a Gateway config file or `secret_key`, and writes no stdout. | Token file, TCP listener, `stateDir` |
| `src/lease.ts` | Advisory per-session exclusive lease. Published atomically through an exclusive hard link or exclusive create; records owner (including an optional adapter instance ID), PID, attestation, and timestamps. Allows takeover only when the owner matches or the recorded PID is gone; a stale heartbeat with a live PID stays busy. | `stateDir/leases/<sha256(session_id)>.json` |
| `src/journal.ts` | Durable request journal keyed by requester, session, and request ID. Creates the record with an exclusive `wx` open, so concurrent duplicates observe the winner instead of executing twice. Stores a canonical fingerprint and rejects the same request ID with a different fingerprint. | `stateDir/requests/.../<sha256(request_id)>.json` |
| `src/outbox.ts` | Per-attempt outbox primitive. Reserves an attempt, stages one pending event, acknowledges it by matching ingress ID, and stores a terminal outcome. Ingress IDs are `<attempt_id>/<position>`. Terminal outcomes are sticky. | `stateDir/outbox/<attempt_id>.json` |
| `src/recovery.ts` | Adapter-local recovery primitives: journal state classification, read-only receipt inspection from persisted native entries, an idempotent replay sink interface, and the default local replay log keyed by ingress ID. | `stateDir/replay/` through the default sink |
| `src/projection.ts` | Converts Pi session entries into `ProjectedEvent`s and Pi RPC records into ephemeral `LiveEvent`s. Pairs tool calls and results by ID, bounds text, SHA-256-addresses tool details, reports adaptation gaps, and maps terminal evidence. | Reads in-memory entries only |
| `src/profile.ts` | Validates `rovewire.agent-profile.v1`: workspace match, model shape, thinking level allowlist, tool list, MCP disabled, approval `never`, streaming `final_only`, and extensions disabled by default. Returns a canonical digest. | — |
| `src/pi/rpc.ts` | Spawns `pi --mode rpc`, parses LF-delimited JSON, correlates command responses by ID, exposes typed `get_state`, `get_entries`, `prompt`, `abort`, `switch_session`, and `set_session_name`, and waits for `agent_settled`. Applies isolation flags by default. | Pi child process |
| `src/pi/runtime.ts` | `PiRuntime` interface and `RpcPiRuntime` implementation; `RuntimeFactory` injection point used by tests. | Pi child process |
| `src/pi/discovery.ts` | Loads Pi's `SessionManager` from the installed package, lists/finds sessions, parses session JSONL headers and entries, normalizes paths, and sanitizes titles. | Pi package, session files |
| `src/canonical.ts` | Canonical JSON, SHA-256 hex, bounded/one-line text, safe labels, simple ID validation. | — |
| `src/store.ts` | Atomic write (temp file, fsync, rename), directory creation, JSON read, remove helper. | Filesystem |
| `src/errors.ts` | `HostErrorCode` union and `HostError`, plus normalization of unknown errors to `execution_failed`. | — |

## Request flow

The attachment-aware `submit_attached` loopback operation carries a verified
manifest from the Gateway. The connector resolves the files inside the shared
`stateDir/turn-attachments` directory and checks their sizes and SHA-256
digests before submitting. Pi 1.8.0 receives image blocks in
[`prompt.images`](https://docs.pi.dev/latest/rpc-commands#prompt).
The configured model must accept image input to use those blocks.
The connector includes up to 32 KiB of verified UTF-8 file content in the
native prompt. Other files are represented by name and local path and require
the Pi read tool in the effective profile. The adapter
journal fingerprints the manifest so a changed manifest cannot replay the
same request ID as an earlier turn.

1. **catalog** filters configured workspaces by `read_peers`, calls
   `listSessions()` for each, and adds `busy` only when this process holds a
   runtime for that session.
2. **open** verifies the session file through `SessionManager` (with a
   header-scan fallback), the native ID, and `cwd`. Read mode requires the read
   grant, creates a binding if missing, and projects the full history. Write mode
   requires the continue grant instead, acquires the lease, records the write
   peer, and does not return history.
3. **create** requires the create grant, validates the profile, derives a
   deterministic native ID from `(peer, workspace_id, request_id)`, spawns Pi
   with `--session-id`, verifies the returned ID and file, writes the binding
   with `adapter_created` attestation, and acquires the lease. The create grant
   does not imply permission to submit later, and it does not require a read
   grant.
4. **read** re-reads the session file, projects all entries, filters entries
   after the requested native position, returns a bounded page, the live buffer,
   gaps, `has_more`, and `adaptation_complete` (false after a fatal gap).
5. **submit** checks request bounds, binding, workspace, continue grant, profile,
   and an existing journal record before the lease. It then acquires the lease,
   writes the journal entry before calling Pi, single-flights runtime creation,
   rejects while streaming or compacting, waits for `agent_settled`, diffs
   projected events by native entry identity, stages and acknowledges each
   outbox entry, derives the terminal outcome from the last assistant message,
   and updates the journal. A prompt rejected before a run starts stays
   retryable; ambiguous transport failures become `outcome_unknown`.
6. **cancel** requires the continue grant, an owned lease, and an open runtime,
   matches the journal record to the attempt, sends `abort`, and only succeeds
   with `agent_settled.aborted === true`.
7. **detail** validates `sha256/<hex>`, loads the local detail record, checks
   that the peer can read the owning session, and re-verifies the content digest.
8. **lookup** checks the binding and returns the journal record, or no record.
9. **recover** lists the journal, skips attempts active in this process, replays
   any staged outbox event through an idempotent sink, and skips requests that
   are already terminal. For a non-terminal request it loads the binding,
   re-reads the native session file read-only, and looks for an exact user entry
   matching the journal prompt after the recorded baseline entry. A terminal
   assistant entry derives the outcome; absent, unreadable, or unsettled
   evidence becomes `outcome_unknown`. The journal update is sticky at terminal
   states, and no Pi runtime is opened and no prompt is sent.

## Durable state under `stateDir`

| Path | Content | Sensitivity |
| --- | --- | --- |
| `bindings/<safe_session_id>.json` | Workspace, native session ID, session file path, attestation, profile/create fingerprints, timestamps. | Host paths and session identity |
| `leases/<sha256(session_id)>.json` | Owner, PID, attestation, acquired/heartbeat timestamps. | Operational metadata |
| `requests/<sha256(peer + session_id)>/<sha256(request_id)>.json` | Full prompt, fingerprint, state, task/attempt IDs, baseline entry, and the native resume cursor. | **Prompt text is plaintext** |
| `outbox/<attempt_id>.json` | Attempt reservation, last acknowledged position, pending event, terminal outcome. | Event content and tool summaries |
| `replay/<sha256(ingress_id)>.json` | Default local replay sink: one delivered staged event per ingress ID. | Event content and tool details |
| `details/<sha256>.json` | Raw `{arguments, result}` tool detail. | **Raw tool arguments and results** |

The adapter also launches Pi with an explicit agent directory and session
directory. It does not write into Pi's global configuration.

## Known gaps

### Integration and contract

- The local loopback protocol implements the frozen `host_session_v1` subset:
  `describe`, `catalog`, `open` (`read`/`continue`), `create`, `read`,
  `submit`, `live`, `cancel`, `detail`, `lookup`, and the read-only `status`
  diagnostic. It remains a local contract: the Gateway owns the remote transport
  and Hello/capability negotiation, then attaches to this loopback service.
- The local service accepts `adapter_lifecycle_v1` frames
  (`gateway_stopped`/`gateway_recovered`) before the request dispatch. The
  implementation is in `src/lifecycle.ts`; constants and types are exported
  from `src/protocol.ts`. `gateway_stopped` refuses later non-`status`
  requests until a `gateway_recovered` and a successful token handshake. A
  Gateway that never sends lifecycle frames sees the unchanged behavior.
- `describe` returns the stable `instance_id`, an opaque `host_ref`, the
  supported operations, and the frozen constraints (import 64 entries / 1 MiB
  / 15 min, ephemeral `live`, rejctive `busy`, `cancel`, explicit `create_session`).
- `open` returns the frozen binding shape: `binding_id`, `workspace_id`,
  `native_session_id`, `native_head`, `imported_through`, `has_more`,
  `next_import_after?`, `adaptation_complete`, `gaps`, and the first import page
  `entries` (up to 64 entries and 1 MiB, at or below the fixed cut, in ascending
  `native_position`). `imported_through` and `next_import_after` are opaque
  strings. `max_entries: 0` returns no entries while `has_more` still describes
  the native remainder. The write mode is replaced by `continue`; a requester
  cannot assert ownership attestation.
- `read` pages the native history at up to 64 entries and 1 MiB per call and
  returns `next_native_position`, `has_more`, `adaptation_complete`, and `gaps`.
  Import resumes through an opaque, binding-scoped token; a regressing or
  elapsed token is `stale_cursor` and a foreign token is `invalid_request`.
- `live` returns ephemeral frames (`text_delta`, `thinking_delta`, tool and run
  kinds) that never enter the journal, the outbox, or a durable cursor.
  `after_live_checkpoint`, each frame's `native_checkpoint`, and
  `next_live_checkpoint` are opaque strings.
- `detail` returns `{reference, content, digest}`; the reader verifies the
  SHA-256 digest. Internal error codes collapse onto the frozen wire set,
  including `session_busy`, `stale_cursor`, and `outcome_unknown`.
- Core-side binding, idempotent history import, ingress deduplication and the
  canonical cursor are implemented in the Rust Gateway/Core. This package
  re-projects history from the session file on each read and keeps its outbox
  cursor local.
- `lookup` returns `null` for a missing record, matching `src/protocol.ts`.
- `src/cli.ts` is only a supervisor spawn surface. It accepts the documented
  serve arguments and a token file; it does not read a Gateway config file,
  receive `secret_key`, negotiate a readiness frame, or implement a wire
  capability. Its stdout stays empty.

### Recovery and execution

- `PiHostService.recover()` is implemented as an adapter-local startup scan. It
  reads the journal, binding, native session file, and outbox; it replays staged
  events through an idempotent sink; and it skips requests that are already
  terminal. Recovery is operator-triggered: the service does not call it
  automatically in its constructor. There is no periodic reconciliation.
- Recovery proves a receipt only when the active native branch holds a user entry
  whose text exactly equals the journal prompt after the recorded baseline entry.
  An older record without `baseline_entry_id` scans the whole branch and accepts
  the most recent exact match. If Pi normalized, truncated, or replaced the
  prompt, or if compaction removed both the baseline and the entry, recovery
  conservatively reports `outcome_unknown` instead of guessing.
- Recovery derives a terminal outcome only when `inferSettled` accepts the entries
  after that user entry. A proven receipt without terminal evidence is also
  `outcome_unknown`; it is never treated as retryable.
- The default `LocalReplayLog` delivers each ingress ID at most once through an
  exclusive marker under `stateDir/replay`. A Gateway/Core driver can pass its
  own `ReplaySink` to `recover()`; this package's default sink writes a durable
  local file rather than delivering to a remote peer.
- Journal terminal states and outbox terminal outcomes are sticky. A late writer
  cannot replace them, and recovery leaves an already terminal request unchanged
  while still replaying any staged outbox event.
- A crashed Pi child is dropped from the runtime map through its exit hook, so
  the next `submit` spawns a fresh process and re-reads the durable session file.
- A duplicate `submit` with the same request ID returns the stored journal state
  through `fromRecord()`. A terminal record includes its outcome; an
  `accepted`/`running` record returns no outcome. The response does not replay
  the original events (`events: []`, `cursor: 0`).
- A `submit` waits at most 60 seconds for `agent_settled`; longer turns become
  `outcome_unknown` even if Pi is still running. This timeout is hard-coded.
- If Pi reports `disposition: "handled"`, the journal is marked `outcome_unknown`
  because no settlement evidence exists.
- `cancel` only works while this process still holds the runtime. After a
  restart it returns `unsupported_capability`.
- No retry policy exists. `outcome_unknown` is surfaced through `lookup` and is
  never automatically resubmitted.

### Lease and session ownership

- The lease is advisory and scoped to one `stateDir`. It does not lock the Pi
  session file and cannot detect an external Pi process. Pi itself has no session
  lock, so a second Pi process can open the same file.
- The design requires a local host adoption instead of a requester attestation.
  `open` in `continue` mode requires the workspace continue grant, acquires the
  lease, and records `write_peer`; it accepts no requester-supplied ownership
  assertion (a non-`operator_closed` attestation is rejected). `submit` does not
  accept an attestation: it requires that the calling peer already performed the
  continue open and is recorded as `write_peer`, and that the peer still holds
  the workspace continue grant. A read grant alone cannot submit, and a create
  grant does not grant continuation.
- `SessionLease.heartbeat()` exists but is never called. `acquire()` treats a
  lease as busy while the recorded owner PID is alive, even with a stale
  heartbeat, so another adapter cannot take over a live session through expiry.
- The service assumes a single adapter owns a given state directory; it does not
  coordinate across machines or state directories.

### Streaming

- Only final entries are durable. Live deltas and tool progress stay in an
  ephemeral in-memory buffer, have no cursor, are never acknowledged into the
  journal or outbox, and are lost on restart. `live` serves them by checkpoint.
- Token-level durable streaming is rejected by profile validation
  (`streaming` must be `final_only`).
- **Interactive sessions.** `input_candidates` queries Pi for slash command
  names and authorized file/session references. The connector resolves those
  selections before execution, verifies attachments from the Gateway's upload
  channel, and emits transient thinking, text, and tool frames to authorized
  readers. The Gateway gates attached submission until every file verifies.
  The integrated DSH → Gateway → Pi candidate passed all three strict
  [real-chain scenarios](https://github.com/Rovewire/dsh-Rovewire/blob/main/docs/dsh2pi-real-chain-acceptance.md#interactive-session-qualification).
  Browser manual acceptance on a real device and the 0.0.2 release follow
  integration.

### Projection

- Unknown native entry types are fail-closed: only a fixed allowlist of optional
  types (`model_change`, `thinking_level_change`, `usage`, `label`,
  `session_info`, `custom`, `custom_message`, `compaction`, `branch_summary`,
  `context_edit`) is skipped or reported as a host event. Any other non-message
  type stops projection at that entry and reports an
  `unknown required native entry type` gap. There is no capability negotiation
  that could mark a future type optional.
- Unknown message roles also stop projection; they are not treated as optional.
- Only the active branch (leaf plus `parentId` chain) is projected. A malformed
  chain with no parent links collapses to the leaf entry, so callers must supply
  Pi entries that preserve parent links.
- Unknown optional payloads are always skipped. The adapter forwards Pi
  thinking deltas to authorized session readers during execution.
- Step IDs are derived from the user entry ID (`pi-step-<entry>`). There is no
  reviewed canonical `step_id` rule yet.
- System, custom, and custom-message content is never published. Historical
  reasoning projection is controlled by `publishReasoning`.
- Tool summaries are bounded plain text; raw arguments/results exist only in the
  local detail store. Details over 1 MiB are dropped and reported as gaps. A
  repeated `toolCallId` produces one durable tool event. While a run is still
  streaming, an unresolved call stays live-only. A terminal aborted/errored call
  without a result is published at the call position; a call with a result is
  published at the result entry, so a reader whose cursor passed the call still
  receives the terminal status.
- `native_position` is an absolute, 1-based, contiguous emission ordinal for the
  lifetime of one adapter session: projection assigns the next position each time
  it emits an event, so it is neither a per-binding value nor a multiple of an
  index width. It is still not a Core cursor: compaction or a branch switch can
  renumber a later projection of the same session.
- `context_edit` entries are host-only and never rewrite an already-published
  entry. Projection keeps the original message content and emits a
  `pi.context_edit.v1` host event with the target and whether it was omitted or
  replaced; this keeps cursors append-only.
  `bashExecution`, `branchSummary`, and `compactionSummary` messages are skipped
  without stopping history.
- Fatal adaptation gaps (unknown required entry type or unknown message role)
  stop projection and emit one durable `adaptation_gap` event at a stable
  position; `read` then reports `adaptation_complete: false` instead of
  presenting the history as continuous. Lossy gaps (truncated text, oversized
  detail) keep the turn publishable, leave `adaptation_complete` true, and do
  not change the attempt outcome.

### Profile and model handling

- Model IDs are passed to Pi without checking the installed model catalog, even
  though the design expects unsupported models to be rejected before execution.
- Any unknown top-level profile field is rejected as an "unknown required"
  field; there is no way to declare an ignorable optional field.
- `extensions` is rejected unless `validateProfile` is called with
  `allowExtensions: true`, which `PiHostService` never does.

### Transport and security

- A frame's `peer` value is not authenticated. Any holder of the shared token can
  claim another peer label and use that peer's workspace grants.
- The child Pi process inherits the adapter's environment. Credentials are not
  scrubbed, isolated, or managed by the adapter.
- The workspace grant is not a sandbox. With `approval_policy: never`, tools run
  unattended in the host OS.
- The server is plain TCP with a bearer token. There is no TLS, rate limiting, or
  per-peer token.
- The journal stores prompts and the detail store stores raw tool data in
  plaintext under `stateDir`.

### Discovery and portability

- `catalog`, `open`, and `create` require the optional peer
  `@earendil-works/pi-coding-agent` unless `piPackageEntry` points at its
  `dist/index.js`. Without it, discovery fails with `gateway_unavailable`.
- `host.test.ts` skips when the Pi package cannot be resolved. The package is a
  pinned dev dependency, so `npm ci` installs it and CI runs the host and
  contract suites.
- Only Windows has been verified against a real Pi 1.8.0 process. CI covers
  Node 22/24 on Linux for type-check, build, host/contract tests with the Pi
  package installed, and the non-real suites; it does not run the opt-in real
  Pi provider tests.
- `tests/real-pi.test.ts` and `tests/real-host.test.ts` resolve the installed Pi
  package by Node resolution, then the local pnpm store. Set `PI_ROVEWIRE_CLI`
  and `PI_ROVEWIRE_PACKAGE` on a machine with an unusual install location.
- `package-lock.json` is resolved against `registry.npmjs.org`.

### Test coverage

- Covered: persistence (outbox, journal, lease), projection, profile validation,
  host behaviour with a fake runtime, independent read/continue/create grants,
  revocation, unpaired and disabled peers, concurrent-create fingerprints,
  crashed-runtime replacement, isolation flags, live-delta draining, transient
  live events before settlement, busy double-write rejection, cancellation
  evidence and post-restart unsupportedness, private-content exclusion, the
  loopback server/client transport, serve argument parsing and token-file
  validation, loopback CLI start/stop, the spawned bin, adapter recovery
  (completed restart, lost acknowledgement replay, crash before receipt), and
  three opt-in real Pi tests (runtime-level, host-level, and CLI serve smoke).
- Not covered: server restart with a live client, Gateway/DSH integration, a
  Gateway/Core consumer of the replay hook, and macOS execution.
- The real Pi tests use an isolated temp workspace, agent dir, session dir, a
  mock OpenAI provider, `--offline`, and the isolation flags. They are skipped
  unless `PI_ROVEWIRE_REAL=1`.

## Opt-in R2 controls

Configure the matching Gateway bridge and grant `interaction.respond` or `extension.invoke` separately through `ROVEWIRE_R2_CONTROL_GRANTS`. Each entry names an exact `peer`, `host`, `workspace` and `operations` array. Use the advertised Pi host reference. Existing peer continuation and runtime ownership checks still apply.

Read `session.interactions` explicitly on the active binding. Confirm uses a boolean, select uses a choice ID, and input or editor uses text. To dismiss a dialog send `decision="cancel"`. Return the exact `interaction_id` and `revision`. A successful write to `extension_ui_response` means accepted. Only the consuming extension can demonstrate what it received. Changing runtime or attempt invalidates the old handles. Recovery never reconstructs a callback from history.

`extension.invoke` permits only `rovewire.pi.stats` version 1, action `read`, empty object value. It exposes session counters from `get_session_stats` after checking the returned session ID. Cancellation requires a separate request ID on the public wire. The local bridge uses the original attempt as submission key and checks aborted settlement before reporting cancellation.
