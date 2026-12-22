# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

The next release is **1.0.0**: client-side data masking has been removed, which
is a breaking change to the public API.

### Added

- **`guard()` — Darkhunt enforcement on tool calls** (also at `./guard`).
  - **The checks:** a guarded function is checked against the guardrail
    manager's `/verify` before it runs (`TOOL_CALL`) and before its output is
    used (`TOOL_RESULT`), so dashboard rules can block the call or withhold the
    result. The guarded function is always async.
  - **Modes:** `off` / `shadow` / `enforce`, with an explicit
    `fail: 'open' | 'closed'`.
  - **On a block** (`onDeny`): return a refusal string, throw
    `DarkhuntBlockedError`, or call your own function.
  - **Recording:** each check is a `guardrail` span under the tool's span.
  - **Where it happened:** a recorded check sends its trace id and the id of its
    `guardrail` span (`traceId`, `spanId`) with the request, so Darkhunt can tie the
    rule event to its place in the trace. `checkInput` and `checkOutput` do the same.
    A check made outside a run sends neither.
  - **Configuration:** `configureGuard()` or `DARKHUNT_GUARD_*`.
- **Roles and approval in guard checks.**
  - **Roles:** `userRoles` on a trace (`dh.trace({ userRoles: ['administrator'] })`,
    `trace.update`) is sent with every check of that run, so a rule's condition can
    read them. Sent with checks only, not recorded on spans.
  - **Approval:** `verdict.requiresApproval` says a denied call would go through
    once approved; `verdict.approvalRules` are the rules that ask for it, and
    `verdict.exceptedRules` name the approval that let an allowed call through.
    The default refusal then ends with _"It needs approval."_
  - **Recording:** the `guardrail` span carries `guard.requires_approval`,
    `guard.excepted_rules` and `guard.approved_by`.
  - **AGT:** `DarkhuntPolicy` sends the run's roles too, or `user.roles` from the
    snapshot's `envelope`, and the message of a deny says when it needs approval.
- **What the caller knows about the situation, in guard checks.** `context` on a trace
  (`dh.trace({ context: { conversation: 'channel' } })`, `joinTrace`, `trace.update`) is
  sent with every check of that run, and a rule's condition reads it as `context.<name>`.
  `configureGuard({ context })` is used when the trace says nothing. What `/verify` would
  refuse is left out with a warning. Sent with checks only, not recorded on spans.
- **Rules that mask.** A rule can replace what it finds with a marker and let the rest
  through.
  - **`guard()`** uses the masked arguments and the masked result by itself. With your own
    `args`, the new option `applyArgs` says how masked arguments go back; without it such
    a rule blocks the call. `applyResult` decides what the caller gets for a masked
    result, and may refuse it.
  - **`checkInput` / `checkOutput`** with `acceptsMasked: true` give the masked content as
    `verdict.masked` and `verdict.maskedText`; without it such a rule blocks.
  - **Only `enforce` replaces content.** `shadow` records _"Would mask (shadow)"_. An
    answer that masks without the masked content blocks in `enforce`, whatever `fail` is.
  - **Recording:** `guard.masked` and `guard.masked_findings` (names, never values), and
    the masked content instead of the original on the spans the guard opens.
- **`checkInput` / `checkOutput`** (also at `./guard`) check the request (`INPUT`)
  before the agent sees it and the answer (`OUTPUT`) before the user does, with
  `guard()`'s configuration and `guardrail` spans. The caller acts on
  `verdict.blocked`; `refusal(verdict)` gives the text to show instead, and
  `{ sessionId }` files a check made outside a trace. `refusal` and
  `DarkhuntBlockedError` now name all four stages.
- **One run recorded by several processes.** For a run whose steps are spread over
  several processes, such as a Temporal workflow's activities on several workers:
  - **`traceToken(seed, within?)`** makes the run's token before anything is recorded
    (also at `./temporal` and `./temporal/workflow`). It only computes, so a workflow
    can call it with `uuid4()`.
  - **`dh.joinTrace({ token, ... })`** records steps under the token and no span for
    the run: the process holds nothing open, and `end()` does nothing.
  - **`dh.trace({ token, ... })`** records the run itself with the ids the token
    names, so the steps the others recorded are its children.
- **`idGenerator` option on `DarkhuntTelemetry`.** An OpenTelemetry `IdGenerator`
  (type exported) that makes this client's trace and span ids, so they can be derived
  from the source records and sending the same records again gives the same ids. A trace
  opened with a `token` keeps the ids the token names. Ids stay random when it is left out.
- **`modelProvider` on generations.** Who served the model, sent as `gen_ai.provider.name`.
  Set it when the generation starts, or with `update()` or `end()`. The dashboard shows it
  as "Model provider", and the price lookup uses it. Nothing is sent when it is left out.
- **`trace.activate(fn)`** runs `fn` with the trace as the current run without
  ending it, and **`currentObservation()`** returns that run. Every `Trace` /
  `Span` now records itself in its own OTel context. `Span` gains read-only
  `observationType`, `toolName` and `otel` getters.
- **Microsoft Agent Governance Toolkit (AGT) plug-in** (`./agt`, optional, experimental).
  - **`DarkhuntPolicy`:** an ACS `custom` policy (`adapter: darkhunt`) that
    decides `pre_tool_call` / `post_tool_call` with `/verify`.
  - **Entry points:** `agtTool`, `runGoverned` and `checkToolPoint` put tool
    calls behind an `AgentControl`.
  - **Version:** `agent-control-specification` is an optional peer dependency,
    pinned to `0.3.1-beta.0`, the version in AGT's latest official release
    (v4.1.0).

### Changed

- **Trace tags, release, environment and metadata are now set on every span**,
  not only the trace root. The root span ends last, so it is usually exported in
  a later batch than its children, and a root-only value never reached them on
  the backend. A span's own metadata still wins on a key the trace also sets.
  `Trace` gains read-only `tags`, `metadata`, `release` and `environment` getters.

### Removed

- **BREAKING: client-side data masking.** The SDK no longer masks anything
  before export. Inputs, outputs, chat messages, system instructions, span /
  trace / generation names, tags, metadata keys and values, model parameters,
  prompt name/version, tool fields and status messages are all sent verbatim.
  Masking of PII happens server-side in the Darkhunt platform on ingest. The
  client-side rules produced too many false positives to be worth keeping.

  Removed from the public API, with no replacement or deprecation shim:
  - the `mask` option on `DarkhuntTelemetryOptions` (`mask.enabled`,
    `mask.customPatterns`) and the exported `MaskingOptions` type;
  - the exported `Sanitizer` class and `CustomPattern` type.

  Per-client custom patterns are dropped. Migration: delete any `mask: {...}`
  option and any direct use of `Sanitizer`; no other call sites change.

- **Dependencies:** `@noble/hashes` (runtime) and `yaml` (dev) are no longer
  needed and have been removed, as has the `generate-rules-json` build step.

### Changed

- A circular reference inside an object passed as `input`, `output`, messages,
  metadata or model parameters is still serialized as `"[circular]"`; a shared
  but non-circular reference is now serialized in full at each occurrence
  instead of being replaced by `"[circular]"`.
- Objects are now serialized with plain `JSON.stringify` semantics (plus the
  BigInt and circular-reference handling above), so a value with a `toJSON`
  method — such as a `Date` — serializes through it rather than as `{}`.

### Added

- **Per-trace agent identity (`agent`).** New `agent` option on `dh.trace({...})`
  names the **topology node** for that trace, so a process hosting several logical
  agents behind one shared client no longer collapses onto a single node. It emits
  `service.name` as a **span** attribute on the root and every child span; the
  backend resolves a trace group's identity from merged attributes, where span
  attributes outrank the Resource, so `serviceName` remains the fallback for traces
  that don't set `agent`. Behaviour is unchanged when it is unset.

  Two behaviours to know: node identity is resolved once per trace id, so an
  agent-scoped trace is deliberately started as a **new root** — it ignores both
  `handoffFrom[0]` and any ambient active span when parenting, which makes "two
  agents in one trace" unrepresentable rather than a rule to remember. Upstreams
  stay `agent_handoff` links (what topology reconstruction resolves edges from), so
  the graph is unchanged, but because edges then come from links alone — and links
  resolve **within a session** — every agent in one run must share a `sessionId`.

- **Configurable `service.name`.** New `serviceName` option (resolves
  `serviceName` > `DARKHUNT_SERVICE_NAME` > `OTEL_SERVICE_NAME` > library name)
  sets the OTel Resource `service.name`, which the backend records per span.
  Give each process/agent its own value to distinguish producers in a
  multi-service / multi-agent system. Previously hardcoded to the library name.
- **Tool observation fields.** New `toolName` / `toolCallId` / `toolArguments`
  span options emit `gen_ai.tool.name` / `gen_ai.tool.call.id` /
  `gen_ai.tool.call.arguments`, so `tool`-type spans surface the actual tool
  (e.g. "geocode") instead of the generic type.
- **Span links + agent handoffs.** `trace.handoffToken()` returns a serialisable
  `HandoffToken` (a W3C `traceparent`) for the trace's root/entry span, and
  `dh.trace({ handoffFrom })` / `.span({ links })` attach OTel span links to upstream
  agents — the basis for multi-agent **topology** reconstruction (who handed off to
  whom). Supports fan-in; links are auto-tagged `darkhunt.link.kind = "agent_handoff"`
  so consumers can tell handoffs apart from other uses of OTel links.

### Documentation

- **`baseUrl` default corrected in the README config table and both integration
  skills** to `https://api.darkhunt.ai/trace-hub` — they still showed the old
  `https://app.darkhunt.ai` after the 0.5.3 default flip. Added explicit guidance
  for overriding `DARKHUNT_BASE_URL` in non-prod environments: use the `api…`
  ingest host **with** the `/trace-hub` path (e.g.
  `https://api-seth-dev.darkhunt.ai/trace-hub`). Dropping `/trace-hub` returns
  404; the `app…` dashboard host returns 405.

## [0.5.3] — 2026-05-08

Bug-fix release driven by an external QA pass on 0.5.2. No public API
changes; all existing consumers should upgrade.

### Fixed

- **Masking coverage extended** from ~6 channels to ~11. The sanitizer now
  also runs on `span` / `generation` / `event` names, trace tags,
  `modelParameters`, `promptName`, `promptVersion`, `version`, and metadata
  KEYS — channels that previously reached the wire verbatim.
- **BigInt and circular references** in metadata or input/output no longer
  crash the span. BigInts serialize as strings (closest JSON has); cycles
  render as the placeholder `"[circular]"`.
- **Zero-width-space splice bypass** closed. A secret split with `U+200B`,
  `U+200C`, `U+200D`, or `U+FEFF` is stripped before the masking regex, so
  `sk-proj-<ZWS>1234…` still matches the OpenAI key pattern.
- **ReDoS guard for custom patterns**: `customPatterns` whose regex source
  contains a known catastrophic-backtracking shape (`(.+)+`, `(\w+)+`,
  `(\d*)+`, `(.*)+`, `(\S+)*`, `(a|a)*`) is rejected at constructor time
  with an actionable error.
- **`flush()` and `shutdown()` always resolve.** `BatchSpanProcessor` rejects
  with `undefined` on persistent export failure (surfacing to callers as
  "uncaught (in promise): undefined"); both methods now swallow and
  re-surface the error via `diag.warn`.
- **`update()` / `end()` after `end()`** no longer spray OTel-internal stack
  traces; one clean `diag.warn` is emitted instead.
- **`MaxListenersExceededWarning`** when constructing >10 SDK instances in
  one process (test runners, multi-tenant servers). Per-instance
  `process.once('beforeExit', …)` handlers replaced with a single shared
  handler that iterates an `activeInstances` Set; the listener is removed
  when the Set goes idle.
- **Trailing sleep on the final retry attempt** removed. Saves up to ~4 s
  per terminally-failed batch.
- **Inherited trace name on child spans** is now masked. A trace whose
  `name` contained a secret previously leaked the raw value via
  `darkhunt.trace.name` on every child span.

### Changed

- **Default `baseUrl` flipped** from `https://app.darkhunt.ai` (dashboard
  host, returns 405 after redirecting to `/auth/login`) to
  `https://api.darkhunt.ai/trace-hub` (the actual ingest endpoint).
  Anyone relying on the old default was already getting silent export
  failures.
- **`engines.node` widened** from `^24.4.1` to `>=24.4.1`. Resolves the
  spurious `EBADENGINE` warning when installing on Node 25.x; the SDK
  already runs cleanly there.
- **Span/generation/event names are sanitized.** Names that match a masking
  rule are replaced by the rule's marker before reaching the wire. This is
  a behavior change for anyone deliberately putting rule-matching IDs in
  names; documented here as part of the masking coverage extension above.
- **Number leaves in metadata** are considered for masking when their
  stringified form falls in the 7–19 digit range (plausible
  SSN/phone/CC/account-number lengths). Smaller and larger numbers
  bypass the rule loop.

### Documentation

- Added a JSDoc note on `TraceArgs.sessionId` / `userId` / `userEmail`
  clarifying that these are routing identifiers and **are not run through
  the masking sanitizer** — they round-trip verbatim because the dashboard
  groups, filters, and de-duplicates by exact match. Hash PII-bearing
  identifiers on the caller side before passing them in.

[0.5.3]: https://github.com/darkhunt-security/darkhunt-telemetry-ts/releases/tag/v0.5.3
[0.5.2]: https://github.com/darkhunt-security/darkhunt-telemetry-ts/releases/tag/v0.5.2
