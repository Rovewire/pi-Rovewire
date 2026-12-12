# pi-rovewire

`@rovewire-labs/pi-rovewire` is a local host adapter that binds Rovewire session
semantics to [Pi Agent](https://github.com/earendil-works/pi) native sessions. It
discovers existing Pi sessions, opens them by native session ID, projects Pi
transcript entries into Rovewire events, and submits serial turns through Pi's
RPC mode.

**Status: connector `0.0.1`, not published.** The adapter runs as a library, a
loopback TCP service, and a `pi-rovewire serve` process for the Rovewire Gateway
supervisor. It implements the local subset of the reviewed `host_session_v1`
contract and the `adapter_lifecycle_v1` Gateway lifecycle messages. The
Gateway/Core side is implemented in the Rovewire runtime
([#253](https://github.com/Rovewire/Rovewire/pull/253) through
[#257](https://github.com/Rovewire/Rovewire/pull/257)). A WSL-hosted real chain
passed at the recorded run revisions; a current-main rerun and Windows-native
real-stack acceptance remain open, and the package is unpublished. The loopback
protocol in `src/protocol.ts` is still adapter-local, not a
remote Hello contract.

## What works locally

The library implements the following operations over a length-prefixed JSON
loopback protocol:

| Operation | Behaviour |
| --- | --- |
| `catalog` | Lists configured workspaces and Pi sessions discovered through Pi's `SessionManager`. Requires the Pi package (see Requirements). |
| `open` | Resolves a Pi session file by native ID, verifies its `cwd` against the workspace, projects history, and (in `continue` mode) acquires an exclusive session lease. A read grant can open history but cannot submit; `continue` mode requires the workspace continue grant. A requester cannot assert ownership; the adapter records adoption locally. Only the peer recorded by that continue open may submit. |
| `create` | Spawns Pi with a deterministic session ID, verifies the created ID, writes a binding, and acquires the lease. Requires the workspace create grant; it does not imply a continue grant. |
| `read` | Re-projects the session file, pages by native entry position at 64 entries / 1 MiB, and returns `next_native_position`, `has_more`, `adaptation_complete`, and gaps. Never drains live frames. |
| `submit` | Checks the journal before the lease so a lost receipt returns the original state. Requires an existing continue open by the same peer and the workspace continue grant. Single-flights runtime creation, rejects while Pi is streaming or compacting (`session_busy`), waits for `agent_settled`, diffs projected events by native entry identity, stages and acknowledges outbox entries, and reports the resulting state. |
| `cancel` | Sends `abort` and only reports `cancelled` when `agent_settled.aborted === true` is observed for the matching live run. |
| `detail` | Reads a SHA-256 addressed tool detail, authorizes an owning session the peer can read, and re-verifies its digest. `read`/`submit` return only `detail_ref`, never inline raw tool data. |
| `lookup` | Returns the stored request-journal record without re-executing the prompt. |
| `status` | Read-only diagnostics: the Gateway link state (`offline` / `handshaking` / `online`) and Pi runtime availability (`available` / `unavailable`). Works while the link is offline. |

The local service also implements the `adapter_lifecycle_v1` Gateway-to-adapter
messages (constants and types exported from `src/protocol.ts`). A
`gateway_stopped` frame marks the link offline and refuses further requests
without stopping Pi or the adapter process. A `gateway_recovered` frame only
moves the link to `handshaking`; the first later request with the correct 64-hex
token completes the handshake and reports `online`. Neither message replays a
prompt or the outbox, and a Gateway that sends no lifecycle messages behaves
exactly as before.

`recover()` is a library-only startup hook, not a loopback operation. It scans the
durable journal, outbox, and bindings; proves prompt receipt by re-reading the
native session file; derives a terminal state from persisted entries; marks
unproven or unsettled requests `outcome_unknown`; and replays staged outbox
events to an idempotent local sink keyed by ingress ID. It never spawns Pi to
re-execute a prompt. See [Security boundaries](#security-boundaries).

Implementation coverage in this tree:

- `tests/persistence.test.ts` — outbox, request journal, and session lease.
- `tests/projection.test.ts` — durable entry projection, tool-call pairing, detail digests, live deltas, filtering.
- `tests/profile.test.ts` — profile validation and capability rejection.
- `tests/host.test.ts` — service behaviour against a fake Pi runtime.
- `tests/contract.test.ts` — loopback server/client round-trips, token checks, loopback-only binding, and authorization.
- `tests/cli.test.ts` — serve argument parsing, token-file validation, loopback start/stop, the spawned bin, and catalog wiring.
- `tests/recovery.test.ts` — adapter restart, lost outbox acknowledgement, crash-before-receipt, native-session reopen, and private-content recovery.
- `tests/lifecycle.test.ts` — `gateway_stopped` → offline, `gateway_recovered` → handshake → online, rejected recovery stays offline, no prompt/outbox replay, and old-Gateway behavior.
- `tests/real-pi.test.ts` — opt-in real Pi runtime integration (skipped unless `PI_ROVEWIRE_REAL=1`).
- `tests/real-host.test.ts` — opt-in real Pi host end-to-end: discovery, binding, history import, serial submits, tool projection, busy rejection, cancellation, and restart (skipped unless `PI_ROVEWIRE_REAL=1`).
- `tests/cli-real.test.ts` — opt-in real Pi CLI serve smoke: catalog, open, submit, tool detail, and shutdown (skipped unless `PI_ROVEWIRE_REAL=1`).

The opt-in real tests are the only paths that spawn actual Pi RPC processes, and
they drive them against a local mock provider. Everything else uses a fake
runtime, a synthetic session file, or in-process projection. No DSH or Gateway
end-to-end test exists.

## What this package does not do

- It does not open the remote Gateway connection itself. The Gateway attaches to
  the local loopback connector and performs Hello/capability negotiation; this
  package exposes the host operations and the local lifecycle contract.
- It does not own Core binding, canonical cursors or history-import
  deduplication. Those are implemented in the Rust Gateway/Core.
- It does not provide a DSH UI. The DSH requester and sidebar are in
  `dsh-Rovewire`; a Windows-native real-stack run is not recorded.
- No cross-host session migration.
- No token-level durable streaming: see [Security boundaries](#security-boundaries).
- No remote peer authentication; the loopback service trusts the configured token
  and the `peer` string supplied in each frame.
- No published package or release pipeline. The `pi-rovewire serve` bin is a
  local supervisor spawn surface, not a Gateway implementation.

The design note that defines the intended wire shape lives outside this
repository in the Rovewire `dsh2pi` design workspace
(`docs/design/dsh2pi-pi-host-adapter.md`).

## Requirements

| Item | Version / note |
| --- | --- |
| Node.js | `>=22.19.0` (`package.json` engines). Verified locally on Node `24.17.0`; CI covers Node `22.19.0` and `24` on Linux. |
| npm | Any npm that supports lockfile v3; verified with npm `11.13.0`. |
| Pi CLI | `1.8.0`, invoked as `pi --mode rpc`. Pass the JS bundle path (`dist/bundle/cli.js`), not the Windows `.cmd` shim. |
| Pi package | `@earendil-works/pi-coding-agent@1.8.0` (optional peer). Needed for session discovery. Install it or point `piPackageEntry` at its `dist/index.js`. |
| CLI | `pi-rovewire serve` from `dist/cli.js` after `npm run build`. |

Windows is the only runtime verified so far. CI covers type-check, build, and the
non-real tests on Linux; macOS has not been run.

## Build and verify

```sh
npm install
npm run typecheck
npm run build
npm test
```

For a reproducible install from the lockfile, use `npm ci` instead of
`npm install`.

The opt-in real Pi integration test:

```sh
PI_ROVEWIRE_REAL=1 npm run test:real
```

It expects Pi 1.8.0 to be installed. By default the test resolves the package
through the local install; set the CLI and package explicitly if it is installed
somewhere Node cannot resolve:

```sh
PI_ROVEWIRE_REAL=1 \
PI_ROVEWIRE_CLI=/path/to/pi/dist/bundle/cli.js \
PI_ROVEWIRE_PACKAGE=/path/to/pi/dist/index.js \
npm run test:real
```

The real test creates a temporary workspace, agent directory, session directory,
and HOME, starts a local mock OpenAI provider, and runs with Pi's isolation flags
and `--offline`. It does not read the user's Pi configuration, extensions,
credentials, or sessions.

## Using the adapter

The adapter ships as a library and as a `pi-rovewire serve` process for a Gateway
supervisor. A minimal library setup:

```ts
import { PiHostService, LocalHostServer } from '@rovewire-labs/pi-rovewire';

const host = new PiHostService({
  workspaces: [
    {
      id: 'demo',
      title: 'Demo',
      path: '/absolute/path/to/workspace',
      read_peers: '*',
      continue_peers: '*',
      create_peers: '*'
    }
  ],
  sessionDir: '/var/lib/pi/sessions',
  agentDir: '/var/lib/pi/agent',
  stateDir: '/var/lib/pi-rovewire',
  piCli: '/path/to/pi/dist/bundle/cli.js'
});

const server = new LocalHostServer({
  host,
  token: process.env.PI_ROVEWIRE_TOKEN! // exactly 64 hex characters
});
const { port } = await server.listen();
```

A caller uses `PiHostClient` with the same port, token, and a `peer` label. The
server binds to `127.0.0.1` by default. All state (bindings, leases, request
journal, outbox, replay log, and tool details) is written under `stateDir`;
protect it as sensitive data.

### Workspace grants

Each workspace has three independent peer lists:

- `read_peers` covers catalog, read-mode open, history, detail, and lookup.
- `continue_peers` covers write-mode open, submit, and cancel for an existing
  session.
- `create_peers` covers `create` only.

The grants are independent: a peer can write-open and submit with a continue
grant and no read grant, or create with a create grant and no read grant. A
create grant does not imply continuation: a peer can create a session and still
be unable to submit until it is also in `continue_peers`. The recorded write peer
rule remains: after a write open, only that peer may submit, even if another peer
holds a continue grant.

### CLI under a supervisor

The package installs the `pi-rovewire` bin (`dist/cli.js`). The Gateway appends
these arguments after the operator's `spawn.args`:

```sh
pi-rovewire serve \
  --address 127.0.0.1:4300 \
  --token-file /run/rovewire/pi.token \
  --instance-id gateway-1 \
  --data-dir /var/lib/pi-rovewire \
  --agent-dir /var/lib/pi/agent \
  --session-dir /var/lib/pi/sessions \
  --workspaces-json '[{"id":"demo","title":"Demo","path":"/srv/demo","read_peers":["gateway-1"],"continue_peers":["gateway-1"],"create_peers":["gateway-1"]}]' \
  --pi-cli /opt/pi/dist/bundle/cli.js \
  --pi-package /opt/pi/dist/index.js \
  --provider local \
  --model model-a \
  --tools read,bash
```

`--pi-cli`, `--pi-package`, `--provider`, `--model`, and `--tools` are optional;
`--tools` is comma-separated. The process reads the token from `--token-file`,
uses only the supplied arguments, and never reads a Gateway config file or a
`secret_key`. It writes diagnostics to stderr only, so stdout stays empty for the
Gateway readiness frame, and it closes the server and host on `SIGINT` or
`SIGTERM`. The listener still refuses any non-loopback address.

## Security boundaries

These are deliberate limits of the current local adapter, not a complete security
model.

- **Loopback trust.** The service binds to `127.0.0.1` by default and requires a
  64-hex-character bearer token compared in constant time. The `peer` field in a
  frame is not independently authenticated: any token holder can claim any peer
  label and therefore any workspace grant tied to that label. Do not expose the
  socket to untrusted local users.
- **Pi resource isolation.** Pi is launched with `--agent-dir` and
  `--session-dir` and, by default, `--no-extensions --no-mcp --no-skills
  --no-prompt-templates --no-context-files --no-themes --no-approve --offline`.
  Global extensions, skills, prompt templates, context files, themes, and MCP
  servers are not loaded. Isolation still depends on the configured directories:
  pointing `agentDir` at the operator's real Pi config exposes that config and
  its credentials. The child process inherits the adapter's environment; the
  adapter does not read, store, or scrub provider credentials. Provision model
  credentials deliberately.
- **No per-turn approval gate in Pi.** Pi's RPC surface used here exposes no
  interactive tool-approval command, so the profile accepts only
  `approval_policy: "never"`. The adapter does **not** claim to disable an
  approval feature; it states that Pi cannot enforce one over this interface.
  Guardrails therefore come from the explicit tool allowlist and the workspace
  grant. When neither the operator nor the submitted profile names any tools, the
  adapter passes `--no-tools` instead of inheriting Pi's default shell/edit
  tools. A caller profile may narrow the operator `tools` list but never widen
  it; with no operator list, the profile's explicit list is the boundary.
  `--no-approve` is Pi's flag for ignoring project-local configuration files,
  not a tool-approval switch. A workspace grant is an authorization boundary,
  **not** an OS sandbox.
- **Child environment.** The adapter strips `PI_ROVEWIRE_*` variables, including
  its bearer token, from both the inherited environment and caller-supplied
  `env` before spawning Pi. Provider credentials still need to be provisioned
  deliberately for the isolated agent directory.
- **Lease limitation.** The session lease is an advisory file under `stateDir`.
  It protects against a second adapter using the same state directory, not
  against an external Pi process: Pi has no session-file lock, and the adapter
  cannot observe external occupancy. Writing to a discovered session requires an
  explicit `operator_closed` attestation; the adapter does not default to it.
  Takeover is a single-winner rename, and a lease is only taken over when the
  owner is the same service instance or the recorded PID is gone; a stale
  heartbeat with a live PID stays busy. The adapter does not refresh the
  heartbeat, so hosts should not reuse the same PID assumption across containers.
- **Final-only durable streaming.** Durable history contains only final Pi
  entries. `message_update` deltas and tool progress are ephemeral in-memory live
  hints, capped at 512 events, never assigned a cursor, and never replayed. A
  tool call enters durable history once its result entry exists, positioned at
  that result so a reader past the call position still receives the terminal
  state; an aborted/errored call without a result is published at the call
  position. Each read drains the live buffer once, so a reconnecting reader
  cannot duplicate streamed fragments; canonical history remains the source of
  truth.
- **Interactive input is implemented.** The connector validates Gateway-staged
  attachments, emits live thinking, text, and tool frames, and serves remote
  slash commands and file/session references. See
  [interactive Pi Sessions](https://github.com/Rovewire/Rovewire/blob/main/docs/design/dsh2pi-interaction-and-streaming.md)
  for the cross-repository contract and acceptance scope.
- **Append-only history.** A later `context_edit` is reported as a
  `pi.context_edit.v1` host event and never rewrites the content already
  published at an earlier position.
- **Uncertain outcomes are not retried.** If a prompt may have reached Pi but
  completion cannot be proven, the request is stored as `outcome_unknown` and is
  never automatically resubmitted; a later `submit` with the same request ID
  returns that stored state. `recover()` is an adapter-local startup scan: it
  reads the journal, outbox, and bindings, reopens the native session files
  read-only, and proves a receipt only from an exact persisted user entry after
  the recorded baseline. A proven terminal entry updates the journal (terminal
  states are sticky); missing or unsettled evidence becomes `outcome_unknown`.
  Staged outbox events are replayed through an idempotent sink keyed by ingress
  ID, and the local replay log ensures a crash between delivery and
  acknowledgement cannot deliver the same ID twice. Recovery never calls
  `prompt` and never resubmits. The hook and sink in `src/recovery.ts` are
  adapter-local; the Gateway/Core host-session contract is implemented in the
  Rovewire runtime. The default sink still writes a local replay log, so a
  control-plane driver must supply its own sink for remote delivery.
- **Cancellation scope.** `cancel` needs the Pi runtime held by the current
  service process and matching journal evidence. After a restart, or without
  `agent_settled.aborted`, it returns `unsupported_capability` or
  `outcome_unknown` instead of claiming success.
- **Sensitive local state.** The journal stores the full prompt in plain text;
  the detail store holds raw tool arguments and results (up to 1 MiB per detail);
  the local replay log stores staged events with their details. Bindings and
  session IDs are also stored. Apply host filesystem permissions.
- **Size limits.** Local requests are limited to 256 KiB, responses to 8 MiB,
  prompts to 64 KiB, event text and details to 1 MiB. Event text over the limit
  is truncated and reported as a gap; oversized tool details are dropped and
  reported. Live deltas are bounded per fragment but the buffer is count-capped.
- **Loopback only.** `LocalHostServer` refuses to bind any non-loopback address;
  remote exposure requires a different transport and is out of scope. The
  `serve` CLI passes its `--address` host through this same check.
- **CLI input scope.** `pi-rovewire serve` reads its token from `--token-file`
  and constructs the host from the supplied serve arguments. It does not read a
  Gateway configuration file, does not accept `secret_key`, and writes only
  diagnostics to stderr; stdout stays empty for the supervisor readiness frame.

### Remote composer input

The adapter queries the bound Pi RPC runtime with `get_commands` and validates
a selected slash name again when the turn starts. To expose trusted Pi
extension commands, pass `--extensions-json` with a JSON array of absolute
extension paths to `pi-rovewire serve`. Pi still disables automatic extension,
skill, and template discovery. The RPC command directory lists the commands
available in the isolated runtime. Command notifications are returned as turn
output. Commands that require interactive Pi dialogs need a Pi UI.

The file picker searches registered workspace files by relative path. It skips
hidden paths, links, and common build and dependency directories. The
conversation picker lists other Pi sessions in the same workspace. At submit,
the adapter reads UTF-8 file text and active-branch conversation text as a
point-in-time snapshot. A turn accepts up to five distinct references and
64 KiB of combined input. Original reference contents are stored in Pi's native
prompt. Imported conversation history displays the prompt with readable
references and omits the expanded reference block.

## Contract status

The optional `host_session_v1` contract is approved and implemented. The
coordinator decisions are recorded in the Rovewire design note and the Gateway
implementation.

- The capability remains optional in Hello; `required` stays
  `["native_api","session_pull"]`.
- The gated operations are `host_describe`, `host_catalog`, `host_bind`,
  `host_create_session`, `host_live` and `host_cancel`. Busy uses
  `session_busy`; cancellation requires host abort evidence.
- The local operations in this package map onto that contract. The loopback
  envelope is not itself the remote wire.
- `host_live` is in v1. Durable history remains final-only; transient deltas
  are attempt-scoped hints and are never replayed.
- Authorized session readers receive Pi thinking deltas in `host_live`
  alongside text and tool updates.
- Old peers that do not select the capability remain compatible; the connector
  reports the host as unavailable rather than synthesizing an empty catalog.

## Repository layout

| Path | Purpose |
| --- | --- |
| `src/host.ts` | Host service: catalog/open/create/read/submit/cancel/detail/lookup, bindings, runtimes. |
| `src/cli.ts` | `pi-rovewire serve` bin for a Gateway supervisor: argument parsing, token-file read, host/server construction, signal shutdown. |
| `src/server.ts`, `src/client.ts` | Loopback TCP transport with length-prefixed JSON and bearer-token check. |
| `src/protocol.ts` | Local request/response types. Not a wire contract. |
| `src/lease.ts`, `src/journal.ts`, `src/outbox.ts` | Session lease, request deduplication journal, durable attempt outbox. |
| `src/projection.ts` | Pi entry and live-event projection into Rovewire events. |
| `src/profile.ts` | `rovewire.agent-profile.v1` validation and capability rejection. |
| `src/pi/` | Pi RPC process, runtime abstraction, and session discovery/parsing. |
| `docs/implementation.md` | Module responsibilities, state layout, and known gaps. |

## CI

`.github/workflows/ci.yml` runs on pull requests and pushes to `main` for Node
`22.19.0` and `24`: `npm ci`, `npm run typecheck`, `npm run build`, `npm test`.
The opt-in real Pi test is not run in CI because it requires an installed Pi
1.8.0 and is Windows-verified only.

## License

Licensed under the [Apache License, Version 2.0](LICENSE). See `LICENSE` for the
full text.

Copyright the Rovewire project contributors.

## Experimental session revision 2

Use the matching Node Core Gateway with the Pi bridge explicitly enabled. Keep the legacy transport available. The authenticated local `host_exchange` path imports the active branch, serves bounded live previews and handles session management. The Gateway owns public IDs, grants, durable receipts and resume watermarks. Model changes are restricted to the operator selection and require observed state. Commands and reordered media are refused on a plain prompt route. Custom extension payloads, tool arguments and native private state are withheld. The output remains a partial projection.

Use a discovered command ID and text arguments for explicit command invocation. Streaming text guidance and follow-up requests require the current attempt ID. A queued acknowledgment does not establish delivery. Manual compaction reads back the native boundary and returns scoped identifiers. Unsupported ranges and busy sessions are refused. A provider timeout can leave the result unknown.

Run `npm run typecheck`, `npm test` and `npm run build`. Set `PI_ROVEWIRE_REAL=1` for `npm run test:real` with the isolated provider. To test another compatible installation, set both `PI_ROVEWIRE_CLI` and `PI_ROVEWIRE_PACKAGE`. Discovery can resolve the original SessionManager module directly for the checked 1.8.0 and 1.10.0 package layouts. Other distributions retain their public entry.
