# Darkhunt telemetry for JS/TS

[![License: Apache 2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](./LICENSE)
[![CI](https://github.com/darkhunt-security/darkhunt-telemetry-ts/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/darkhunt-security/darkhunt-telemetry-ts/actions/workflows/ci.yml)
[![Quality Gate Status](https://sonarcloud.io/api/project_badges/measure?project=darkhunt-security_darkhunt-telemetry-ts&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=darkhunt-security_darkhunt-telemetry-ts)
[![Reliability Rating](https://sonarcloud.io/api/project_badges/measure?project=darkhunt-security_darkhunt-telemetry-ts&metric=reliability_rating)](https://sonarcloud.io/summary/new_code?id=darkhunt-security_darkhunt-telemetry-ts)
[![Security Rating](https://sonarcloud.io/api/project_badges/measure?project=darkhunt-security_darkhunt-telemetry-ts&metric=security_rating)](https://sonarcloud.io/summary/new_code?id=darkhunt-security_darkhunt-telemetry-ts)
[![Known Vulnerabilities](https://snyk.io/test/github/darkhunt-security/darkhunt-telemetry-ts/badge.svg)](https://snyk.io/test/github/darkhunt-security/darkhunt-telemetry-ts)

TypeScript SDK for sending LLM traces, generations, and observations to the [Darkhunt platform](https://app.darkhunt.ai) for persistence and security data enrichment. Built on OpenTelemetry primitives. The SDK sends values as you give them; masking of PII happens server-side in the Darkhunt platform on ingest.

It can also **enforce**: [`guard()`](#guard-tool-calls-guard) asks Darkhunt before a tool runs and before its output is used, so dashboard rules can block it — optionally [through Microsoft AGT](#microsoft-agent-governance-toolkit-optional-experimental). [`checkInput` / `checkOutput`](#guard-the-request-and-the-answer) do the same for the request before the agent sees it and the answer before the user does.

> 🤖 **Skip the manual wiring** — if you use Claude Code, install the Darkhunt plugin once:
>
> ```
> /plugin marketplace add darkhunt-security/darkhunt
> /plugin install darkhunt-telemetry@darkhunt
> ```
>
> Then tell Claude _"add Darkhunt telemetry to this service"_ and the [`darkhunt-telemetry-integration`](https://github.com/darkhunt-security/darkhunt-telemetry-ts/blob/main/plugins/darkhunt-telemetry/skills/darkhunt-telemetry-integration/SKILL.md) skill auto-invokes and does steps 1–5 below for you.
>
> The same skill works in **Amp** and **OpenCode**:
>
> - **Amp:** run `amp skill add darkhunt-security/darkhunt-telemetry-ts/plugins/darkhunt-telemetry` in your repo root. Add `--global` to use it in every project; run it again with `--overwrite` to update.
> - **OpenCode** (1.17.12 or later): add `"skills": { "urls": ["https://raw.githubusercontent.com/darkhunt-security/darkhunt-telemetry-ts/main/plugins/darkhunt-telemetry/skills/"] }` to `opencode.json`, then restart OpenCode. New versions of the skill arrive on their own.
>
> In either, start your prompt with _"Use the darkhunt-telemetry-integration skill."_

### Added the Darkhunt marketplace from this repository?

Earlier versions of this README had you add the marketplace from `darkhunt-security/darkhunt-telemetry-ts`. It is called `darkhunt`, the same as the new catalogue, so adding `darkhunt-security/darkhunt` fails with _"its source doesn't match its extraKnownMarketplaces entry"_ (Claude Code) or _"already added from a different source"_ (Codex). Keep the marketplace you have. To get `darkhunt-guard` from it, refresh it first, in a terminal.

Claude Code:

```bash
claude plugin marketplace update darkhunt
claude plugin install darkhunt-guard@darkhunt
```

Codex:

```bash
codex plugin marketplace upgrade darkhunt
codex plugin add darkhunt-guard@darkhunt
```

Then start a new session and run `/darkhunt-guard:setup`. Don't remove the marketplace to switch to the new one: in Claude Code that also uninstalls the plugins you got from it and deletes their saved options.

---

## Get started

**Prerequisite — set up your project in Darkhunt.** Open the [Get started page](https://app.darkhunt.ai/get-started?flow=tool) in the Darkhunt dashboard to copy your `tenantId`, `workspaceId`, and `applicationId`, then create an API key (`dh-...`) by following [Creating an API key](https://docs.darkhunt.ai/darkhunt-ai-security/api-keys#creating-an-api-key). Set them in the environment as `DARKHUNT_TENANT_ID`, `DARKHUNT_WORKSPACE_ID`, `DARKHUNT_APPLICATION_ID`, and `DARKHUNT_API_KEY` — the SDK reads them automatically.

### 1. Install

```bash
npm install @darkhunt-security/telemetry
```

> Requires Node `^18.19.0 || >=20.6.0` and an ESM project (`"type": "module"` in `package.json`). For CommonJS consumers, use dynamic `import()` or migrate to ESM.

### 2. Create a singleton module

The SDK holds a global `TracerProvider`, so instantiate it **exactly once** per process. Put it in a dedicated module that the rest of your app imports.

```ts
// src/telemetry.ts
import { DarkhuntTelemetry } from '@darkhunt-security/telemetry';

// Reads DARKHUNT_API_KEY, DARKHUNT_TENANT_ID, DARKHUNT_WORKSPACE_ID,
// and DARKHUNT_APPLICATION_ID from the environment.
export const dh = new DarkhuntTelemetry();
```

Pass options explicitly if you need to override any of these (e.g. multi-tenant routing where `tenantId` varies per request — see [Common patterns](#common-patterns)).

Import `dh` wherever you need to open a trace. Don't `new DarkhuntTelemetry()` again — a second provider will silently shadow the first.

### 3. Wrap your LLM calls

The SDK has two concepts you'll use:

- **`trace`** — one user-facing operation (a request, a chat session, a job). Open it at the entry point.
- **`generation`** — one LLM call inside a trace. Records model, input, output, token usage, cost.

```ts
// src/handlers/chat.ts
import { dh } from '../telemetry.js';

export async function handleChat(req, res) {
  const trace = dh.trace({
    name: 'chat',
    sessionId: req.sessionId,
    userId: req.user.email,
  });

  const gen = trace.generation('answer', {
    model: 'claude-opus-4',
    modelProvider: 'anthropic',
    input: [{ role: 'user', content: req.body.message }],
  });

  try {
    const reply = await yourLlmCall(req.body.message); // your existing client
    gen.end({ output: reply.content, usage: reply.usage });
    res.json({ reply: reply.content });
  } catch (err) {
    gen.end({ level: 'ERROR', statusMessage: String(err) });
    throw err;
  } finally {
    trace.end();
  }
}
```

Add `modelProvider` next to `model` to record who served the model. Use the OpenTelemetry names where one exists (`openai`, `anthropic`, `aws.bedrock`, `gcp.vertex_ai`, `azure.ai.openai`), and leave it out when you don't know. The dashboard shows it as "Model provider", and Darkhunt uses it to look up the price. It can be replaced later but not removed, so if a fallback may serve the call, set it in `end()`.

The three _routing fields_ — `tenantId`, `workspaceId`, `applicationId` — are how the platform partitions data. They're set once on the client in step 2 and inherited by every trace. If any is missing when `dh.trace()` is called, it throws — fail-fast is the design.

> **⚠️ Set `sessionId` and `userId` on every trace.** They're not technically required (the SDK won't throw without them), but the platform's two main value-adds depend on them:
>
> - **Visualization** — traces sharing a `sessionId` render as one conversation timeline in the dashboard. Without it, every turn of a multi-turn chat appears as a disconnected trace and the conversation view is unusable.
> - **Guardrails & anomaly detection** — Darkhunt's policies key off `userId` to attribute behavior to a specific end-user (rate limits, abuse detection, per-user policy decisions). Without it, guardrails can only operate at the application level and lose the per-user signal.
>
> Pick the right identifier for each:
>
> - **`sessionId`** — the _same_ value across every turn of one logical conversation. A browser session cookie, a chat thread ID, a conversation UUID created at session start. **Not** a fresh-per-request UUID — that fragments the conversation into one-trace "sessions" and defeats the purpose.
> - **`userId`** — stable per end-user. The authenticated account ID, email, or auth subject claim. Stays the same across sessions for the same person.

### 4. Drain the buffer on shutdown

Telemetry is batched in memory and exported asynchronously. If your process exits with a full buffer, those traces are lost. The constructor handles natural process exit automatically, but **long-running servers must wire up signal handlers**:

```ts
// src/index.ts
import { dh } from './telemetry.js';

const server = app.listen(3000);

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.once(sig, async () => {
    server.close();
    await dh.shutdown(); // flushes, then tears down
    process.exit(0);
  });
}
```

For one-shot scripts (CLI tools, cron jobs), `await dh.flush()` before returning is enough — the auto-registered `beforeExit` hook handles teardown.

### 5. Verify it worked

Run your service, exercise the path that opens a trace, then open **[app.darkhunt.ai/tracing](https://app.darkhunt.ai/tracing)** — incoming traces appear in the timeline. The default flush interval is `5s`, so wait a few seconds (or trigger graceful shutdown) if you don't see them immediately.

If nothing shows up, the most common causes are: missing `DARKHUNT_API_KEY` in the runtime env, wrong `tenantId` / `workspaceId` / `applicationId` (data lands in the wrong scope), or the process killed with `SIGKILL` before the buffer flushed.

---

## Common patterns

| If you're building...    | You'll want...                                                                                                   |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| **Multi-turn chat**      | One trace per session, one `generation()` per turn — keeps the conversation rendered as a single timeline        |
| **Streaming responses**  | Set `completionStartTime` via `gen.update()` when the first token arrives — backend splits TTFT vs stream time   |
| **Multi-tenant routing** | Leave routing fields off the client, pass them per-trace from the request context                                |
| **Recording errors**     | Pass `level: 'ERROR'` and `statusMessage` to `gen.end()` — the dashboard surfaces failures and reliability stats |

Worked examples for each: [full SDK guide](https://docs.darkhunt.ai/darkhunt-ai-security/sdks/typescript#examples).

## Multi-agent topology (agent handoffs)

If you run **multiple agents that hand off to each other**, Darkhunt reconstructs the
**agent topology** — a graph of who handed off to whom — plus per-agent cost, models,
loops, and policy hits. Give **each agent its own `serviceName`** (that's the node identity),
or, when several agents share one process, name them per trace with
[`agent`](#several-agents-in-one-process).
Two things build the graph: **nesting** (draws the edges) and **handoff tokens** (the data flow).

### 1. Nest each agent's trace under its caller — this is what draws the edges

> **The platform reconstructs the topology from the `parentSpanId` cross-service chain** — each
> agent's entry span must be a **child of its caller's span**. If every agent opens its own root
> trace and you only wire span links, the nodes render as **disconnected islands**. So you must nest.

Nesting relies on `context.with()`, which needs a global OTel context manager. The SDK builds its
own `TracerProvider` (and never registers it globally, so it won't hijack a host app's OTel), so
**as of v0.5.4 constructing a `DarkhuntTelemetry` client automatically registers the global context
manager + W3C propagator for you** — nothing to wire up. (It's idempotent and won't override a
context manager your app already installed.)

If your app manages its own OTel context, opt out with `new DarkhuntTelemetry({ registerContextManager: false })`
(or `DARKHUNT_REGISTER_CONTEXT_MANAGER=false`) and register your own — or call the SDK's helper
explicitly: `import { registerOtelContextGlobals } from '@darkhunt-security/telemetry'`.

Each agent's trace must be created **as a child of its caller**. The caller's token is its
`handoffToken()` (a W3C traceparent). **As of v0.5.6 `dh.trace(...)` does this for you: when you
pass `handoffFrom`, the root span is automatically parented under `handoffFrom[0]`** (the direct
upstream) — it gets a `parentSpanId`, shares the caller's trace, and `handoffFrom[1..]` stay as
fan-in links. No `context.with(...)` wrapper needed; just thread the tokens (§2). `handoffFrom[0]`
also remains an `agent_handoff` link, so both the parent chain and the markers are present.

```ts
// src/telemetry.ts
import { DarkhuntTelemetry } from '@darkhunt-security/telemetry';

export const dh = new DarkhuntTelemetry();
// dh.trace({ handoffFrom: [callerToken] }) already nests under the caller — call it directly.
```

> **Upgrading from an earlier version?** If you wrote an `openTrace` wrapper that did the
> `propagation.extract` + `context.with` dance by hand, you can delete it and call `dh.trace(...)`
> directly — the SDK now absorbs the nesting. Keeping the wrapper is harmless (it just re-extracts
> the same context), but it's no longer required.

### 2. Thread the handoff tokens along your data flow

Expose a token upstream, consume it downstream. `handoffFrom[0]` is the **parent edge**; the rest
are **fan-in** links:

```ts
// Upstream agent — return its handoff token so downstream agents nest under it.
function research(input) {
  const trace = dh.trace({
    name: 'research',
    sessionId: input.taskId,
    userId: input.userId,
    handoffFrom: input.handoffFrom, // auto-nests under handoffFrom[0]
  });
  // ...tool spans / generations...
  return { facts, handoff: trace.handoffToken() }; // opaque, serialisable string
}

// Downstream agent — declare who handed off to it.
function analyst(input, research, quant) {
  const trace = dh.trace({
    name: 'analyst',
    handoffFrom: [research.handoff, quant.handoff], // [0] research → parent edge; quant → fan-in link
    sessionId: input.taskId,
    userId: input.userId,
  });
  trace.generation('analyze', { model, startTime }); // an LLM call → this node renders as an "Agent"
  // ...
}
```

Thread the token wherever you pass an agent's output as the next agent's input. Cross-process
(Temporal / queues / HTTP)? The token is a plain string; put it in the workflow arg / message /
header. `handoffFrom` also accepts OTel `Context`s, and each entry becomes an `agent_handoff`
span link (the SDK tags them for you).

### 3. Give the orchestrator/gateway span CONTENT, or its node disappears

The backend keeps only spans with a generation or a **tool** — a contentless root trace is
dropped, so a gateway that just opens a root and fans out **vanishes** (and its children lose
their root edge). Emit a **tool span** on it and hand off from _that_ span:

```ts
const root = dh.trace({ name: 'gateway', sessionId, userId });
const dispatch = root.span('dispatch', {
  observationType: 'tool',
  toolName: 'dispatch',
  input: { task },
});
// Hand off from the SPAN, not the trace root — `Span.handoffToken()` (≥ 0.5.5), the
// span-level counterpart to `Trace.handoffToken()`, both produced via the OTel propagator.
const handoff = dispatch.handoffToken(); // → pass into the first agent's handoffFrom
```

### Several agents in one process

The node identity above is the OTel Resource `service.name`, which is fixed per
`TracerProvider` — i.e. per client. So a process hosting several **logical** agents
behind one shared client renders as a single node named after the process.

When that's your shape, name the agent **per trace** instead. One client, one
provider, one Resource:

```ts
export const dh = new DarkhuntTelemetry({ serviceName: 'alludium-web' });

const research = dh.trace({
  agent: 'research', // ← the topology node for this trace
  name: 'research.run',
  sessionId, // ← must be shared across the agents in one run (see below)
  tenantId,
  workspaceId,
  applicationId,
});

const scoring = dh.trace({
  agent: 'deal-scoring',
  name: 'score.deal',
  sessionId, // ← same session
  handoffFrom: [research.handoffToken()],
  tenantId,
  workspaceId,
  applicationId,
});
```

`agent` emits `service.name` as a **span** attribute on the root and on every child
span. The backend resolves a trace group's identity from merged attributes, where
span attributes outrank the Resource — so each agent becomes its own node while
`serviceName` stays the fallback for traces that don't set it.

This composes with [multi-tenant routing](#common-patterns): `agent` and the routing
fields are independent, so a host serving many customers from one process passes
**both** per trace — `tenantId` / `workspaceId` / `applicationId` from the request
context, `agent` from whichever logical agent is running (exactly as above). Only
`serviceName` stays on the client.

Two consequences worth knowing before you adopt it:

> **An agent-scoped trace is always a new root.** Identity is resolved once per
> trace id, so two agents sharing a trace would collapse onto whichever name merged
> first. To make that impossible, passing `agent` ignores both `handoffFrom[0]` and
> any ambient active span when parenting. `handoffFrom` still records every upstream
> as an `agent_handoff` **link**, and links are what the topology walks to draw the
> edge — so the graph is unchanged; the cross-agent `parentSpanId` chain is what you
> give up. (A trace then covers one agent's slice rather than the end-to-end request.)

> **Share `sessionId` across the agents in one run.** With the parent chain gone,
> edges come from links alone, and links resolve **within a session**. Different
> sessions, no edge.

Use a small, stable set of values (`'research'`, `'deal-scoring'`) — never a request
id or anything derived from user input. Each distinct value is a permanent topology
node.

### One run recorded by several processes

A run is normally one `dh.trace(...)`, held by the process that opened it until it ends. A
run whose steps are spread over several processes has no such process: a Temporal workflow's
activities land on whichever worker is free, and a span cannot be handed from one to another.
If each opens a trace of its own, one run is recorded as several.

So give the run its token **before** anything is recorded, and hand it to everyone:

```ts
import { traceToken } from '@darkhunt-security/telemetry';

// 1. Whatever starts the run makes its token. `within` is the upstream it answers, if any.
//    In a Temporal workflow, import it from '@darkhunt-security/telemetry/temporal/workflow'
//    and pass uuid4(), which replays to the same value.
const token = traceToken(crypto.randomUUID(), upstreamToken);

// 2. Each process records its steps under the token. Nothing is held open:
//    there is no span for the run here, and `end()` does nothing.
const run = dh.joinTrace({ token, name: 'conversation', sessionId, userId });
run.generation('model call', { model }).end({ outputMessages, usage });

// 3. Whoever knows when the run began and ended records the run itself, once.
dh.trace({
  token,
  name: 'conversation',
  sessionId,
  userId,
  handoffFrom: [upstreamToken], // nests under it: the token was made within its trace
  startTime: began,
}).end();
```

Every step is then a child of the one run span, whichever process recorded it and in
whichever order they were sent.

- Pass `name`, `sessionId`, `userId` and the routing fields the same to every `joinTrace` and
  to the `trace` that closes the run: each step carries what its own process said.
- Record the run itself **exactly once**. Until it is, its steps have a parent that was not
  sent yet; a run that is never closed leaves them without one.
- `traceToken` only computes: the same seed gives the same token, so a retry names the same run.

### What the graph shows — and how each shows up

| You'll see…                               | …when                                                                                                                                                      |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Agent** (reasons; carries model + cost) | the node emits ≥1 `trace.generation(...)` — **including "boilerplate" LLM calls**, or their (possibly misplaced) cost stays hidden                         |
| **Worker** (deterministic; no cost)       | the node only calls tools, no generations — it can't be jailbroken/injected, so it's marked distinctly                                                     |
| **`↻ ×N`** self-loop                      | the agent was invoked N>1 times (a retry / N rounds) — **automatic** from the invocation count                                                             |
| **`↺` loop** between two agents           | a genuine **2-agent back-edge**: on a retry / second pass add the _prior_ agent to `handoffFrom` (e.g. `verify → remediation`, or `bull ⇄ bear` rebuttals) |
| per-agent **model + cost**                | set `model` + `usage` on that agent's `generation()`                                                                                                       |

### Best practices

- **Nest, don't just link.** Pass `handoffFrom` to `dh.trace(...)` — it auto-nests under
  `handoffFrom[0]` (§1). Span links **alone** leave nodes disconnected — the `parentSpanId` chain is
  what draws the edges.
- **Give the orchestrator/gateway span content** (a tool span, §3) or its node is dropped.
- **Link to the REAL producer, not the orchestrator.** Thread the token where output→input. Linking
  a downstream agent back to the orchestrator (because it _spawned_ it) draws a plausible-but-wrong
  graph — e.g. an `advisor` that consumes `geodata`'s forecast must link to `geodata`, not the coordinator.
- **Deep repeated loops → self-loops, NOT per-round back-edges.** For an N-round loop over M agents
  (e.g. a 12-round panel of 3 reviewers), link **every** round's agents to the SAME stable upstream so
  they render as clean `↻ ×N` self-loops. Linking each round back to the prior round's output emits a
  tangle of back-edges. Reserve back-edges for genuine **2-agent** cycles.
- **Link to the entry span, never a throwaway span.** `handoffToken()` targets the always-exported
  root span; a short-lived helper span you `.end()` immediately can be dropped → **dangling link**.

> **Reference integration.** The [`temporal-demo`](https://github.com/darkhunt-security) multi-agent
> example wires all of this across 6 domains (fan-out, fan-in, retry/debate cycles, deep loops) over
> several transports (Temporal, HTTP, Redis queue, LangGraph, in-process) — see its `src/telemetry.ts`
> (`openTrace`) and `src/domains/*/` (per-transport handoff threading).

## Configuration

Every option resolves as **constructor argument > env var > default**. The most common subset:

| Option            | Env var                                       | Default                             |
| ----------------- | --------------------------------------------- | ----------------------------------- |
| `apiKey`          | `DARKHUNT_API_KEY`                            | _(required)_                        |
| `baseUrl`         | `DARKHUNT_BASE_URL`                           | `https://api.darkhunt.ai/trace-hub` |
| `serviceName`     | `DARKHUNT_SERVICE_NAME` / `OTEL_SERVICE_NAME` | library name                        |
| `enabled`         | `DARKHUNT_ENABLED`                            | `true`                              |
| `flushAt`         | `DARKHUNT_FLUSH_AT`                           | `20` records                        |
| `flushIntervalMs` | `DARKHUNT_FLUSH_INTERVAL`                     | `5s`                                |
| `idGenerator`     | _(none)_                                      | random ids                          |

> **Setting `baseUrl` for a non-prod environment.** It must be the **ingest API
> host**, not the dashboard, **and include the `/trace-hub` path** — the SDK posts
> to `{baseUrl}/otlp/t/{tenantId}/v1/traces`, and the gateway routes the
> `/trace-hub` prefix to the ingest service. Use `api…darkhunt.ai/trace-hub`, not
> `app…darkhunt.ai`:
>
> - ✅ `https://api.darkhunt.ai/trace-hub` (prod, the default)
> - ✅ `https://api-<env>.darkhunt.ai/trace-hub` (e.g. `https://api-seth-dev.darkhunt.ai/trace-hub`)
> - ❌ `https://app.darkhunt.ai` — the dashboard host redirects POSTs (→ 405)
> - ❌ `https://api-<env>.darkhunt.ai` — missing `/trace-hub` → **404**

> **Identifying services / agents.** `serviceName` sets the OTel Resource
> `service.name`, the standard way to identify which producer emitted a span.
> In a multi-service or multi-agent system, give **each process its own**
> `serviceName` (e.g. `weather.coordinator`, `weather.geodata`) — the platform
> records it per span so you can distinguish, group, and filter by service.
> Since the Resource is per-`TracerProvider` (i.e. per client/process), distinct
> names require distinct processes/clients, not a single shared instance.
>
> **Several agents in one process?** Use [`agent`](#several-agents-in-one-process)
> on the trace instead — it names the topology node per trace, so one shared
> client can still surface each logical agent as its own node.

> **Ids of your own.** `idGenerator` takes an OpenTelemetry `IdGenerator`, which makes
> this client's trace and span ids. Derive them from your source records when the same
> records may be sent twice, so that a second copy has the same ids as the first. Ids
> must be 32 (trace) and 16 (span) lowercase hex digits and not all zeros. A trace
> opened with a `token` keeps the ids the token names. The option applies only to the
> tracer this client builds, not to a disabled client or a tracer of your own.

Full table, all routing-field env vars, and per-option behavior: [docs.darkhunt.ai/darkhunt-ai-security/sdks/typescript#configuration](https://docs.darkhunt.ai/darkhunt-ai-security/sdks/typescript#configuration).

## Data masking

The SDK does not mask data. Inputs, outputs, messages, names, tags, metadata and status messages are sent verbatim; masking of PII happens server-side in the Darkhunt platform on ingest.
Server-side masking covers inputs, outputs, messages, system prompts, tool calls, span names and status messages; **metadata values, tags and routing IDs are stored as sent**, so keep secrets and PII out of them.

## Guard tool calls (`guard`)

`guard()` asks Darkhunt before a tool runs, and before its output is used, so the
rules in the Darkhunt dashboard can **stop** a call, not only record it. Each
guarded call makes up to two checks against the guardrail manager's `/verify`:

- **`TOOL_CALL`**, with the arguments, before the function runs. A block means
  the function never runs.
- **`TOOL_RESULT`**, with what it returned (`after: true`, the default). A block
  means it ran but its output is withheld.

A rule can also **mask** part of either, such as a card number, and let the rest
through: see **Masking** below.

```ts
import { configureGuard, guard } from '@darkhunt-security/telemetry';

configureGuard({ mode: 'enforce', fail: 'open' }); // or DARKHUNT_GUARD_* env vars

// Wrap the function you hand to your framework's tool helper.
const sendReferral = guard(async function send_referral(input: { to: string; message: string }) {
  /* ... */
});

await trace.activate(() => runAgent()); // the run the checks belong to (session, user, routing)
```

It wraps the function itself, so it works with any framework (or none). The
guarded function is **always async**, because the checks are network calls. Each
check is recorded as a `guardrail` span under the tool's span; an existing span
for the same tool is reused rather than nested. The request carries that span's id
and its trace id, so the rule event in Darkhunt points at its place in the trace.

**Arguments sent.** By default this is the **first argument** when it is a plain
object, which is the usual tool-input shape: later arguments are typically
framework context and are left out. With no arguments it is `{}`; otherwise
`{ args: [...] }`. Pass `args: (...a) => ({ ... })` to choose.

**What the caller gets on a block (`onDeny`):**

| `onDeny`             | Result                                                                      | For                                          |
| -------------------- | --------------------------------------------------------------------------- | -------------------------------------------- |
| `'return'` (default) | a string: _"Blocked by Darkhunt: \<rule\>. The \<tool\> tool was not run."_ | tools a model calls: it reads the refusal    |
| `'throw'`            | a `DarkhuntBlockedError` (with `.verdict`)                                  | code paths that cannot continue              |
| a function           | its return value, given the `Verdict` (e.g. `() => []`)                     | pipelines that can continue without the data |

**Modes and failure.** `off` makes no calls. `shadow` (the default) checks and
records but never blocks: a DENY is recorded as _"Would block (shadow)"_.
`enforce` blocks on DENY. When Darkhunt does not answer (timeout, network,
HTTP error), `fail: 'open'` lets the call through and `fail: 'closed'` blocks
it. Enforce mode **requires** an explicit `fail`.

| Option (`configureGuard({...})`)             | Env var                                       | Default                                     |
| -------------------------------------------- | --------------------------------------------- | ------------------------------------------- |
| `url`                                        | `DARKHUNT_GUARD_URL`                          | `https://api.darkhunt.ai/guardrail-manager` |
| `apiKey`                                     | `DARKHUNT_API_KEY`                            | —                                           |
| `tenantId` / `workspaceId` / `applicationId` | `DARKHUNT_TENANT_ID` / …                      | taken from the current trace first          |
| `mode`                                       | `DARKHUNT_GUARD_MODE`                         | `shadow`                                    |
| `fail`                                       | `DARKHUNT_GUARD_FAIL`                         | — (required for `enforce`)                  |
| `callTimeoutMs` / `resultTimeoutMs`          | `DARKHUNT_GUARD_TIMEOUT_CALL` / `_RESULT` (s) | `1500` / `5000` ms                          |
| `maxResultBytes`                             | `DARKHUNT_GUARD_MAX_RESULT`                   | `65536` (larger results are sent truncated) |
| `headers`                                    | `DARKHUNT_GUARD_HEADERS` (`K=V,K2=V2`)        | —                                           |
| `context`                                    | —                                             | — (used when the trace says none)           |
| `onVerdict`                                  | —                                             | — (called with every `Verdict`)             |

**Roles.** A rule can be written for people with a role, or for everybody but them.
Say which roles the person has on the trace, and every check of that run carries them:

```ts
const trace = dh.trace({ name: 'chat', sessionId, userId, userRoles: ['administrator'] });
```

They are your application's word for the person, like `userId`: Darkhunt cannot check
them. A check carries at most 20 roles of 1 to 64 characters each; others are left out
with a warning. Roles are sent with checks only and are not recorded on spans. Each
trace names its own: one opened from a handoff does not inherit them, and a check
made outside a trace carries none.

**Context.** A rule can also read what your application knows about the situation, such
as who can see the answer. Say it on the trace, by names of your own, and a condition
reads it as `context.<name>` (`context.conversation==channel`):

```ts
const trace = dh.trace({ name: 'chat', sessionId, userId, context: { conversation: 'channel' } });
```

A value is a string, a number, a boolean, or a list of those. A check carries at most
20 names of 1 to 64 letters, digits, `_`, `-` or `.`, starting with a letter, with at
most 20 values each and strings of at most 256 characters; anything else is left out with
a warning. Like roles, it is your application's word, goes with checks only, and is
not recorded on spans. `configureGuard({ context })` is what a check says when its trace
says nothing, or there is no trace; a trace's own `context` replaces it whole.

**Approval.** A rule in the dashboard can deny a call until somebody approves it
("Requires approval"). An approval is itself a rule ("Approved") that names who it is
for and when it ends. The verdict says which case you are in:

| On the `Verdict`   | Meaning                                                                                        |
| ------------------ | ---------------------------------------------------------------------------------------------- |
| `requiresApproval` | the call was denied, and an approval would let it through. `false` if any rule denies outright |
| `approvalRules`    | the matched rules that ask for approval                                                        |
| `exceptedRules`    | the call went through because of an approval: the rules it got past, the approval, and its end |

```ts
const sendRefund = guard(send_refund, {
  onDeny: (verdict) => (verdict.requiresApproval ? askAnAdministrator(verdict) : refusal(verdict)),
});
```

The default refusal ends with _"It needs approval."_ in that case. Asking for the
approval, and recording it as a rule, is your application's part.

**Masking.** A rule in the dashboard can mask what it finds and let the call go on. In
`enforce` mode `guard()` then uses the masked content by itself: the function runs with
the masked arguments, the caller gets the masked result, and the tool span `guard()`
opened records those instead of the originals. In `shadow` nothing is replaced, and the
check is recorded as _"Would mask (shadow)"_.

- **Arguments:** the masked object replaces the first argument, and later ones stay. For
  positional arguments, each masked one is replaced in place. With your own `args`, say
  how they go back with `applyArgs`; without it, such a rule blocks the call:

  ```ts
  const send = guard(sendMessage, {
    name: 'send_message',
    args: (to, text) => ({ to, text }),
    // Throw when there is no exact way back: the call is then blocked.
    applyArgs: (masked, to) => [to, String(masked.text)],
  });
  ```

- **Results your code reads:** the masked result has the original's shape, but an id in it
  may be a marker now, and one over the size limit is an object of another shape. Say what
  the caller gets with `applyResult: (masked, original) => ...`, and throw when your code
  cannot go on with it: the result is then withheld, as by a rule that denies.
- **What comes back is plain JSON.** Where something was masked in a result or an argument
  object, a `Date` in it is a string and a function is gone.
- **Size:** a result over `maxResultBytes` is checked by its beginning. Masked, the caller
  gets that masked beginning, as `{ truncated: true, bytes, head }`, and not the original.
- **A masked answer without the masked content blocks,** whatever the fail mode is.
- On the `Verdict`: `masked` is the content used, `maskedFindings` the names of what was
  masked (`credit_card`), never a value.

Notes:

- **Name tools the way your rules match them**: `guard(fn, { name: 'db.get_patient' })`.
  The default is the function's name, and anonymous functions must be named.
- **Call guarded tools inside the run.** `trace.activate(fn)` makes the trace
  current without ending it, and `startActiveSpan` / `startActiveGeneration` do
  the same for their span. Outside a run the checks still go out on the
  configured routing, but carry no session.
- **The current run comes from the active OTel context.** That needs the context
  manager, which the client registers by default.

## Guard the request and the answer

`checkInput` sends the request to `/verify` at the `INPUT` stage before the agent
sees it, and `checkOutput` sends the answer at `OUTPUT` before the user does. They
use the same configuration as `guard()`: mode, fail mode, routing, `onVerdict`, and
a `guardrail` span under the current trace. Stopping the work is up to you, since
only your code knows what "don't run the agent" or "don't show the answer" means:

```ts
import { checkInput, checkOutput, refusal } from '@darkhunt-security/telemetry/guard';

return trace.activate(async () => {
  const verdict = await checkInput(request);
  if (verdict.blocked) return refusal(verdict); // "Blocked by Darkhunt: <rule>. The request was not processed."
  const answer = await runAgent(request);
  const out = await checkOutput(answer);
  return out.blocked ? refusal(out) : answer;
});
```

- **Pass messages for context:** `checkInput([{ role: 'system', content: ... }, { content: request }])`.
  A plain string is sent as one `user` (input) or `assistant` (output) message.
- **Outside a trace:** `checkOutput(answer, { sessionId })` files the check under a
  run you have already handed off (a gateway checking the answer afterwards).
- **Budget:** content is classified by a model, so these checks use
  `resultTimeoutMs`, not the tighter `callTimeoutMs`.
- **Size:** only the first `maxResultBytes` of each message are sent, as with a tool
  result; anything after that is not checked. Raise the cap
  (`DARKHUNT_GUARD_MAX_RESULT`) if your requests or answers can be longer.
- **Act on `verdict.blocked`,** as with tools: a DENY in `shadow` mode is `denied`
  but not `blocked`.
- **Masking is opt-in here,** since only your code can use the masked text. Pass
  `acceptsMasked: true` and use `verdict.maskedText` (or `verdict.masked.messages` when
  you passed messages) in place of your own. Without it, a rule that masks blocks:

  ```ts
  const out = await checkOutput(answer, { acceptsMasked: true });
  return out.blocked ? refusal(out) : (out.maskedText ?? answer);
  ```

  A text over the size limit is sent cut, ending in `[truncated: N bytes]`; its masked
  text is that cut one, so what was not checked is not shown. `maskedText` is
  `undefined` in `shadow`, where nothing is replaced.

## Microsoft Agent Governance Toolkit (optional, experimental)

If your agents already use Microsoft's
[Agent Governance Toolkit](https://github.com/microsoft/agent-governance-toolkit)
(AGT), Darkhunt can be the policy behind it. AGT's Agent Control Specification
(ACS) runtime stops an agent at intervention points and asks a policy for a
verdict. `DarkhuntPolicy` answers `pre_tool_call` and `post_tool_call` with
`/verify`, so the decisions follow the same dashboard rules, enforcement log and
`guardrail` spans as `guard()`.

```bash
npm install agent-control-specification@0.3.1-beta.0   # AGT's latest official release (v4.1.0)
```

```yaml
# agt.yaml
agent_control_specification_version: 0.3.1-beta
metadata: { name: my-agent }
policies:
  darkhunt: { type: custom, adapter: darkhunt }
intervention_points:
  pre_tool_call: { policy: { id: darkhunt }, policy_target: $.tool_call.args }
  post_tool_call: { policy: { id: darkhunt }, policy_target: $.tool_result }
annotators: {}
```

```ts
import { AgentControl } from 'agent-control-specification';
import {
  DarkhuntPolicy,
  agtTool,
  checkToolPoint,
  runGoverned,
} from '@darkhunt-security/telemetry/agt';

const control = AgentControl.fromPath('agt.yaml', undefined, new DarkhuntPolicy());

const getHoldings = agtTool(control, async function get_holdings(input: { householdId: string }) {
  /* ... */
}); // a tool function

// a loop that dispatches tools by name:
const out = await runGoverned(control, call.name, call.input, () => run(call));

// allow/deny hooks only:
const refusal = await checkToolPoint(control, 'pre_tool_call', toolName, toolInput);
```

What to know:

- **Pin the version.** `DarkhuntPolicy` reads the guard configuration above.
  AGT is an **optional** peer dependency, pinned to `0.3.1-beta.0` because its
  spec is a pre-release and may change between versions. Manifests must
  declare `agent_control_specification_version: 0.3.1-beta`. Prebuilt binaries
  ship for Linux, macOS and Windows.
- **AGT's framework adapters don't cover tools.** They guard a run's input and
  output, not the tools inside it. Put `agtTool` / `runGoverned` where your
  tools are dispatched.
- **The run is handed over for you.** ACS calls the policy back from its native
  runtime, where the caller's async context is gone. `agtTool`, `runGoverned`
  and `checkToolPoint` pass the current run through. With AGT's own adapters,
  put the session and the person in the snapshot's `envelope` (`session.id`,
  `user.id`, `user.roles`).
- **A rule that masks denies here.** AGT gives the policy no way to put masked content in
  the place of the original.
- **`DarkhuntPolicy` never rejects.** ACS turns a dispatcher error into a deny,
  so the plug-in applies your `fail` mode itself.
- **Only `allow`, `deny` and `warn` are mapped.** ACS's `transform` (redact) has
  no Darkhunt equivalent yet. A call that needs approval comes back as `deny`,
  with a message that ends in _"It needs approval"_; it is not mapped to ACS's
  `escalate`. Observe-only matches and shadow-mode DENYs come back as `warn`.

## Documentation

- **[Full SDK guide](https://docs.darkhunt.ai/darkhunt-ai-security/sdks/typescript)** — configuration, lifecycle, API reference, 8 worked examples, architecture
- [Tracing dashboard](https://docs.darkhunt.ai/darkhunt-ai-security/tracing) — what the traces you ship look like in the Darkhunt UI

## Development

```bash
npm install
npm run dev          # tsx watch src/index.ts
npm run typecheck    # tsc --noEmit
npm run test         # node --import tsx --test
npm run lint         # eslint
npm run build        # tsc → dist/
```

## Contributing

All changes go through pull request — no direct pushes to `main`. Before opening a PR:

1. Read [`CONTRIBUTING.md`](./CONTRIBUTING.md) for the local dev loop, what's in/out of scope, the PR checklist, and DCO commit-signing requirements.
2. By participating you agree to the [Code of Conduct](./CODE_OF_CONDUCT.md). Report unacceptable behavior to `conduct@darkhunt.ai`.
3. Security vulnerabilities go through the private channel in [`SECURITY.md`](./SECURITY.md), **not** a public issue or PR.

## Releasing

Releases are cut by maintainers when a PR is merged to `main`. CI publishes `@darkhunt-security/telemetry@<base>-build.<run_number>` to npm — the base version lives in `package.json` and CI appends `-build.N` per run. Bumping the base (for breaking changes) is itself a PR.

## License

Apache 2.0. See [`LICENSE`](./LICENSE) and [`NOTICE`](./NOTICE) for third-party attributions.
