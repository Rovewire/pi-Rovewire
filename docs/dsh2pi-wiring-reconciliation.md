# dsh2pi wiring reconciliation addendum

Status: implementation addendum to `docs/design/dsh2pi-host-session-wiring.md`.
Both sides of the local RPC and the DSH requester must follow this note where it
refines the parent document.

## 1. Native event encoding belongs to the adapter

The adapter emits its own semantic event object:

```json
{"type":"user_input","text":"..."}
{"type":"agent_output","text":"..."}
{"type":"reasoning_text","text":"..."}
{"type":"step_state","step_id":"...","state":"started|completed"}
{"type":"tool_call","tool_call_id":"...","step_id":"...","name":"...",
 "status":"running|completed|failed|cancelled","summary":"...",
 "arguments":{}, "result":{}, "detail_ref":"sha256/..."}
{"type":"host_event","host":"pi","event":"...","summary":{},"render_hint":"notice|omit"}
{"type":"adaptation_gap","reason":"..."}
{"type":"terminal","outcome":"completed|failed|cancelled|outcome_unknown"}
```

The Gateway bridge owns the translation into the Rust `NativeEvent` domain; the
adapter never emits Rust enum tags. Core gains one additive canonical kind,
`user_input`, reachable only from a host import, so native user messages enter
the Session Log without inventing a new Session.

`tool_call.step_id` is always present. `arguments` and `result` are the payload
the Gateway hashes into the authorized detail; the adapter's `detail_ref` is a
convenience hint and the Gateway verifies the content against its own digest.

## 2. Native positions are absolute

`native_position` is 1-based, contiguous, and absolute within one adapter
session for the lifetime of that session. The bridge no longer adds a base
offset and the executor reads the outbox checkpoint position directly. A
position that the adapter cannot supply is a gap, never a fabricated entry.

## 3. `open` carries the first import page

`open` returns `entries` — at most 64 entries and 1 MiB, restricted to entries
at or below the fixed cut, in ascending `native_position` — plus
`next_import_after`. `import_after` resumes the same page sequence. When the
Gateway passes `max_entries: 0` (import not authorized) the adapter returns no
entries and `has_more` still describes the native remainder.

`imported_through`, `next_import_after`, `next_live_checkpoint`, and
`after_live_checkpoint` are **opaque strings**, never numbers.

## 4. Binding state is durable

The Gateway stores the adapter binding identity with the Core binding row and
re-reads it on restart. No adapter binding lives only in process memory, so a
Gateway restart can still `submit_turn`, `host_live`, `host_cancel`, and resume
an import for an existing session.

On recovery the executor resolves an attempt without replaying the prompt: the
outbox reserve step already proves intent, and the adapter answers `read`
against absolute positions or `lookup` reports the stored attempt. A prompt is
never resubmitted.

## 5. Grants are computed by the Gateway

`host_catalog` returns `can_read`, `can_continue`, and `can_create` computed
from `pi_host.workspaces.*_peers`. The adapter's own workspace grants remain a
second, independent check; the Gateway never widens them.

## 6. Mode upgrade

A `read` binding may be upgraded to `continue` with a new `request_id` and the
same `(host_ref, native_session_id)`. The original `session_id` and
`binding_id` are retained, the mode advances, and a recording that still holds
`read` cannot submit. Reusing the read request ID with a different mode is
`conflict`.

## 7. Live checkpoint

`host_live` accepts the opaque `after_live_checkpoint` previously returned, and
returns `next_live_checkpoint` only when more ephemeral frames exist. Frames
never carry a Session cursor and are never acknowledged.