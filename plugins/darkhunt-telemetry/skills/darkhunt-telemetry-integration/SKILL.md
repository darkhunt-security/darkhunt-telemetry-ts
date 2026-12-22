---
name: darkhunt-telemetry-integration
description: "Darkhunt telemetry for Node.js and TypeScript services (the @darkhunt-security/telemetry SDK). Use when the user asks to add Darkhunt telemetry, LLM tracing or observability to a service, send spans to Darkhunt trace-hub, or wire DarkhuntTelemetry, client.trace() or trace.generation() calls. Covers install, API keys, the singleton client, trace, generation and span emission, backdated startTime, shutdown, routing fields (tenantId, workspaceId, applicationId), multi-agent topology with handoffs (handoffToken and handoffFrom, span links, workers vs agents, loops and cycles) and the SDK-to-trace-hub field mapping. Also use when the user asks to guard, block or enforce policy on an agent's tool calls with guard(), or to plug Darkhunt into Microsoft's Agent Governance Toolkit (AGT)."
---

# Darkhunt telemetry SDK — integration guide

This skill walks through wiring `@darkhunt-security/telemetry` into a TS/Node
service. The full SDK reference (multi-turn chat, RAG retriever
spans, streaming time-to-first-token) lives at
**https://docs.darkhunt.ai/darkhunt-ai-security/sdks/typescript** — read it when
the user needs something the patterns below don't cover.

## What the SDK is

A Darkhunt span exporter built on OpenTelemetry primitives (TracerProvider,
BatchSpanProcessor, OTLP/protobuf transport) that ships spans — traces, LLM
generations, tool calls, retrievals, guardrails — to Darkhunt trace-hub.
Routing semantics (`tenantId` / `workspaceId` / `applicationId`) and the
attribute schema are Darkhunt-specific; trace-hub is the intended receiver.
The SDK does not mask data — values are sent verbatim, and masking of PII
happens server-side in the Darkhunt platform on ingest. That masking does **not** cover
metadata values, tags or routing IDs (`sessionId`, `userId`, `userEmail`) — never put
secrets or unhashed PII there.

Key shapes:

- **`DarkhuntTelemetry`** — the client. One per process, lifetime-of-the-process.
- **`Trace`** — a single user-facing interaction. Carries routing fields
  (tenant / workspace / application).
- **`Generation`** — one LLM round-trip under a trace. Carries `model`,
  `inputMessages`, `outputMessages`, `usage`, `cost`, `metadata`.
- **`Span`** — anything else (tool calls, retrievals, guardrails, sub-agents,
  generic work). Use `observationType` to categorize.

## Step-by-step integration

### 1. Install + pin

**Preflight check before installing.** The SDK is ESM-only and requires
Node `^18.19.0 || >=20.6.0` (the floor set by its OpenTelemetry deps).
Before adding the dependency, verify the target project:

- `package.json` has `"type": "module"` (or the project is otherwise ESM,
  e.g. via `.mts` files). If the project is CommonJS, stop and tell the
  user the SDK won't `require()` cleanly — they need to migrate to ESM or
  use dynamic `import()` from a CJS wrapper, neither of which the agent
  should do silently.
- `package.json` `engines.node` (or the project's CI matrix) satisfies
  `^18.19.0 || >=20.6.0`. If the project pins an older Node (< 18.19), flag
  it and ask before bumping.

Once both check out:

```bash
npm install @darkhunt-security/telemetry
```

### 2. Get an API key

A `dh-...` API key authenticates the SDK to the public ingest endpoint. Create
one in the Darkhunt dashboard:

1. Open **https://app.darkhunt.ai** and go to **Settings** (bottom of the left
   nav).
2. Under the **SECURITY** group, click **API Keys**
   (`Settings → Security → API Keys`).
3. Click **+ Create API key** (top right).
4. Give it a descriptive **Name** (e.g. `production-tracing`,
   `my-service-staging`) and pick an **Expiration**
   (30 / 60 / 90 / 180 days, 1 year, or No expiration). Default is 90 days —
   prefer a bounded expiry for production and set a rotation reminder.
5. Click **Create**, then **copy the key immediately** — the full secret is
   shown only once. Afterwards the list only displays the masked prefix
   (e.g. `dh-9028f••••••••`).

The key carries the **same privileges as your account**, so treat it as a
secret: store it in a secrets manager / env file, never commit it.

**The env var the key must go in is `DARKHUNT_API_KEY`** — the SDK reads it from
the environment by default:

```bash
DARKHUNT_API_KEY=dh-9028f...your-full-secret...
```

Equivalently, pass it explicitly as the `apiKey` constructor option (an
explicit `apiKey` wins over the env var). Either way it's sent as
`Authorization: Bearer <apiKey>`. If it's missing, the constructor throws:
`apiKey is required for the public endpoint (pass via options, set
DARKHUNT_API_KEY, or use internal: true)`.

While you're on the dashboard, also grab your **`tenantId`**, **`workspaceId`**,
and **`applicationId`** from the [Get started page](https://app.darkhunt.ai/get-started?flow=tool)
and set them as `DARKHUNT_TENANT_ID`, `DARKHUNT_WORKSPACE_ID`,
`DARKHUNT_APPLICATION_ID` — the SDK reads those automatically too (see
[Routing fields](#routing-fields)).

> **The key is in `.env`? Leave the file closed.** Opening, `cat`-ing or printing
> `.env` sends the key to the model and into the session transcript, which is
> exactly what keeping it out of the prompt avoids. Check that it is set without
> revealing it (`grep -c '^DARKHUNT_API_KEY=' .env` prints a count, not the value),
> and never copy the key into source, committed config, or your report.

**When the user hands you the routing IDs** (the dashboard's onboarding prompt
includes `DARKHUNT_TENANT_ID`, `DARKHUNT_WORKSPACE_ID` and `DARKHUNT_APPLICATION_ID`),
they are not secrets: add them next to the key, still without printing the file, and
add the variable names (no values) to `.env.example` if the project keeps one. Don't
create a new application when one is supplied: the dashboard made a dedicated one.

```bash
[ -s .env ] && [ -n "$(tail -c1 .env)" ] && echo >> .env   # end .env with a newline first
for kv in DARKHUNT_TENANT_ID=<tenant> DARKHUNT_WORKSPACE_ID=<workspace> DARKHUNT_APPLICATION_ID=<app>; do
  grep -q "^${kv%%=*}=" .env 2>/dev/null || echo "$kv" >> .env
done
```

The base URL defaults to `https://api.darkhunt.ai/trace-hub`; override it via the
`DARKHUNT_BASE_URL` env var or the `baseUrl` option when pointing at a
self-hosted / staging / dev trace-hub. **Two rules when you override it:** use the
**ingest API host** (`api…darkhunt.ai`), not the dashboard (`app…darkhunt.ai`,
which redirects POSTs → 405); and **keep the `/trace-hub` path** — the exporter
posts to `{baseUrl}/otlp/t/{tenantId}/v1/traces`, so dropping `/trace-hub` yields 404. Example (dev): `DARKHUNT_BASE_URL=https://api-seth-dev.darkhunt.ai/trace-hub`.

Set **`serviceName`** (option, or `DARKHUNT_SERVICE_NAME` / `OTEL_SERVICE_NAME`) to the OTel
Resource `service.name`. The backend records it per span, so in a multi-service / multi-agent
system give **each process its own** value (e.g. `weather.coordinator`, `weather.geodata`) to tell
producers apart — the Resource is per-`TracerProvider`, so distinct names require distinct
clients/processes, not one shared instance. **When several logical agents share ONE process,
don't spin up a client each — set `agent` per trace instead** (see "Multi-agent topology"): it
emits `service.name` as a span attribute, which outranks the Resource at ingest.

For `tool`-type observations, set **`toolName`** (and optionally `toolCallId` / `toolArguments`) on
the span — emitted as `gen_ai.tool.name` / `gen_ai.tool.call.id` / `gen_ai.tool.call.arguments`, the
fields the backend uses to show the actual tool (e.g. "geocode") rather than the generic type.

### 2b. Make sure the service actually loads `.env`

The SDK reads `process.env` only, and Node never loads `.env` by itself. If nothing in
the service does, the variables are missing at runtime and `new DarkhuntTelemetry()`
throws `apiKey is required for the public endpoint` as soon as `src/telemetry.ts` is
imported. Find out how this service gets its configuration before you finish:

- **Something already loads it** (Next.js, Bun, NestJS `ConfigModule`, `dotenv`,
  `docker compose` `env_file:`): make sure that happens **before** the module that
  constructs the client is imported.
- **Nothing loads it:** start Node with `--env-file=.env` (Node ≥ 20.6), or make
  `import 'dotenv/config';` the first import of the entrypoint, and say so in your
  report.
- **It is configured only through the deployment's environment:** don't add a loader;
  tell the user which `DARKHUNT_*` variables must be set there.

### 3. Singleton client (process-wide)

**Don't construct `DarkhuntTelemetry` per request.** The SDK registers a
`process.once('beforeExit', ...)` handler per construction and spins up a
NodeTracerProvider + BatchSpanProcessor each time, so a per-call client leaks
listeners (Node's 10-listener warning) and prevents BSP from batching across
calls. Put it in a dedicated module the rest of the app imports:

```ts
// src/telemetry.ts
import { DarkhuntTelemetry } from '@darkhunt-security/telemetry';

// Reads DARKHUNT_API_KEY, DARKHUNT_TENANT_ID, DARKHUNT_WORKSPACE_ID,
// and DARKHUNT_APPLICATION_ID from the environment.
export const dh = new DarkhuntTelemetry();

export async function shutdownTelemetry(): Promise<void> {
  await dh.shutdown();
}
```

### 4. Wire shutdown on signals

The SDK auto-flushes on `process.beforeExit`, but **not** on signal-driven
shutdown. Long-running servers must wire it up so the in-memory span batch
isn't lost on deploy/restart:

```ts
const shutdown = async (signal: NodeJS.Signals) => {
  console.log(`shutting down (${signal})`);
  await shutdownTelemetry();
  process.exit(0);
};
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
```

For one-shot scripts / CLIs / cron jobs: `await dh.flush()` before returning is
enough — the `beforeExit` hook handles teardown.

### 5. Open trace + generation per LLM call

```ts
import { dh } from './telemetry.js';

export async function handleChat(req, res) {
  const startTime = Date.now(); // capture BEFORE the awaited LLM call

  const trace = dh.trace({
    name: 'chat',
    sessionId: req.session?.id, // groups turns into one conversation timeline
    userId: req.user?.email,
    startTime, // backdate the root span
  });
  const gen = trace.generation('answer', { startTime });

  gen.update({
    inputMessages: [{ role: 'user', content: req.body.message }],
  });

  const reply = await yourLlmCall(req.body.message); // your existing client

  gen.end({
    model: 'claude-opus-4',
    outputMessages: [{ role: 'assistant', content: reply.content }],
    usage: {
      input_tokens: reply.usage.inputTokens,
      output_tokens: reply.usage.outputTokens,
    },
  });
  trace.end();

  res.json({ reply: reply.content });
}
```

**`startTime` backdates the span to a timestamp you captured earlier.** Pass it
(on both the trace root and the generation) whenever the moment the span should
begin is earlier than the line that constructs it. In the example above the
spans are opened _before_ the await, so they already capture the full LLM
latency — `startTime` just pins the start to the exact captured instant rather
than the slightly-later construction line. It becomes essential when you instead
open the generation _after_ the call returns (a common pattern): without it the
span starts post-call and records ~0ms of duration.

`update()` is for fields known at start; `end()` is for fields known when work
finishes. You can pass everything to `end()` if there's no streaming
intermediate state to record. Wrap in `try/catch` and record failures with
`gen.end({ level: 'ERROR', statusMessage: String(err) })`.

## Routing fields

Every span carries three required routing attributes — `tenantId`,
`workspaceId`, `applicationId`. The exporter groups by these and posts to
`POST {baseUrl}/otlp/t/{tenantId}/v1/traces` with `X-Workspace-Id` /
`X-Application-Id` headers.

Set them once at the client level if they're constant for the process (or via
the `DARKHUNT_*` env vars), pass per-trace if multi-tenant. The constructor
merges `constructor arg > env var > default` and `dh.trace()` throws if any
field is still missing.

```ts
// Single-tenant: client-level (or via DARKHUNT_TENANT_ID / _WORKSPACE_ID / _APPLICATION_ID)
const dh = new DarkhuntTelemetry({
  tenantId: 't1',
  workspaceId: 'ws-1',
  applicationId: 'app-1',
});
dh.trace({ name: 'chat' }); // tenant/workspace/app inherited

// Multi-tenant: per-trace
const dh = new DarkhuntTelemetry();
dh.trace({
  tenantId: req.tenantId,
  workspaceId: req.wsId,
  applicationId: 'shared',
});

// Multi-tenant AND several logical agents in the process: BOTH per-trace.
// They're independent — routing comes from the request, `agent` from whichever
// agent is running. Only serviceName stays on the client.
const dh = new DarkhuntTelemetry({ serviceName: 'alludium-web' });
dh.trace({
  agent: 'research', // the topology node
  sessionId: req.sessionId, // MUST be shared across the run's agents
  tenantId: req.tenantId,
  workspaceId: req.wsId,
  applicationId: req.appId,
});
```

## sessionId and userId — set them every time

Routing fields are required; `sessionId` and `userId` are technically
optional but **every integration should set them**. They unlock the two
features customers actually buy the platform for:

- **Conversation visualization** — the dashboard groups traces sharing a
  `sessionId` into one timeline. A chatbot that doesn't set it shows up as
  N disconnected traces instead of one conversation.
- **Guardrails / anomaly detection** — Darkhunt's policy engine keys off
  `userId` for per-user rate limits, abuse signals, and policy decisions.
  Without it, the only available scope is per-application — much coarser.

When wiring a service, look for the stable identifiers already in scope and
plumb them through:

- **Express / HTTP handlers** — `req.session?.id` (or signed cookie) →
  `sessionId`; `req.user?.id` or `req.user?.email` → `userId`.
- **Worker / queue jobs** — the job/correlation ID → `sessionId`; the
  invoking customer/account ID → `userId`.

If these aren't known at trace open (auth happens mid-flow), open the trace
anyway and call `trace.update({ userId, sessionId })` once they're known —
all spans created after the update inherit the values.

## Span types — pick the right one

| Work                          | API                                                       | `observationType`    |
| ----------------------------- | --------------------------------------------------------- | -------------------- |
| LLM round-trip                | `trace.generation(name, opts)`                            | (auto: `generation`) |
| External tool / function call | `trace.span(name, { observationType: 'tool', ... })`      | `'tool'`             |
| Vector search / retrieval     | `trace.span(name, { observationType: 'retriever', ... })` | `'retriever'`        |
| Sub-agent step                | `trace.span(name, { observationType: 'agent', ... })`     | `'agent'`            |
| Input/output guardrail        | `trace.span(name, { observationType: 'guardrail', ... })` | `'guardrail'`        |
| Generic work                  | `trace.span(name, opts)`                                  | `'span'` (default)   |
| Fire-and-forget marker        | `trace.event(name, opts)`                                 | `'event'`            |

Spans nest naturally — `parent.span(...)` makes the child a child in the
trace tree.

## Metadata discipline

The `metadata` bag is a flat `Record<string, string>` on each span. It shows
up in the trace-hub dashboard and is filterable. Be strict:

- **Emit**: summary fields the operator needs to filter or alert on
  (e.g. `score`, `route`, `outcome`).
- **Don't emit**: raw LLM responses, internal parser flags, per-metric
  breakdowns, anything that's "ops noise". They overwhelm the trace view.
  Keep raw debug data on the span body (`input`/`output`) where it doesn't
  pollute the metadata view.

## Supported fields — SDK ↔ trace-hub mapping

The canonical list of what the SDK emits and what trace-hub reads.

### Trace-level fields

Set on `client.trace({...})` or as constructor defaults on `new DarkhuntTelemetry({...})`.

| SDK option      | Required | trace-hub field                                                                                                                                                                                                                                   |
| --------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tenantId`      | yes      | tenant scope                                                                                                                                                                                                                                      |
| `workspaceId`   | yes      | workspace scope                                                                                                                                                                                                                                   |
| `applicationId` | yes      | application scope                                                                                                                                                                                                                                 |
| `name`          | no       | `trace.name`                                                                                                                                                                                                                                      |
| `sessionId`     | no       | `trace.sessionId`                                                                                                                                                                                                                                 |
| `userId`        | no       | `trace.userId`                                                                                                                                                                                                                                    |
| `userEmail`     | no       | `trace.userEmail`                                                                                                                                                                                                                                 |
| `userRoles`     | no       | not sent to trace-hub: sent with guard checks only, where a rule's condition can read the person's roles                                                                                                                                          |
| `context`       | no       | not sent to trace-hub: sent with guard checks only, where a rule's condition reads it as `context.<name>` (`context.conversation==channel`)                                                                                                       |
| `tags`          | no       | `trace.tags`                                                                                                                                                                                                                                      |
| `release`       | no       | `trace.version` + `serviceVersion`                                                                                                                                                                                                                |
| `environment`   | no       | `environment.deployment`                                                                                                                                                                                                                          |
| `agent`         | no       | `environment.serviceName` — the **topology node**. Emits `service.name` as a span attr on the root AND every child, overriding the Resource for this trace group. Also makes the trace a new root: `handoffFrom[0]` becomes a link, not a parent. |

### Span-level fields (all spans)

Set on `trace.span(name, opts)` / `trace.generation(name, opts)` / via
`.update(opts)` / `.end(opts)`.

| SDK option        | trace-hub field       | Notes                                                                                                                |
| ----------------- | --------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `observationType` | `span.type`           | `span` / `tool` / `agent` / `generation` / `event` / `chain` / `retriever` / `evaluator` / `embedding` / `guardrail` |
| `input`           | `content.input`       | sent verbatim; objects JSON-encoded                                                                                  |
| `output`          | `content.output`      | sent verbatim                                                                                                        |
| `level`           | `span.level`          | `'DEFAULT'` / `'DEBUG'` / `'WARNING'` / `'ERROR'`                                                                    |
| `statusMessage`   | `error.message`       | sets ERROR status when paired with `level: 'ERROR'`                                                                  |
| `version`         | `span.version`        |                                                                                                                      |
| `metadata`        | `span.metadata.<key>` | one attribute per key — never a single JSON blob                                                                     |

### Generation-only fields

Set on `trace.generation(name, opts)` / via `.update(opts)` / `.end(opts)`.
These add to the span fields above.

| SDK option                    | trace-hub field              |
| ----------------------------- | ---------------------------- |
| `model`                       | `model.name`                 |
| `modelProvider`               | `model.provider`             |
| `modelParameters`             | `model.parameters`           |
| `inputMessages`               | `content.input`              |
| `outputMessages`              | `content.output`             |
| `systemInstructions`          | `content.system`             |
| `usage.input_tokens`          | `tokens.input`               |
| `usage.output_tokens`         | `tokens.output`              |
| `usage.cache_read_tokens`     | `tokens.cacheRead`           |
| `usage.cache_creation_tokens` | `tokens.cacheCreation`       |
| `cost`                        | `cost.json` + `cost.total`   |
| `completionStartTime`         | `timing.completionStartTime` |
| `promptName`                  | `prompt.name`                |
| `promptVersion`               | `prompt.version`             |

## Multi-agent topology & handoffs

When the service is one agent in a **multi-agent system**, the platform reconstructs the
**agent topology** — who handed off to whom — from **span links** (standard OTel, not a
proprietary format). Wire it with the handoff helper; without links you only get a _star_
under the orchestrator, not the real DAG.

**Identity:** one `serviceName` per agent (e.g. `finance.quant`) — that is the topology node.

> **Several logical agents in ONE process?** `serviceName` is the OTel Resource, fixed per
> `TracerProvider` (i.e. per client), so a shared client renders ONE node named after the
> process. Don't reach for a client-per-agent registry — pass **`agent`** per trace instead:
> `dh.trace({ agent: 'research', ... })`. It emits `service.name` as a _span_ attribute on the
> root and every child (span attrs outrank the Resource at ingest), so each agent gets its own
> node from one client. **Two rules come with it:** (1) an agent-scoped trace is deliberately a
> **new root** — it ignores `handoffFrom[0]` and any ambient span when parenting, because node
> identity resolves once per trace id and two agents in one trace would silently collapse;
> upstreams stay `agent_handoff` links, so the edge survives but the cross-agent `parentSpanId`
> chain does not. (2) Since edges then come from links alone, and links resolve **within a
> session**, every agent in one run MUST share a `sessionId` or no edge is drawn. Use a small
> stable set of agent names — each distinct value is a permanent topology node.

**Emit a handoff — two calls:**

```ts
// Upstream agent: expose its entry-span token.
const trace = dh.trace({ name: 'research-agent', sessionId, userId });
// ...work...
const handoff = trace.handoffToken(); // opaque, serialisable string (a W3C traceparent)
return { ...result, handoff };

// Downstream agent: declare its upstream(s). Fan-in = pass several.
const trace = dh.trace({
  name: 'analyst-agent',
  handoffFrom: [research.handoff, quant.handoff],
  sessionId,
  userId,
});
```

`handoffFrom` accepts `HandoffToken` strings **or** OTel `Context`s; each becomes an
`agent_handoff` span link on the trace's **root span**. The orchestrator threads each
upstream's `handoffToken` into the downstream's `handoffFrom` — wherever it already passes
that agent's output as the next agent's input. Cross-process (Temporal / queue / HTTP): the
token is a string, so carry it in the workflow arg / message / header like any other value.

**Emit the right spans so the graph reads correctly:**

- **Agent vs Worker** — a node with ≥1 `generation` span renders as an **Agent** (model, cost,
  and the AI-risk surface); a tools-only node renders as a **Worker** (no cost, can't be
  jailbroken/injected). Emit `trace.generation(...)` for every real LLM call.
- **Per-agent model + cost** — set `model` + `usage` on each `generation`.
- **Self-loop `↻ ×N`** — automatic. N = the agent's cross-service entry spans (how many times it
  was invoked). A retry loop or N debate rounds ⇒ N entry spans ⇒ `↻ ×N`.
- **Cycle `↺` between two agents** — needs a **back-edge**. On a retry / re-review, add the
  _prior_ agent to the next agent's `handoffFrom` (e.g. the retried `remediation` links to the
  failed `verify`; each debate `rebuttal` links to the opposing `thesis`). A one-directional flow
  won't draw a cycle — the back-link does.

**Gotchas (each was a real bug):**

1. **Never link to a throwaway span.** `handoffToken()` targets the always-exported root span. A
   helper span created and `.end()`-ed immediately gets dropped on fast (sub-second, tool-only)
   agents → the downstream link dangles → **no edge**. Use `handoffToken()` / `handoffFrom` only.
2. **Fan-in is `handoffFrom: [a, b, c]`** — a span has one parent but can link to many upstreams.
3. **Don't infer handoffs from the call graph** — the orchestrator calls everyone (a star).
   Declare the causal edges yourself via `handoffFrom`.
4. **You don't set the `darkhunt.link.kind` marker** — the SDK tags handoff links for you. Don't
   route non-handoff OTel links through `handoffFrom`.

## Guarding tool calls — `guard()` (enforcement, not just tracing)

Tracing records what a tool did. `guard()` lets the **rules in the Darkhunt
dashboard stop it**. It calls the guardrail manager's `/verify` twice per call:

- **`TOOL_CALL`**, before the function runs: a block means it never runs;
- **`TOOL_RESULT`**, before the caller sees the output: a block means it is withheld.

Only add it when the user asks to guard, block or enforce. Plain observability
doesn't need it.

### Where it goes

```ts
import { configureGuard, guard } from '@darkhunt-security/telemetry';

configureGuard({ mode: 'shadow' }); // start in shadow; see "Rollout"

// Wrap the FUNCTION you hand to the framework's tool helper:
const sendReferral = tool({
  description: '…',
  inputSchema: z.object({ to: z.string(), message: z.string() }),
  execute: guard(async function send_referral(input) {
    /* … */
  }),
});
```

- **Wrap the function, not the framework.** `guard(fn)` returns an **async**
  function with the same parameters. Put it where the framework takes your
  implementation (`execute`, `func`, a handler).
- **The arguments sent default to the first argument** when it is a plain
  object, which is the tool input; later arguments are framework context and are
  left out. Use `args: (...a) => ({ … })` for positional tools.
- **Name tools the way the rules match them.** `name` defaults to the
  function's name: give anonymous functions a name, or pass `{ name: 'send_referral' }`.
- **Run the agent inside the run.** Use `trace.activate(() => runAgent())`, or
  call tools under `startActiveSpan`, so each check carries the run's
  `sessionId`, `userId` and routing. The current run comes from the active OTel
  context; the client registers the context manager by default. Outside a run
  the checks still go out, but with no session.
- **Name the person's roles when rules read them.** Pass
  `userRoles: ['administrator']` to `client.trace({...})` or `trace.update({...})`,
  next to `userId`. Every check of that run carries them; they are not recorded
  on spans. A rule written for a role reads a run that names none as a person
  without it.
- **Say what rules need to know about the situation.** Pass
  `context: { conversation: 'channel' }` to `client.trace({...})` or
  `trace.update({...})`: names of the app's own, which a condition reads as
  `context.<name>`. Every check of that run carries it; it is not recorded on
  spans. Never put a secret or the person's text in it.
- **An existing tool span is reused.** If the code already opens a `tool` span
  for this tool with `startActiveSpan`, the guard puts its `guardrail` spans
  under it.

### Pick `onDeny` per tool, by who reads the result

| Who consumes the result               | `onDeny`                               | Why                                                         |
| ------------------------------------- | -------------------------------------- | ----------------------------------------------------------- |
| **A model** (the LLM picked the tool) | `'return'` (default): a refusal string | the model reads "Blocked by Darkhunt: …" and can explain it |
| **Code** that can do without the data | a function, e.g. `() => []`            | the pipeline continues; the block is still recorded         |
| **Code** that can't continue          | `'throw'`: `DarkhuntBlockedError`      | fail loudly rather than run on a refusal string             |

A rule can also deny a call until somebody approves it. `verdict.requiresApproval`
is then true and the default refusal ends with "It needs approval." To hand such
a call to whoever approves, give `onDeny` a function that reads it.

### Rules that mask

A rule can mask what it finds (a card number) and let the rest through. `guard(fn)`
then runs the function with the masked arguments and returns the masked result by
itself, in `enforce` mode only. Three cases need code:

- **With your own `args`**, add `applyArgs: (masked, ...original) => [...]`, the way back
  to the function's parameters. Without it such a rule blocks the call. Throw in it
  when there is no exact way back.
- **When code reads the result** (an id it asks again with), not only a model, add
  `applyResult: (masked, original) => ...` and throw when that code cannot go on with
  the masked one; the result is then withheld.
- **`checkInput` / `checkOutput`** need `acceptsMasked: true`, and the caller must then
  use the masked content: `verdict.maskedText ?? answer` when you checked one text,
  `verdict.masked?.messages ?? messages` when you checked a list of messages.
  `maskedText` is `undefined` for a list of two or more, so using it there would send the
  original. Never pass `acceptsMasked` and go on with the original.

### Rollout and verification

1. **Start in `shadow`** (`DARKHUNT_GUARD_MODE=shadow`, the default). Checks run
   and are recorded as "Would block (shadow)", but nothing is stopped.
2. **Then `enforce` with an explicit fail mode.** `enforce` _requires_
   `DARKHUNT_GUARD_FAIL=open|closed`. Use `closed` for tools that send or write
   sensitive data, and `open` where availability matters more.
3. **Make blocks visible in the app's own result.** Pass
   `configureGuard({ onVerdict })` to add blocked or denied verdicts to the
   run's output.
4. **Verify.** Create a rule that blocks one tool by name (`toolName==<tool>`,
   ENFORCE, `TOOL_CALL`) and run the agent. The tool must not run, the result
   must show the block, and the dashboard's enforcement log must list it under
   the run's session.

### If the app uses Microsoft AGT (Agent Governance Toolkit)

Keep AGT, and make Darkhunt its policy. Give the AGT manifest a
`type: custom, adapter: darkhunt` policy on `pre_tool_call` / `post_tool_call`,
and build the control with
`AgentControl.fromPath(path, undefined, new DarkhuntPolicy())`
(`@darkhunt-security/telemetry/agt`). Then:

- **AGT's framework adapters don't cover tools.** Wire the tools where they are
  dispatched:
  - `agtTool(control, fn)` for a tool function;
  - `runGoverned(control, name, args, execute)` for a loop that dispatches by name;
  - `checkToolPoint(control, 'pre_tool_call' | 'post_tool_call', name, args, { result })`
    for allow/deny hooks only.
- **Version:** pin `agent-control-specification@0.3.1-beta.0`, the version in
  AGT's latest official release (v4.1.0). It's an optional peer dependency with
  prebuilt binaries. Manifests must declare
  `agent_control_specification_version: 0.3.1-beta`.
- **The run is handed over for you.** AGT calls the policy back from native
  code, where the async context is gone, and the helpers pass the run through.
  Pass `{ host: trace }` when calling them outside the run's context.

## Verification

After wiring, run:

```bash
npx tsc --noEmit          # ensure types resolve
npm test                  # if the integration has unit-test coverage
```

Then probe auth and routing on the server. A clean `flush()` is not proof of ingestion
(the BatchSpanProcessor swallows export errors); this is. **400** on the empty body
means auth and routing are OK, **401** a wrong or missing key, **404** a `baseUrl`
without `/trace-hub`:

```bash
( set -a; . ./.env; set +a   # load .env into this subshell only; never print it
  curl -s -o /dev/null -w '%{http_code}\n' -X POST \
    -H "Authorization: Bearer $DARKHUNT_API_KEY" \
    -H 'Content-Type: application/x-protobuf' \
    -H "X-Workspace-Id: $DARKHUNT_WORKSPACE_ID" \
    -H "X-Application-Id: $DARKHUNT_APPLICATION_ID" \
    --data-binary '' \
    "${DARKHUNT_BASE_URL:-https://api.darkhunt.ai/trace-hub}/otlp/t/$DARKHUNT_TENANT_ID/v1/traces" )
```

Drop the first line if the variables are already exported. `. ./.env` runs the file as
shell; if it isn't shell-compatible, export the variables another way, never by
printing the file.

Then exercise a real path that emits a span and check trace-hub for the
incoming trace. The dashboard should show one trace per `sessionId`, each
generation rendering `inputMessages` / `outputMessages` as chat bubbles, the
routing attributes on the span detail panel, and token usage / model / cost on
generation spans.

If spans don't appear, check: (1) routing fields are populated, (2) `baseUrl`
points at the right environment, (3) the `apiKey` is valid, (4) the process
exits gracefully so `flush()` runs (a `kill -9` loses the in-memory batch).

When you finish, report: the files you changed and why; where each `DARKHUNT_*`
variable is set (never the key's value); the probe's status code; and what the user
still has to do (restart the service, set the variables in deployment, send one real
request).

## Common pitfalls

1. **Constructing the client per call.** Causes listener leaks. Use the
   singleton module above.
2. **Opening a span after the work, without `startTime`.** If you construct the
   generation _after_ the awaited call returns, its duration shows ~0ms. Capture
   `Date.now()` before the call and pass it as `startTime` to backdate the span.
3. **No signal-driven shutdown.** SIGTERM/SIGINT bypasses `beforeExit`, so
   the in-memory span batch is lost. Wire SIGTERM/SIGINT to `dh.shutdown()`.
4. **Routing fields scattered across constructor + per-trace.** Pick one
   place per field: the constructor (or env vars) for "constant for the
   process," per-trace args for "varies per request."
5. **Metadata bloat.** Every key in `metadata` shows up on every dashboard
   row for that span. Promote only summary fields.
6. **Forgetting `trace.end()`.** Spans that never end stay open in BSP and
   never get exported. Always pair `dh.trace(...)` with `trace.end()`.
7. **`guard` wrapped around a framework tool _object_.** It needs the implementation function (`execute` / `func`), not the tool the framework built from it.
8. **`enforce` without `DARKHUNT_GUARD_FAIL`.** `configureGuard` throws. Choose `open` or `closed` deliberately.
9. **Guarded tools called outside the run.** The checks carry no session, so session rules can't apply and the enforcement log can't group them. Use `trace.activate(...)`.
10. **Reading `.env` to check the key.** The key lands in the model's context and the transcript. Check with `grep -c`, and load it into a subshell only for the probe.
11. **A service that never loads `.env`.** The constructor throws at import. See §2b.

## When to read the SDK docs

The full SDK guide — multi-turn chat sessions, RAG retriever spans, streaming
`completionStartTime` for time-to-first-token, recording errors with
`level: 'ERROR'` + `statusMessage`, and the full configuration + env-var
precedence table — is at:

**https://docs.darkhunt.ai/darkhunt-ai-security/sdks/typescript**
