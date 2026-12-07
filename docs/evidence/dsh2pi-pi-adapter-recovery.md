# DSH2PI Pi host adapter recovery evidence (sanitized)

Date: 2026-12-07. Host: Windows, Node `24.17.0`, npm `11.13.0`, Pi
`@earendil-works/pi-coding-agent` `1.8.0` from the lockfile.

No real Pi agent directory, session directory, credential, extension, or profile
was read or modified. The real tests used a random temporary root containing an
isolated agent dir, session dir, workspace, and HOME, a loopback mock OpenAI
provider, Pi's isolation flags, and `--offline`.

Raw test output stayed in an untracked local log outside this repository. This
file contains only sanitized identifiers and assertions.

## Commands

| Command | Outcome |
| --- | --- |
| `npm run typecheck` | exit 0 |
| `npm run build` | exit 0 |
| `npm test` | 83 tests: 81 pass, 2 opt-in real tests skipped, 0 fail |
| `PI_ROVEWIRE_REAL=1 npm test` | 83 tests: 83 pass, 0 skipped, 0 fail |

## Local recovery reconciliation (fake runtime)

All recovery tests use only isolated temp state and never spawn a runtime during
recovery.

| Scenario | Request / attempt | Evidence | Runtime prompts |
| --- | --- | --- | --- |
| Restart after completed submit | `done-1` | Journal stayed `completed` before and after `recover()`; repeated `submit` returned the stored attempt with `events: []`; recovery report counted it as terminal-skipped | 1 before restart, 0 after recovery, 0 after repeated submit |
| Lost outbox acknowledgement | `lost-ack` / `attempt-lost-ack` | Native fixture held the baseline, the exact user prompt, and a terminal assistant entry; staged ingress `attempt-lost-ack/1` was delivered once, the local replay log contained one record, and the outbox advanced to position 1 with terminal `completed`; a re-offered ingress was reported `duplicated`, not redelivered | 0 opens and 0 prompts |
| Crash before receipt | `unproven-1` / `attempt-before-receipt` | No matching persisted user entry; recovery report receipt `absent`; journal and outbox became `outcome_unknown`; repeated `recover()` left it terminal; repeated `submit` returned `outcome_unknown` | 0 opens and 0 prompts |
| Adapter restart reopens native session | `restart-1`, `restart-2` | Persisted native session ID `sess-rovewire-synthetic` reopened in a fresh adapter; each prompt appeared exactly once in projected history | 2 before restart, 0 on reopen |
| Private content recovery | `private-1` / `attempt-private` | System, custom, custom-message, and context-edit content stayed out of projected events, live events, gaps, and the detail store | 0 |

Ingress replay identity: each delivery was keyed by the outbox ingress ID
`<attempt_id>/<position>`; the durable replay log used one exclusive record per
ingress ID, so a retry after delivery could not add a second entry.

## Real Pi host acceptance

Synthetic identifiers:

- Native session ID: `dsh2pi-real-host`.
- Pre-existing history marker: `DSH2PI_HISTORY_MARKER_7d3c`.
- Serial prompt markers: `DSH2PI_FIRST_MESSAGE`, `DSH2PI_SECOND_MESSAGE`.
- Tool prompt marker: `DSH2PI_TOOL_MARKER`.
- Slow/cancel marker: `DSH2PI_SLOW_MARKER`.
- Side-effect-free bash output marker: `a4-tool-ok`.

Verified outcomes:

1. The adapter catalog found the pre-existing Pi session by workspace path with
   the unique history marker before any new turn ran.
2. Two serial submissions completed, were written back to the same native
   session, and each marker appeared exactly once in the persisted JSONL file.
3. A real `bash` tool call was projected as one `tool_call` event with status
   `completed`, no inline detail, and a SHA-256 detail reference whose content
   digest verified and contained `a4-tool-ok`.
4. An identical request ID returned the original attempt without a provider
   request. Two distinct request IDs with identical text each executed once.
5. A second turn submitted while the first streamed was rejected as `busy`
   without a provider request or a second history write.
6. Cancellation completed with `agent_settled.aborted === true`; the same
   operation after adapter restart returned `unsupported_capability`.
7. After adapter restart, `recover()` scanned every journal request, resolved and
   replayed zero, and left every request terminal. Reopening the same native
   session preserved the projected event count, and the mock provider request
   count did not change.
8. The runtime-level real test reopened the same native session ID after the Pi
   process exited, reported the same session file, and retained the setup, first,
   second, tool, and abort history.

### Execution-count reconciliation

| Action | Executions / provider requests |
| --- | --- |
| `dsh2pi-request-1` first submit | 1 |
| Same request ID retried after response loss | 0 new, same attempt ID |
| `dsh2pi-request-2` | 1 |
| `dsh2pi-request-3` tool turn | 1 attempt; the mock provider saw the initial tool-call request and the tool-result follow-up |
| `dsh2pi-same-1` and `dsh2pi-same-2` (identical text) | 2 attempts |
| `dsh2pi-request-4` slow turn | 1, then cancelled |
| `dsh2pi-request-5` while busy | 0 |
| Adapter restart and full history reread | 0 |
| Recovery replay on restart | 0 journal changes, 0 replayed ingress IDs |

No absolute user path, credential, or private Pi configuration is recorded here.