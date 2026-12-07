# DSH2PI Pi adapter CLI and grant evidence (sanitized)

Date: 2026-12-07. Host: Windows, Node `24.17.0`, npm `11.13.0`, Pi
`@earendil-works/pi-coding-agent` `1.8.0`.

No real Pi agent directory, session directory, credential, extension, or profile
was read or modified. Real tests used a random temporary root with isolated agent,
session, workspace, state, and HOME directories, a loopback mock OpenAI provider,
Pi isolation flags, and `--offline`.

Raw output remained in untracked local logs outside the repository. This file
contains only sanitized identifiers.

## Commands

| Command | Outcome |
| --- | --- |
| `npm run typecheck` | exit 0 |
| `npm run build` | exit 0; `dist/cli.js` starts with `#!/usr/bin/env node` |
| `npm test` | 92 tests: 89 pass, 3 opt-in real tests skipped, 0 fail |
| `PI_ROVEWIRE_REAL=1 npm test` | 92 tests: 92 pass, 0 skipped, 0 fail |

## Independent grants

| Scenario | Evidence | Prompt count |
| --- | --- | --- |
| Read-only peer | Opened and read existing history; write-mode open and submit were both rejected `grant_denied` | 0 |
| Continue-only peer (`continue_peers` only; no read or create) | Created was rejected `grant_denied`; write open succeeded; submit completed | 1 |
| Create-only peer (`create_peers` only; no read or continue) | Create succeeded; submit was rejected `grant_denied`; submit completed after `continue_peers` was extended | 1 before grant, 2 after |
| Recorded write peer | A different continue peer could not submit to the continued session and received `session_not_exclusive` | unchanged |

The create grant did not imply continue; the continue grant did not imply create.

## CLI

Parsed arguments: `serve --address <host:port> --token-file <path>
--instance-id <id> --data-dir <path> --agent-dir <path> --session-dir <path>
--workspaces-json <JSON array>` plus optional `--pi-cli`, `--pi-package`,
`--provider`, `--model`, and comma-separated `--tools`.

Verified:

- The parser accepts the documented flags, a bracketed IPv6 loopback address,
  all three workspace peer lists, and optional Pi/model/tool flags.
- Missing values, duplicate or unknown flags, malformed JSON, missing
  `continue_peers`, and `--secret-key` are rejected with `invalid_request`.
- A token file with anything other than exactly 64 hex characters is rejected
  before the listener starts.
- `startServe()` binds a loopback listener, serves `catalog`, and leaves no
  listener after `close()`.
- The spawned bin (`node dist/cli.js serve ...`) listened on the assigned port
  and wrote an empty stdout before and during shutdown. `SIGTERM` ended the
  process; the exit-code assertion is applied on non-Windows runners, where CI
  covers it.
- The CLI never reads a Gateway config file and has no `secret_key` input.

## Real CLI smoke

Synthetic identifiers:

- Native session ID: `dsh2pi-cli-real`.
- Pre-existing history marker: `DSH2PI_CLI_HISTORY_MARKER_91c4`.
- Added prompt marker: `DSH2PI_CLI_FIRST_MESSAGE`.
- Tool prompt marker: `DSH2PI_CLI_TOOL_MESSAGE`.
- Side-effect-free bash output marker: `a4-tool-ok`.

The spawned CLI catalog found the pre-existing session by workspace, opened it
for write, projected the history marker, completed a serial prompt, completed a
real `bash` tool turn, and returned a SHA-256 detail whose digest and
`a4-tool-ok` content verified. CLI stdout stayed empty throughout, and the
process stopped after `SIGTERM`.

Execution reconciliation for the smoke: one pre-created history turn, one
adapter prompt, and one tool turn (two mock provider requests for the tool call
and its result follow-up); no prompt was re-executed.

No absolute user path, credential, or private Pi configuration is recorded here.