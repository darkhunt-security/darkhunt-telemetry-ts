import {
  diag,
  context as otContext,
  propagation,
  ROOT_CONTEXT,
  trace as otTrace,
  SpanStatusCode,
  type Context,
  type Link,
  type Span as OtelSpan,
  type SpanContext,
  type SpanOptions as OtelSpanOptions,
  type TimeInput,
  type Tracer,
} from '@opentelemetry/api';
import { ATTR, GEN_AI } from './attributes.js';
import { OBSERVATION_KEY } from './current.js';
import type { HandoffToken, Trace } from './trace.js';

/**
 * Serialize a span context into a W3C `traceparent` string via the **global OTel
 * propagator** (`propagation.inject`) — the idiomatic, symmetric counterpart to the
 * `propagation.extract` on the consuming side. Falls back to building the traceparent
 * directly only if no global propagator is registered (e.g. the SDK was constructed
 * with `registerContextManager: false` and the host set none).
 */
export function spanContextToToken(sc: SpanContext | undefined): HandoffToken {
  if (!sc?.traceId || !sc?.spanId) return '';
  const carrier: Record<string, string> = {};
  propagation.inject(otTrace.setSpanContext(ROOT_CONTEXT, sc), carrier);
  if (carrier.traceparent) return carrier.traceparent;
  const flags = (sc.traceFlags & 0xff).toString(16).padStart(2, '0');
  return `00-${sc.traceId}-${sc.spanId}-${flags}`;
}
import type { Cost, Metadata, ObservationLevel, ObservationType, Usage } from './types.js';

/**
 * JSON.stringify wrapper for span attribute values. Converts BigInt → string
 * (the closest JSON has) and replaces a circular reference with `"[circular]"`
 * so the rest of the value still serializes. Anything else that cannot be
 * serialized yields a placeholder rather than throwing — the caller is a
 * span-attribute setter on a hot path and must not fail.
 */
export function safeJsonStringify(value: unknown): string {
  // Objects on the path from the root to the value being serialized. A value
  // already on the path is a cycle; a value merely seen elsewhere (a shared,
  // non-circular reference) is serialized again, as JSON.stringify would.
  const ancestors: unknown[] = [];
  try {
    return JSON.stringify(value, function (this: unknown, _k: string, v: unknown) {
      if (typeof v === 'bigint') return v.toString();
      if (typeof v !== 'object' || v === null) return v;
      while (ancestors.length > 0 && ancestors[ancestors.length - 1] !== this) ancestors.pop();
      if (ancestors.includes(v)) return '[circular]';
      ancestors.push(v);
      return v;
    });
  } catch (err) {
    diag.warn('darkhunt-telemetry: failed to JSON.stringify value', err);
    return `[unserializable: ${err instanceof Error ? err.message : String(err)}]`;
  }
}

export function applyMetadataAttrs(span: OtelSpan, metadata: Metadata): void {
  for (const [k, value] of Object.entries(metadata)) {
    if (value === undefined || value === null) continue;
    const key = `${ATTR.METADATA_PREFIX}${k}`;
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      span.setAttribute(key, value);
    } else {
      span.setAttribute(key, safeJsonStringify(value));
    }
  }
}

export interface SpanOptions {
  input?: unknown;
  output?: unknown;
  metadata?: Metadata;
  level?: ObservationLevel;
  statusMessage?: string;
  version?: string;
  observationType?: ObservationType;
  /**
   * OTel span links to related spans. Use for multi-agent handoffs when an
   * orchestrator owns the trace: the causal DAG (agent A → agent B) lives in
   * links rather than the parent chain. Pass each upstream span's `.context`.
   * Supports fan-in — several upstreams linking into one span (e.g. a judge
   * that read both a bull and a bear analyst).
   */
  links?: Context[];
  /**
   * Tool name for `tool`-type observations (e.g. "geocode"). Emitted as
   * `gen_ai.tool.name` — the backend reads it as the observation's tool name
   * and the dashboard uses it as the span title (otherwise it falls back to the
   * generic type "tool"). Set this whenever `observationType: 'tool'`.
   */
  toolName?: string;
  /** Tool-call id (e.g. the provider's `tool_call.id`). Emitted as `gen_ai.tool.call.id`. */
  toolCallId?: string;
  /** Tool-call arguments. Emitted as `gen_ai.tool.call.arguments`. */
  toolArguments?: unknown;
  /**
   * Backdated span start. Use this when the span is opened *after* the work
   * it represents has already started — pass the wall-clock start of the
   * work (e.g. `Date.now()` captured before the await). Without it, the OTel
   * span starts at construction time and the recorded duration covers only
   * the bookkeeping, not the work.
   */
  startTime?: TimeInput;
}

/**
 * A single chat-style message: `{role: "user"|"assistant"|..., content: "..."}`.
 * Used for the OTel GenAI semantic-convention attributes
 * `gen_ai.input.messages` and `gen_ai.output.messages`. The receiving backend
 * (Darkhunt trace-hub or any OTLP-compatible consumer) typically renders
 * these as a structured conversation in its dashboard.
 */
export interface ChatMessage {
  role: string;
  content: string;
  [extra: string]: unknown;
}

export interface SpanUpdateOptions {
  name?: string;
  input?: unknown;
  output?: unknown;
  /**
   * Structured chat input — sets `gen_ai.input.messages` (JSON-encoded array).
   * Prefer this over `input` for LLM call spans so the dashboard can render
   * each role in its own bubble.
   */
  inputMessages?: ChatMessage[];
  /** Structured chat output — sets `gen_ai.output.messages` (JSON-encoded array). */
  outputMessages?: ChatMessage[];
  /**
   * System prompt for the LLM call — sets `gen_ai.system_instructions`.
   * Captured separately from `inputMessages` so it doesn't pollute the user
   * conversation flow in the dashboard.
   */
  systemInstructions?: string;
  metadata?: Metadata;
  level?: ObservationLevel;
  statusMessage?: string;
  version?: string;
  /** See {@link SpanOptions.toolName}. */
  toolName?: string;
  /** See {@link SpanOptions.toolCallId}. */
  toolCallId?: string;
  /** See {@link SpanOptions.toolArguments}. */
  toolArguments?: unknown;
}

export interface SpanEndOptions {
  output?: unknown;
  /** See {@link SpanUpdateOptions.outputMessages}. */
  outputMessages?: ChatMessage[];
  statusMessage?: string;
  level?: ObservationLevel;
  /**
   * Explicit span end time. Defaults to "now" when omitted. Use this only
   * when ending the span well after the work finished and you want the
   * recorded end to reflect the actual finish.
   */
  endTime?: TimeInput;
}

interface SpanCtorArgs {
  tracer: Tracer;
  trace: Trace;
  name: string;
  parentContext?: Context;
  options?: SpanOptions;
}

/** Link attribute key + value marking a span link as an agent handoff, so a
 *  topology consumer can tell handoffs apart from any other use of OTel links
 *  (batch fan-out, retries, "followed-from", …) rather than inferring it. */
export const LINK_KIND_ATTR = 'darkhunt.link.kind';
export const HANDOFF_LINK_KIND = 'agent_handoff';

/** Resolve caller-supplied contexts into OTel span links (valid ones only), each
 *  tagged as an agent handoff. Accepts both live span contexts (`span.context`)
 *  and remote contexts extracted from a W3C `traceparent` — the common shape for
 *  a cross-process agent handoff. */
export function toOtelLinks(contexts?: Context[]): Link[] {
  if (!contexts?.length) return [];
  const links: Link[] = [];
  for (const c of contexts) {
    const sc = otTrace.getSpanContext(c);
    if (sc?.spanId && sc.traceId) {
      links.push({ context: sc, attributes: { [LINK_KIND_ATTR]: HANDOFF_LINK_KIND } });
    }
  }
  return links;
}

/** Thenable check for the active-span runner: decides whether to end the span
 *  now (synchronous return) or after the returned promise settles. */
function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

/** Best-effort message for the ERROR status set when an active-span callback throws. */
function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Run `fn` with `span` set ACTIVE in the ambient OTel context (via
 * `context.with(span.context, ...)`), so in-process children created without an
 * explicit parent — and third-party OTel auto-instrumentation — nest under it.
 * The span is ended automatically when `fn` settles: synchronously on return, or
 * when the returned promise resolves/rejects. On a thrown error or rejection the
 * span is marked ERROR (with the message) and the error re-thrown. `span.end()`
 * is idempotent, so a callback that ends the span itself (e.g. a `Generation`
 * that needs to record usage/cost) is fully supported — its end wins.
 *
 * Shared by the `startActiveSpan` / `startActiveGeneration` helpers on both
 * {@link Trace} and {@link Span}.
 */
export function runWithActiveSpan<S extends Span, T>(span: S, fn: (span: S) => T): T {
  return otContext.with(span.context, () => {
    let result: T;
    try {
      result = fn(span);
    } catch (err) {
      span.end({ level: 'ERROR', statusMessage: errorMessage(err) });
      throw err;
    }
    if (isPromiseLike(result)) {
      return result.then(
        (value) => {
          span.end();
          return value;
        },
        (err) => {
          span.end({ level: 'ERROR', statusMessage: errorMessage(err) });
          throw err;
        }
      ) as unknown as T;
    }
    span.end();
    return result;
  });
}

/**
 * Resolve the overloaded `(name, fn)` / `(name, options, fn)` argument shape shared
 * by every `startActiveSpan` / `startActiveGeneration` entry point, open the child
 * via `factory`, and run it active with {@link runWithActiveSpan}. Both {@link Trace}
 * and {@link Span} delegate their bodies here so the resolution lives in one place.
 */
function runActiveChild<C extends Span, O, T>(
  factory: (name: string, options?: O) => C,
  name: string,
  optionsOrFn: O | ((child: C) => T),
  maybeFn?: (child: C) => T
): T {
  const fn = (typeof optionsOrFn === 'function' ? optionsOrFn : maybeFn) as (child: C) => T;
  const options = typeof optionsOrFn === 'function' ? undefined : (optionsOrFn as O);
  return runWithActiveSpan(factory(name, options), fn);
}

/**
 * Shared base for the two things you can open active children under — a {@link Trace}
 * (children nest under its root) and a {@link Span} (children nest under it). Each
 * subclass supplies the plain {@link span} / {@link generation} factories; this base
 * adds the `startActive*` sugar once so it is not copied between the two classes.
 */
export abstract class ActiveChildHost {
  abstract span(name: string, options?: SpanOptions): Span;
  abstract generation(name: string, options?: GenerationOptions): Generation;

  /**
   * Opt-in ergonomic wrapper: open a child {@link Span} under this node, run `fn`
   * with that child ACTIVE in the ambient OTel context, and end it when `fn`
   * settles. Because the child is active, in-process spans opened without an
   * explicit parent and third-party OTel auto-instrumentation nest under it.
   * Mirrors OTel's `tracer.startActiveSpan`. On a thrown error / rejected promise
   * the child is marked ERROR and the error re-thrown. Additive — the plain
   * {@link span} factory is unchanged and does NOT touch the ambient context.
   */
  startActiveSpan<T>(name: string, fn: (span: Span) => T): T;
  startActiveSpan<T>(name: string, options: SpanOptions, fn: (span: Span) => T): T;
  startActiveSpan<T>(
    name: string,
    optionsOrFn: SpanOptions | ((span: Span) => T),
    maybeFn?: (span: Span) => T
  ): T {
    return runActiveChild((n, o) => this.span(n, o), name, optionsOrFn, maybeFn);
  }

  /** Active-context counterpart of {@link generation} — see {@link startActiveSpan}. */
  startActiveGeneration<T>(name: string, fn: (generation: Generation) => T): T;
  startActiveGeneration<T>(
    name: string,
    options: GenerationOptions,
    fn: (generation: Generation) => T
  ): T;
  startActiveGeneration<T>(
    name: string,
    optionsOrFn: GenerationOptions | ((generation: Generation) => T),
    maybeFn?: (generation: Generation) => T
  ): T {
    return runActiveChild((n, o) => this.generation(n, o), name, optionsOrFn, maybeFn);
  }
}

export class Span extends ActiveChildHost {
  protected readonly tracer: Tracer;
  protected readonly traceRef: Trace;
  protected readonly otelSpan: OtelSpan;
  protected readonly ctx: Context;
  protected ended = false;
  private readonly _observationType: ObservationType;
  private _toolName?: string;

  constructor(args: SpanCtorArgs) {
    super();
    this.tracer = args.tracer;
    this.traceRef = args.trace;
    const parentCtx = args.parentContext ?? otContext.active();
    const opts = args.options ?? {};
    const otelOptions: OtelSpanOptions = {};
    if (opts.startTime !== undefined) otelOptions.startTime = opts.startTime;
    const links = toOtelLinks(opts.links);
    if (links.length > 0) otelOptions.links = links;
    this.otelSpan = this.tracer.startSpan(
      args.name,
      Object.keys(otelOptions).length > 0 ? otelOptions : undefined,
      parentCtx
    );
    // The span is also the current observation wherever its context is active.
    this.ctx = otTrace.setSpan(parentCtx, this.otelSpan).setValue(OBSERVATION_KEY, this);
    this._observationType = opts.observationType ?? 'span';

    this.otelSpan.setAttribute(ATTR.OBSERVATION_TYPE, this._observationType);
    this.applyTraceAttrs();
    if (opts.input !== undefined) this.setIo(ATTR.OBSERVATION_INPUT, opts.input);
    if (opts.output !== undefined) this.setIo(ATTR.OBSERVATION_OUTPUT, opts.output);
    if (opts.metadata) applyMetadataAttrs(this.otelSpan, opts.metadata);
    if (opts.level) this.otelSpan.setAttribute(ATTR.OBSERVATION_LEVEL, opts.level);
    this.setStringAttr(ATTR.STATUS_MESSAGE, opts.statusMessage);
    this.setStringAttr(ATTR.VERSION, opts.version);
    this.setToolAttrs(opts);
  }

  get context(): Context {
    return this.ctx;
  }

  /**
   * A serializable {@link HandoffToken} for THIS span (a W3C `traceparent`, produced via
   * the global propagator). Hand it to a downstream agent's {@link TraceArgs.handoffFrom}
   * to record a handoff from this span specifically — e.g. an orchestrator/gateway hands
   * off from its `dispatch` tool span (a contentless root span would be filtered out).
   */
  handoffToken(): HandoffToken {
    return spanContextToToken(otTrace.getSpanContext(this.ctx));
  }

  get trace(): Trace {
    return this.traceRef;
  }

  /** The observation type this span was opened with (`tool`, `generation`, …). */
  get observationType(): ObservationType {
    return this._observationType;
  }

  /** The tool name, for `tool`-type spans. */
  get toolName(): string | undefined {
    return this._toolName;
  }

  /** The underlying OTel span (its id doubles as a stable tool-call id). */
  get otel(): OtelSpan {
    return this.otelSpan;
  }

  span(name: string, options?: SpanOptions): Span {
    return new Span({
      tracer: this.tracer,
      trace: this.traceRef,
      name,
      parentContext: this.ctx,
      options,
    });
  }

  generation(name: string, options?: GenerationOptions): Generation {
    return new Generation({
      tracer: this.tracer,
      trace: this.traceRef,
      name,
      parentContext: this.ctx,
      options,
    });
  }

  event(name: string, options?: SpanOptions): void {
    const ev = new Span({
      tracer: this.tracer,
      trace: this.traceRef,
      name,
      parentContext: this.ctx,
      options: { ...options, observationType: 'event' },
    });
    ev.end();
  }

  update(options: SpanUpdateOptions): this {
    if (this.ended) {
      diag.warn('darkhunt-telemetry: update() called on an already-ended span; ignored');
      return this;
    }
    if (options.name !== undefined) this.otelSpan.updateName(options.name);
    if (options.input !== undefined) this.setIo(ATTR.OBSERVATION_INPUT, options.input);
    if (options.output !== undefined) this.setIo(ATTR.OBSERVATION_OUTPUT, options.output);
    this.setJsonAttr(GEN_AI.INPUT_MESSAGES, options.inputMessages);
    this.setJsonAttr(GEN_AI.OUTPUT_MESSAGES, options.outputMessages);
    if (options.systemInstructions !== undefined) {
      this.otelSpan.setAttribute(GEN_AI.SYSTEM_INSTRUCTIONS, options.systemInstructions);
    }
    if (options.metadata) applyMetadataAttrs(this.otelSpan, options.metadata);
    if (options.level) this.otelSpan.setAttribute(ATTR.OBSERVATION_LEVEL, options.level);
    this.setStringAttr(ATTR.STATUS_MESSAGE, options.statusMessage);
    this.setStringAttr(ATTR.VERSION, options.version);
    this.setToolAttrs(options);
    return this;
  }

  end(options: SpanEndOptions = {}): void {
    if (this.ended) return;
    this.ended = true;

    if (options.output !== undefined) this.setIo(ATTR.OBSERVATION_OUTPUT, options.output);
    this.setJsonAttr(GEN_AI.OUTPUT_MESSAGES, options.outputMessages);
    const statusMessage = options.statusMessage || undefined;
    this.setStringAttr(ATTR.STATUS_MESSAGE, statusMessage);
    if (options.level) this.otelSpan.setAttribute(ATTR.OBSERVATION_LEVEL, options.level);

    if (options.level === 'ERROR') {
      this.otelSpan.setStatus({ code: SpanStatusCode.ERROR, message: statusMessage });
    } else {
      this.otelSpan.setStatus({ code: SpanStatusCode.OK });
    }

    this.otelSpan.end(options.endTime);
  }

  protected setIo(key: string, value: unknown): void {
    if (value === null || value === undefined) return;
    this.otelSpan.setAttribute(key, typeof value === 'string' ? value : safeJsonStringify(value));
  }

  protected setStringAttr(key: string, value: string | undefined): void {
    if (value) this.otelSpan.setAttribute(key, value);
  }

  /** Emit `gen_ai.tool.*` attributes for tool observations (name/callId/arguments). */
  protected setToolAttrs(opts: {
    toolName?: string;
    toolCallId?: string;
    toolArguments?: unknown;
  }): void {
    if (opts.toolName) this._toolName = opts.toolName;
    this.setStringAttr(GEN_AI.TOOL_NAME, opts.toolName);
    this.setStringAttr(GEN_AI.TOOL_CALL_ID, opts.toolCallId);
    if (opts.toolArguments !== undefined)
      this.setIo(GEN_AI.TOOL_CALL_ARGUMENTS, opts.toolArguments);
  }

  protected setJsonAttr(key: string, value: unknown): void {
    if (value === undefined) return;
    this.otelSpan.setAttribute(key, safeJsonStringify(value));
  }

  private applyTraceAttrs(): void {
    const t = this.traceRef;
    // Must be on EVERY span, not just the trace root: the backend resolves node
    // identity per span attribute set, so a root-only value would move the root to
    // the agent's node and strand its whole subtree on the Resource's node.
    if (t.agent) this.otelSpan.setAttribute(ATTR.SERVICE_NAME, t.agent);
    this.otelSpan.setAttribute(ATTR.TENANT_ID, t.tenantId);
    this.otelSpan.setAttribute(ATTR.WORKSPACE_ID, t.workspaceId);
    this.otelSpan.setAttribute(ATTR.APPLICATION_ID, t.applicationId);
    this.otelSpan.setAttribute(ATTR.ASSESSMENT_RUN_ID, t.assessmentRunId);
    if (t.sessionId) this.otelSpan.setAttribute(ATTR.SESSION_ID, t.sessionId);
    if (t.userId) this.otelSpan.setAttribute(ATTR.USER_ID, t.userId);
    if (t.userEmail) this.otelSpan.setAttribute(ATTR.USER_EMAIL, t.userEmail);
    if (t.name) this.otelSpan.setAttribute(ATTR.TRACE_NAME, t.name);
    // Trace-level context, also on every span. The root span is exported last — it ends
    // after its children — so children usually reach the backend in an earlier batch than
    // the root, and a root-only value never reaches them. Trace metadata goes first so the
    // span's own metadata, applied after this, wins on a shared key.
    if (t.tags && t.tags.length > 0) this.otelSpan.setAttribute(ATTR.TRACE_TAGS, t.tags.join(','));
    if (t.release) this.otelSpan.setAttribute(ATTR.RELEASE, t.release);
    if (t.environment) this.otelSpan.setAttribute(ATTR.ENVIRONMENT, t.environment);
    if (t.metadata) applyMetadataAttrs(this.otelSpan, t.metadata);
  }
}

export interface GenerationOptions extends SpanOptions {
  model?: string;
  /**
   * Who served the model, sent as `gen_ai.provider.name`. Use the OpenTelemetry names where one
   * exists: `openai`, `anthropic`, `aws.bedrock`, `gcp.vertex_ai`, `azure.ai.openai`. Leave it
   * out when unknown. A value can be replaced later but not removed, so when a fallback may
   * serve the call, set it in `end()`.
   */
  modelProvider?: string;
  modelParameters?: Record<string, unknown>;
  usage?: Usage;
  cost?: Cost;
  completionStartTime?: number;
  promptName?: string;
  promptVersion?: string;
}

export interface GenerationUpdateOptions extends SpanUpdateOptions {
  model?: string;
  /** See {@link GenerationOptions.modelProvider}. */
  modelProvider?: string;
  modelParameters?: Record<string, unknown>;
  usage?: Usage;
  cost?: Cost;
  completionStartTime?: number;
  promptName?: string;
  promptVersion?: string;
}

export interface GenerationEndOptions extends SpanEndOptions {
  model?: string;
  /** See {@link GenerationOptions.modelProvider}. */
  modelProvider?: string;
  usage?: Usage;
  cost?: Cost;
}

interface GenerationCtorArgs {
  tracer: Tracer;
  trace: Trace;
  name: string;
  parentContext?: Context;
  options?: GenerationOptions;
}

export class Generation extends Span {
  constructor(args: GenerationCtorArgs) {
    super({
      tracer: args.tracer,
      trace: args.trace,
      name: args.name,
      parentContext: args.parentContext,
      options: { ...args.options, observationType: 'generation' },
    });

    const opts = args.options ?? {};
    if (opts.model) this.setModel(opts.model);
    this.setStringAttr(GEN_AI.PROVIDER_NAME, opts.modelProvider);
    this.setJsonAttr(ATTR.MODEL_PARAMETERS, opts.modelParameters);
    if (opts.usage) this.setUsage(opts.usage);
    if (opts.cost) this.setCost(opts.cost);
    if (opts.completionStartTime !== undefined) {
      this.otelSpan.setAttribute(
        ATTR.COMPLETION_START_TIME,
        Math.floor(opts.completionStartTime * 1e9)
      );
    }
    this.setStringAttr(ATTR.PROMPT_NAME, opts.promptName);
    this.setStringAttr(ATTR.PROMPT_VERSION, opts.promptVersion);
  }

  override update(options: GenerationUpdateOptions): this {
    super.update(options);
    if (options.model) this.setModel(options.model);
    this.setStringAttr(GEN_AI.PROVIDER_NAME, options.modelProvider);
    this.setJsonAttr(ATTR.MODEL_PARAMETERS, options.modelParameters);
    if (options.usage) this.setUsage(options.usage);
    if (options.cost) this.setCost(options.cost);
    if (options.completionStartTime !== undefined) {
      this.otelSpan.setAttribute(
        ATTR.COMPLETION_START_TIME,
        Math.floor(options.completionStartTime * 1e9)
      );
    }
    this.setStringAttr(ATTR.PROMPT_NAME, options.promptName);
    this.setStringAttr(ATTR.PROMPT_VERSION, options.promptVersion);
    return this;
  }

  override end(options: GenerationEndOptions = {}): void {
    // Skip the model/usage/cost setters when already ended — OTel logs a
    // diag.warn per setAttribute on a dead span.
    if (this.ended) {
      super.end(options);
      return;
    }
    if (options.model) this.setModel(options.model);
    this.setStringAttr(GEN_AI.PROVIDER_NAME, options.modelProvider);
    if (options.usage) this.setUsage(options.usage);
    if (options.cost) this.setCost(options.cost);
    super.end(options);
  }

  private setModel(model: string): void {
    this.otelSpan.setAttribute(ATTR.MODEL_NAME, model);
    this.otelSpan.setAttribute(GEN_AI.REQUEST_MODEL, model);
  }

  private setUsage(usage: Usage): void {
    this.otelSpan.setAttribute(ATTR.USAGE_DETAILS, safeJsonStringify(usage));
    if (usage.input_tokens !== undefined)
      this.otelSpan.setAttribute(GEN_AI.USAGE_INPUT_TOKENS, usage.input_tokens);
    if (usage.output_tokens !== undefined)
      this.otelSpan.setAttribute(GEN_AI.USAGE_OUTPUT_TOKENS, usage.output_tokens);
    if (usage.cache_read_tokens !== undefined)
      this.otelSpan.setAttribute(GEN_AI.USAGE_CACHE_READ_INPUT_TOKENS, usage.cache_read_tokens);
    if (usage.cache_creation_tokens !== undefined)
      this.otelSpan.setAttribute(
        GEN_AI.USAGE_CACHE_CREATION_INPUT_TOKENS,
        usage.cache_creation_tokens
      );
  }

  private setCost(cost: Cost): void {
    this.otelSpan.setAttribute(ATTR.COST_DETAILS, safeJsonStringify(cost));
    if (cost.total !== undefined) this.otelSpan.setAttribute(GEN_AI.USAGE_COST, cost.total);
  }
}
