import {
  ROOT_CONTEXT,
  context as otContext,
  diag,
  propagation,
  trace as otTrace,
  type Context,
  type Span as OtelSpan,
  type SpanOptions as OtelSpanOptions,
  type TimeInput,
  type Tracer,
} from '@opentelemetry/api';
import { ATTR } from './attributes.js';
import { OBSERVATION_KEY } from './current.js';
import { startSpanAs } from './ids.js';
import {
  ActiveChildHost,
  applyMetadataAttrs,
  Generation,
  safeJsonStringify,
  Span,
  spanContextToToken,
  toOtelLinks,
  type GenerationOptions,
  type SpanOptions,
} from './span.js';
import { tokenIds, type TokenIds } from './token.js';
import type { GuardContext, Metadata, ObservationType } from './types.js';

/**
 * Opaque, serializable handle to an agent's entry (root) span — a W3C `traceparent`
 * under the hood. Produce one with {@link Trace.handoffToken} and pass it to a
 * downstream agent's {@link TraceArgs.handoffFrom} to record the A→B handoff.
 */
export type HandoffToken = string;

/** Parse a {@link HandoffToken} back into an OTel context carrying its span context —
 *  via the global propagator (`propagation.extract`), symmetric with the inject on the
 *  producing side. Falls back to direct parsing only if no global propagator is set. */
function tokenToContext(token: HandoffToken): Context | undefined {
  const ctx = propagation.extract(ROOT_CONTEXT, { traceparent: token });
  const sc = otTrace.getSpanContext(ctx);
  if (sc?.traceId && sc?.spanId) return ctx;
  const parts = token.split('-');
  if (parts.length < 4) return undefined;
  const [, traceId, spanId, flags] = parts;
  if (!traceId || !spanId) return undefined;
  return otTrace.setSpanContext(ROOT_CONTEXT, {
    traceId,
    spanId,
    traceFlags: Number.parseInt(flags ?? '01', 16) || 1,
    isRemote: true,
  });
}

/** Normalize `handoffFrom` entries (tokens or contexts) into OTel contexts. */
function toHandoffContexts(handoffFrom?: Array<HandoffToken | Context>): Context[] {
  if (!handoffFrom?.length) return [];
  const out: Context[] = [];
  for (const h of handoffFrom) {
    const ctx = typeof h === 'string' ? tokenToContext(h) : h;
    if (ctx) out.push(ctx);
  }
  return out;
}

/** What a trace's token says. A token that says nothing is the caller's mistake. */
function idsOf(token: HandoffToken): TokenIds {
  const ids = tokenIds(token);
  if (ids === undefined) {
    throw new TypeError(
      'DarkhuntTelemetry: `token` is not the token of a trace. Make one with traceToken().'
    );
  }
  return ids;
}

export interface TraceArgs {
  name?: string;
  /**
   * The token this trace is known by, made with {@link traceToken} before the trace
   * is recorded: {@link Trace.handoffToken} returns it.
   *
   * It is for a run that several processes record. Each records its steps under the
   * token with {@link DarkhuntTelemetry.joinTrace}, and none of them holds the trace
   * while the others work. The one that knows when the run began and ended records
   * the trace itself, with this, a `startTime` and `end()`: the steps the others
   * recorded are then its children, whichever was sent first.
   *
   * The trace is in the token's trace. Its root nests under `handoffFrom[0]` when
   * that is in the same trace, as it is for a token made `within` it. An upstream in
   * another trace stays an `agent_handoff` link and is not the parent.
   */
  token?: HandoffToken;
  /**
   * Routing fields. Required for spans to actually be routed and ingested.
   * Optional here because {@link DarkhuntTelemetry.trace} merges in defaults
   * from the {@code DarkhuntTelemetry} constructor / environment before
   * constructing the trace, and throws if any field is still missing after
   * the merge. If you construct {@link Trace} directly without going through
   * the client, the exporter will drop spans that lack these.
   */
  tenantId?: string;
  workspaceId?: string;
  applicationId?: string;
  assessmentRunId?: string;
  /**
   * Identifiers the dashboard groups, filters, and de-duplicates by exact match.
   * Do not put free-form text or user-controlled content (chat input, prompts,
   * query strings) here.
   */
  sessionId?: string;
  /** See {@link TraceArgs.sessionId}. */
  userId?: string;
  /** See {@link TraceArgs.sessionId}. */
  userEmail?: string;
  /**
   * The roles your application says the person has, such as `administrator`. Sent
   * with guard checks, where a rule's condition can read them; not recorded on spans.
   */
  userRoles?: string[];
  /**
   * What your application knows about the situation, by name, such as
   * `{ conversation: 'channel' }`. Sent with guard checks, where a rule's condition
   * reads it as `context.<name>`; not recorded on spans. See {@link GuardContext}.
   */
  context?: GuardContext;
  tags?: string[];
  metadata?: Metadata;
  release?: string;
  environment?: string;
  /**
   * Logical agent this trace belongs to — the **topology node identity**, for a
   * process that hosts several agents behind one client.
   *
   * Normally node identity is the OTel Resource `service.name`, which is fixed per
   * `TracerProvider` (i.e. per {@link DarkhuntTelemetry} instance), so one shared
   * client renders one node. Setting `agent` emits `service.name` as a **span**
   * attribute on the root and on every child span instead; the backend resolves a
   * trace group's identity from merged attributes where span attributes outrank the
   * Resource, so each agent surfaces as its own node. The client's `serviceName`
   * stays as the fallback for traces that do not set this.
   *
   * **This trace becomes a new root.** Identity is resolved once per trace id, so two
   * agents sharing a trace would collapse onto whichever name is merged first. To make
   * that unrepresentable, passing `agent` starts a fresh trace: the root is parented
   * under no one, ignoring both {@link TraceArgs.handoffFrom}[0] and any ambient active
   * span. `handoffFrom` still records every upstream as an `agent_handoff` **link**, and
   * links are what the topology walks to draw the edge — so the graph is unchanged, the
   * `parentSpanId` chain between agents is not.
   *
   * Because edges are then resolved from links alone, and links resolve **within a
   * session**, every agent in one logical run must share the same
   * {@link TraceArgs.sessionId}, or the handoff edge cannot be drawn.
   *
   * Use a small, stable set of values (`'research'`, `'deal-scoring'`) — never a
   * request id or anything derived from user input. Each distinct value is a permanent
   * node in the topology.
   *
   * Leave unset for a single-agent process and configure `serviceName` on the client.
   */
  agent?: string;
  /**
   * OTel span links on the trace **root span** — the upstream agents that handed
   * off to this one (multi-agent DAG). Pass each upstream span's `.context`, or a
   * remote context extracted from its `traceparent`. Supports fan-in.
   */
  links?: Context[];
  /**
   * Upstream agents that handed off to this one — the ergonomic front door for
   * multi-agent handoff links. Accepts each upstream's {@link Trace.handoffToken}
   * (a serializable string) or a raw {@link Context}; both become `agent_handoff`
   * span links on the root span. Supports fan-in. Sugar over {@link TraceArgs.links}.
   */
  handoffFrom?: Array<HandoffToken | Context>;
  /**
   * Observation type of the trace **root span**. Defaults to `'agent'` — the
   * root represents the agent/service turn this trace covers. Pass `'attack'`
   * for red-team traces. (Previously this was hardcoded to `'attack'`.)
   */
  observationType?: ObservationType;
  /**
   * Input the trace represents — e.g. the task/request the agent received.
   * Emitted as `darkhunt.observation.input`, so the root span carries
   * real content instead of being an empty container (which lets the backend
   * keep it and surfaces it in the timeline). Set the result via `output`,
   * {@link Trace.update}, or leave it and set it at the end.
   */
  input?: unknown;
  /** Output the trace produced — the agent's result. Emitted as
   *  `darkhunt.observation.output`. Can also be set later via {@link Trace.update}. */
  output?: unknown;
  /**
   * Backdated trace start. Pass the wall-clock start of the work the trace
   * represents (typically `Date.now()` captured before any awaited LLM call)
   * when the trace is opened *after* the work has already begun. Without it,
   * the recorded duration covers only the bookkeeping.
   */
  startTime?: TimeInput;
}

/**
 * What a process says of a run it records a share of: who and what the run is for,
 * which every step it records carries. What only the trace's own span says, such as
 * its input, its links and when it began, belongs to the process that records the
 * trace itself.
 */
export type JoinTraceArgs = Omit<
  TraceArgs,
  'token' | 'links' | 'handoffFrom' | 'observationType' | 'input' | 'output' | 'startTime'
> & {
  /** The run's token, from {@link traceToken}. */
  token: HandoffToken;
};

export interface TraceUpdateArgs {
  name?: string;
  tenantId?: string;
  workspaceId?: string;
  applicationId?: string;
  assessmentRunId?: string;
  /** See {@link TraceArgs.sessionId}. */
  sessionId?: string;
  /** See {@link TraceArgs.sessionId}. */
  userId?: string;
  /** See {@link TraceArgs.sessionId}. */
  userEmail?: string;
  /**
   * The roles your application says the person has, such as `administrator`. Sent
   * with guard checks, where a rule's condition can read them; not recorded on spans.
   */
  userRoles?: string[];
  /**
   * What your application knows about the situation, by name, such as
   * `{ conversation: 'channel' }`. Sent with guard checks, where a rule's condition
   * reads it as `context.<name>`; not recorded on spans. See {@link GuardContext}.
   */
  context?: GuardContext;
  tags?: string[];
  metadata?: Metadata;
  release?: string;
  environment?: string;
  observationType?: ObservationType;
  /** Output the trace produced. Emitted as `darkhunt.observation.output`. */
  output?: unknown;
}

export class Trace extends ActiveChildHost {
  private readonly tracer: Tracer;
  /** Undefined for a share of a trace that is recorded elsewhere. */
  private readonly rootSpan: OtelSpan | undefined;
  private readonly rootContext: Context;
  private _name?: string;
  private _tenantId: string;
  private _workspaceId: string;
  private _applicationId: string;
  private _assessmentRunId: string;
  private _sessionId?: string;
  private _userId?: string;
  private _userEmail?: string;
  private _userRoles?: string[];
  private _guardContext?: GuardContext;
  private _tags?: string[];
  private _metadata?: Metadata;
  private _release?: string;
  private _environment?: string;
  private _agent?: string;
  private _observationType: ObservationType;
  private _input?: unknown;
  private _output?: unknown;

  /**
   * A share of a trace that another process records: see
   * {@link DarkhuntTelemetry.joinTrace}.
   */
  static join(tracer: Tracer, args: JoinTraceArgs): Trace {
    return new Trace(tracer, args, true);
  }

  /** @param joined internal: use {@link Trace.join}. */
  constructor(tracer: Tracer, args: TraceArgs, joined = false) {
    super();
    this.tracer = tracer;
    this._name = args.name;
    // Routing fields are validated upstream by DarkhuntTelemetry.trace(). Direct
    // Trace construction without them will silent-drop at the exporter (which
    // warns about missing routing attributes).
    this._tenantId = args.tenantId ?? '';
    this._workspaceId = args.workspaceId ?? '';
    this._applicationId = args.applicationId ?? '';
    this._assessmentRunId = args.assessmentRunId ?? '';
    this._sessionId = args.sessionId;
    this._userId = args.userId;
    this._userEmail = args.userEmail;
    this._userRoles = args.userRoles;
    this._guardContext = args.context;
    this._tags = args.tags;
    this._metadata = args.metadata;
    this._release = args.release;
    this._environment = args.environment;
    this._agent = args.agent;
    this._observationType = args.observationType ?? 'agent';
    this._input = args.input;
    this._output = args.output;

    const ids = args.token === undefined ? undefined : idsOf(args.token);
    if (joined) {
      if (ids === undefined) throw new TypeError('DarkhuntTelemetry: joinTrace needs a `token`.');
      // No span of its own: the trace's span is recorded by another process. What is
      // recorded here hangs under the span the token names.
      this.rootSpan = undefined;
      this.rootContext = otTrace
        .setSpanContext(ROOT_CONTEXT, { ...ids, isRemote: true })
        .setValue(OBSERVATION_KEY, this);
      return;
    }

    const rootOptions: OtelSpanOptions = {};
    if (args.startTime !== undefined) rootOptions.startTime = args.startTime;
    const handoffContexts = toHandoffContexts(args.handoffFrom);
    const rootLinks = toOtelLinks([...(args.links ?? []), ...handoffContexts]);
    if (rootLinks.length > 0) rootOptions.links = rootLinks;
    // Auto-parent the root under handoffFrom[0] (the first RESOLVABLE handoff
    // context) so a downstream agent's trace NESTS under its caller with no
    // app-side `context.with(...)` wrapper — the cross-service parentSpanId
    // chain is what the platform reconstructs the topology from. That same
    // upstream also stays an `agent_handoff` LINK (above), so marker-based
    // reconstruction and existing assertions still hold; handoffFrom[1..] and
    // every `links` entry remain links only (fan-in), never a parent. A declared
    // handoffFrom[0] wins over any ambient active span — it's the explicit causal
    // edge. When handoffFrom is empty/unresolvable, the root falls back to the
    // active context (behavior unchanged).
    //
    // EXCEPT when `agent` is set. Node identity is resolved once per trace id, from
    // that group's merged attributes, so two agents sharing a trace collapse onto
    // whichever `service.name` merges first — silently, and dependent on span order.
    // Rather than document "don't nest agents", make it unrepresentable: an
    // agent-scoped trace is always a fresh root, ignoring handoffFrom[0] AND any
    // ambient span (a shared HTTP/server span would otherwise merge every agent
    // running beneath it). Upstreams stay `agent_handoff` LINKS above — which is what
    // topology reconstruction resolves edges from — so only the cross-agent
    // parentSpanId chain is given up, not the edge.
    //
    // AND when a `token` names another trace than the parent's. A span is in its
    // parent's trace, and the steps other processes recorded under the token are in
    // the token's: nested under that parent, the root would leave them behind.
    let parentContext =
      this._agent !== undefined ? ROOT_CONTEXT : (handoffContexts[0] ?? otContext.active());
    if (ids !== undefined && otTrace.getSpanContext(parentContext)?.traceId !== ids.traceId) {
      parentContext = ROOT_CONTEXT;
    }
    const name = args.name ?? 'trace';
    const options = Object.keys(rootOptions).length > 0 ? rootOptions : undefined;
    this.rootSpan =
      ids === undefined
        ? tracer.startSpan(name, options, parentContext)
        : startSpanAs(tracer, ids, name, options, parentContext);
    if (
      ids !== undefined &&
      this.rootSpan.isRecording() &&
      this.rootSpan.spanContext().spanId !== ids.spanId
    ) {
      // A tracer that is not this SDK's: what was recorded under the token by
      // others is not under this span.
      diag.warn("darkhunt-telemetry: this tracer does not take a trace's token; it is ignored");
    }
    // The trace is also the current observation wherever its context is active.
    this.rootContext = otTrace
      .setSpan(parentContext, this.rootSpan)
      .setValue(OBSERVATION_KEY, this);
    this.applyTraceAttrs(this.rootSpan);
  }

  get name(): string | undefined {
    return this._name;
  }
  /** OTel context of the trace's root span — inject as a `traceparent` to let a
   *  downstream agent link back to this one (a handoff edge). The root span is
   *  always exported, so the link target is guaranteed resolvable. */
  get context(): Context {
    return this.rootContext;
  }
  /**
   * A serializable {@link HandoffToken} for this agent's entry span. Pass it to a
   * downstream agent's {@link TraceArgs.handoffFrom} to record the handoff as an
   * `agent_handoff` span link. The root span is always exported, so it resolves.
   */
  handoffToken(): HandoffToken {
    return spanContextToToken(otTrace.getSpanContext(this.rootContext));
  }

  /**
   * Run `fn` with this trace as the current run — its root ACTIVE in the ambient OTel
   * context — without ending the trace (unlike `startActiveSpan`). Code that holds the
   * trace but calls tools outside a span uses this so guarded tools (see `guard`) read
   * the run's session and routing. Returns whatever `fn` returns (a promise included).
   */
  activate<T>(fn: () => T): T {
    return otContext.with(this.rootContext, fn);
  }
  get tenantId(): string {
    return this._tenantId;
  }
  get workspaceId(): string {
    return this._workspaceId;
  }
  get applicationId(): string {
    return this._applicationId;
  }
  get assessmentRunId(): string {
    return this._assessmentRunId;
  }
  get sessionId(): string | undefined {
    return this._sessionId;
  }
  get userId(): string | undefined {
    return this._userId;
  }
  get userEmail(): string | undefined {
    return this._userEmail;
  }
  get userRoles(): string[] | undefined {
    return this._userRoles;
  }
  /** What the run says about its situation: {@link TraceArgs.context}. ({@link context} is OTel's.) */
  get guardContext(): GuardContext | undefined {
    return this._guardContext;
  }
  get tags(): string[] | undefined {
    return this._tags;
  }
  get metadata(): Metadata | undefined {
    return this._metadata;
  }
  get release(): string | undefined {
    return this._release;
  }
  get environment(): string | undefined {
    return this._environment;
  }
  /** Logical agent owning this trace — the topology node identity. See {@link TraceArgs.agent}. */
  get agent(): string | undefined {
    return this._agent;
  }

  span(name: string, options?: SpanOptions): Span {
    return new Span({
      tracer: this.tracer,
      trace: this,
      name,
      parentContext: this.rootContext,
      options,
    });
  }

  generation(name: string, options?: GenerationOptions): Generation {
    return new Generation({
      tracer: this.tracer,
      trace: this,
      name,
      parentContext: this.rootContext,
      options,
    });
  }

  event(name: string, options?: SpanOptions): void {
    const ev = new Span({
      tracer: this.tracer,
      trace: this,
      name,
      parentContext: this.rootContext,
      options: { ...options, observationType: 'event' },
    });
    ev.end();
  }

  update(args: TraceUpdateArgs): this {
    if (args.name !== undefined) this._name = args.name;
    if (args.tenantId !== undefined) this._tenantId = args.tenantId;
    if (args.workspaceId !== undefined) this._workspaceId = args.workspaceId;
    if (args.applicationId !== undefined) this._applicationId = args.applicationId;
    if (args.assessmentRunId !== undefined) this._assessmentRunId = args.assessmentRunId;
    if (args.sessionId !== undefined) this._sessionId = args.sessionId;
    if (args.userId !== undefined) this._userId = args.userId;
    if (args.userEmail !== undefined) this._userEmail = args.userEmail;
    if (args.userRoles !== undefined) this._userRoles = args.userRoles;
    if (args.context !== undefined) this._guardContext = args.context;
    if (args.tags !== undefined) this._tags = args.tags;
    if (args.metadata !== undefined) this._metadata = args.metadata;
    if (args.release !== undefined) this._release = args.release;
    if (args.environment !== undefined) this._environment = args.environment;
    if (args.observationType !== undefined) this._observationType = args.observationType;
    if (args.output !== undefined) this._output = args.output;
    if (this.rootSpan !== undefined) this.applyTraceAttrs(this.rootSpan);
    return this;
  }

  /** Ends the trace's span. A share of a trace recorded elsewhere has none to end. */
  end(endTime?: TimeInput): void {
    this.rootSpan?.end(endTime);
  }

  /** Emit an input/output attribute on the root span (mirrors Span.setIo). */
  private setIo(span: OtelSpan, key: string, value: unknown): void {
    if (value === null || value === undefined) return;
    span.setAttribute(key, typeof value === 'string' ? value : safeJsonStringify(value));
  }

  private applyTraceAttrs(span: OtelSpan): void {
    span.setAttribute(ATTR.OBSERVATION_TYPE, this._observationType);
    // Overrides the Resource `service.name` for this trace group — see TraceArgs.agent.
    if (this._agent) span.setAttribute(ATTR.SERVICE_NAME, this._agent);
    span.setAttribute(ATTR.TENANT_ID, this._tenantId);
    span.setAttribute(ATTR.WORKSPACE_ID, this._workspaceId);
    span.setAttribute(ATTR.APPLICATION_ID, this._applicationId);
    span.setAttribute(ATTR.ASSESSMENT_RUN_ID, this._assessmentRunId);
    if (this._name) span.setAttribute(ATTR.TRACE_NAME, this._name);
    if (this._sessionId) span.setAttribute(ATTR.SESSION_ID, this._sessionId);
    if (this._userId) span.setAttribute(ATTR.USER_ID, this._userId);
    if (this._userEmail) span.setAttribute(ATTR.USER_EMAIL, this._userEmail);
    if (this._tags && this._tags.length > 0) {
      span.setAttribute(ATTR.TRACE_TAGS, this._tags.join(','));
    }
    if (this._release) span.setAttribute(ATTR.RELEASE, this._release);
    if (this._environment) span.setAttribute(ATTR.ENVIRONMENT, this._environment);
    if (this._metadata) applyMetadataAttrs(span, this._metadata);
    this.setIo(span, ATTR.OBSERVATION_INPUT, this._input);
    this.setIo(span, ATTR.OBSERVATION_OUTPUT, this._output);
  }
}
