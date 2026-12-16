import { diag, trace as otTrace, type Tracer } from '@opentelemetry/api';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  BatchSpanProcessor,
  NodeTracerProvider,
  type IdGenerator,
} from '@opentelemetry/sdk-trace-node';
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from '@opentelemetry/semantic-conventions';
import pkg from '../package.json' with { type: 'json' };
import { DarkhuntSpanExporter } from './exporter.js';
import { registerOtelContextGlobals } from './otel-globals.js';
import { idGeneratorFor } from './ids.js';
import { Trace, type JoinTraceArgs, type TraceArgs } from './trace.js';

const LIB_NAME = 'darkhunt-telemetry';
const LIB_VERSION = pkg.version;

// Single shared `beforeExit` handler across all SDK instances. Per-instance
// handlers would trip MaxListenersExceededWarning when a process constructs
// >10 SDKs (test runners, multi-tenant servers).
const activeInstances = new Set<DarkhuntTelemetry>();
let beforeExitInstalled = false;
const beforeExitHandler = async (): Promise<void> => {
  // Iterate the live Set: shutdown() deletes the current entry, but Set
  // iterators are safe under deletion of the just-yielded element.
  for (const dh of activeInstances) {
    try {
      await dh.shutdown();
    } catch {
      // shutdown already swallows; nothing to do here
    }
  }
};
function ensureBeforeExitHandler(): void {
  if (beforeExitInstalled) return;
  beforeExitInstalled = true;
  process.once('beforeExit', beforeExitHandler);
}
function removeBeforeExitHandlerIfIdle(): void {
  if (activeInstances.size > 0 || !beforeExitInstalled) return;
  process.removeListener('beforeExit', beforeExitHandler);
  beforeExitInstalled = false;
}

export interface DarkhuntTelemetryOptions {
  baseUrl?: string;
  apiKey?: string;
  /**
   * OTel Resource `service.name` for this client's TracerProvider — the
   * standard way to identify which service/agent produced a span. Resolves as
   * option > `DARKHUNT_SERVICE_NAME` > `OTEL_SERVICE_NAME` > the library name.
   * In a multi-service / multi-agent system, give each process its own value
   * (e.g. `weather.coordinator`) so the collector can distinguish them.
   */
  serviceName?: string;
  flushAt?: number;
  flushIntervalMs?: number;
  timeoutMs?: number;
  release?: string;
  environment?: string;
  enabled?: boolean;
  /**
   * When true, the exporter posts to the backend's permitAll `/internal/...`
   * path instead of the auth-required `/otlp/...` path. Use for in-cluster
   * service-to-service traffic where pod-to-pod requests don't carry the
   * upstream auth header. Also relaxes the `apiKey` requirement.
   * Defaults to `false`, or `DARKHUNT_INTERNAL=true` env if set.
   */
  internal?: boolean;
  /**
   * Register the global OTel context manager + W3C propagator so `context.with(...)`
   * nests spans (required for cross-service / multi-agent trace stitching). Enabled
   * by default. Set `false` (or `DARKHUNT_REGISTER_CONTEXT_MANAGER=false`) only if
   * your app already registers its own OTel context manager. The SDK never registers
   * its TracerProvider globally, so this touches only the context plumbing — it will
   * not override a context manager the host already installed. See
   * {@link registerOtelContextGlobals}.
   */
  registerContextManager?: boolean;
  /**
   * Makes the trace and span ids of this client, in place of random ones. Use it to
   * derive ids from the source records, so that recording the same records again
   * gives the same spans instead of a second copy.
   *
   * It must follow OpenTelemetry's `IdGenerator` contract: 32 and 16 lowercase hex
   * digits, never all zeros, and an id that repeats only for the same span.
   *
   * A trace opened with a {@link TraceArgs.token} still takes its ids from the token;
   * this generator makes the ids of the spans under it. It belongs to this client
   * only, and to the tracer the client builds: a disabled client, and a
   * {@link Trace} made with a tracer of your own, do not use it.
   */
  idGenerator?: IdGenerator;
  /**
   * Default routing fields applied to every trace from this client. Set them
   * once here and {@link DarkhuntTelemetry.trace} calls only need to pass
   * what's actually variable (typically just `assessmentRunId`, `sessionId`,
   * `userId`, etc.). Per-trace args still win when explicitly provided.
   *
   * Each field also reads from a `DARKHUNT_*_ID` env var as a fallback:
   *   - `tenantId`        → `DARKHUNT_TENANT_ID`
   *   - `workspaceId`     → `DARKHUNT_WORKSPACE_ID`
   *   - `applicationId`   → `DARKHUNT_APPLICATION_ID`
   *   - `assessmentRunId` → `DARKHUNT_ASSESSMENT_RUN_ID`
   *
   * The four routing fields are required *somewhere* (constructor, env, or
   * per-trace). {@link DarkhuntTelemetry.trace} throws if any is still
   * missing after merging.
   */
  tenantId?: string;
  workspaceId?: string;
  applicationId?: string;
  assessmentRunId?: string;
}

export class DarkhuntTelemetry {
  private readonly _enabled: boolean;
  private readonly _release?: string;
  private readonly _environment?: string;
  private readonly _tenantId?: string;
  private readonly _workspaceId?: string;
  private readonly _applicationId?: string;
  private readonly _assessmentRunId?: string;
  private provider?: NodeTracerProvider;
  private tracer?: Tracer;

  constructor(options: DarkhuntTelemetryOptions = {}) {
    // Ingest host, not the dashboard host (which redirects POSTs to /auth/login → 405).
    const baseUrl =
      options.baseUrl ?? process.env.DARKHUNT_BASE_URL ?? 'https://api.darkhunt.ai/trace-hub';
    const apiKey = options.apiKey ?? process.env.DARKHUNT_API_KEY ?? '';
    this._release = options.release ?? process.env.DARKHUNT_RELEASE;
    this._environment = options.environment ?? process.env.DARKHUNT_ENVIRONMENT;
    this._tenantId = options.tenantId ?? process.env.DARKHUNT_TENANT_ID;
    this._workspaceId = options.workspaceId ?? process.env.DARKHUNT_WORKSPACE_ID;
    this._applicationId = options.applicationId ?? process.env.DARKHUNT_APPLICATION_ID;
    this._assessmentRunId = options.assessmentRunId ?? process.env.DARKHUNT_ASSESSMENT_RUN_ID;

    const enabledEnv = process.env.DARKHUNT_ENABLED ?? 'true';
    this._enabled = options.enabled ?? enabledEnv.toLowerCase() === 'true';

    const internal =
      options.internal ?? (process.env.DARKHUNT_INTERNAL ?? 'false').toLowerCase() === 'true';

    // Internal endpoint is permitAll; no apiKey needed. Public endpoint requires one.
    if (this._enabled && !internal && !apiKey) {
      throw new Error(
        'DarkhuntTelemetry: apiKey is required for the public endpoint ' +
          '(pass via options, set DARKHUNT_API_KEY, or use internal: true)'
      );
    }

    // `||` (not `??`) so an empty-string env var (a declared-but-unpopulated
    // container var) falls through to the next source instead of producing an
    // empty `service.name` resource attribute.
    const serviceName =
      options.serviceName ||
      process.env.DARKHUNT_SERVICE_NAME ||
      process.env.OTEL_SERVICE_NAME ||
      LIB_NAME;

    if (this._enabled) {
      // Ensure `context.with()` actually nests spans — the SDK doesn't register its
      // TracerProvider globally, so without this cross-service spans never nest.
      const registerCtx =
        options.registerContextManager ??
        (process.env.DARKHUNT_REGISTER_CONTEXT_MANAGER ?? 'true').toLowerCase() !== 'false';
      if (registerCtx) registerOtelContextGlobals();

      this.setupProvider({
        baseUrl,
        apiKey,
        internal,
        serviceName,
        flushAt: options.flushAt ?? toInt(process.env.DARKHUNT_FLUSH_AT, 20),
        flushIntervalMs:
          options.flushIntervalMs ?? toFloat(process.env.DARKHUNT_FLUSH_INTERVAL, 5) * 1000,
        timeoutMs: options.timeoutMs ?? toFloat(process.env.DARKHUNT_TIMEOUT, 10) * 1000,
        idGenerator: options.idGenerator,
      });
      activeInstances.add(this);
      ensureBeforeExitHandler();
    }
  }

  get enabled(): boolean {
    return this._enabled;
  }

  trace(args: TraceArgs = {}): Trace {
    return new Trace(this.tracerInUse(), this.withDefaults(args));
  }

  /**
   * A share of a run that several processes record, known by a token made with
   * {@link traceToken} before any of them began.
   *
   * What is recorded on the returned trace hangs under the token, and nothing is
   * recorded for the trace itself: `end()` does nothing, so the process holds
   * nothing open between two steps and can stop at any moment. Whoever knows when
   * the run began and ended records the trace, with `trace({ token })`.
   *
   * Pass who and what the run is for (`sessionId`, `userId`, the routing fields)
   * the same in every process: each step carries what its own process said.
   */
  joinTrace(args: JoinTraceArgs): Trace {
    return Trace.join(this.tracerInUse(), this.withDefaults(args));
  }

  private tracerInUse(): Tracer {
    return this._enabled && this.tracer ? this.tracer : otTrace.getTracer(LIB_NAME, LIB_VERSION);
  }

  /** The args with this client's defaults behind them. Throws when routing is missing. */
  private withDefaults<T extends TraceArgs>(args: T): T {
    const merged: T = {
      ...args,
      tenantId: args.tenantId ?? this._tenantId,
      workspaceId: args.workspaceId ?? this._workspaceId,
      applicationId: args.applicationId ?? this._applicationId,
      assessmentRunId: args.assessmentRunId ?? this._assessmentRunId,
      release: args.release ?? this._release,
      environment: args.environment ?? this._environment,
    };

    requireField(merged.tenantId, 'tenantId', 'DARKHUNT_TENANT_ID');
    requireField(merged.workspaceId, 'workspaceId', 'DARKHUNT_WORKSPACE_ID');
    requireField(merged.applicationId, 'applicationId', 'DARKHUNT_APPLICATION_ID');
    // assessmentRunId is optional — used internally by Darkhunt assessment
    // workflows. Production tracing does not need to set it.
    return merged;
  }

  async flush(): Promise<void> {
    // BatchSpanProcessor rejects with `undefined` on persistent export
    // failure ("uncaught (in promise): undefined"); swallow and re-surface
    // via diag.warn so callers can always `await flush()` safely.
    if (this.provider) {
      await this.provider.forceFlush().catch((err) => {
        diag.warn('darkhunt-telemetry: forceFlush() failed; spans may be lost', err);
      });
    }
  }

  async shutdown(): Promise<void> {
    activeInstances.delete(this);
    removeBeforeExitHandlerIfIdle();
    if (this.provider) {
      await this.provider.shutdown().catch((err) => {
        diag.warn('darkhunt-telemetry: provider.shutdown() failed', err);
      });
      this.provider = undefined;
      this.tracer = undefined;
    }
  }

  private setupProvider(opts: {
    baseUrl: string;
    apiKey: string;
    internal: boolean;
    serviceName: string;
    flushAt: number;
    flushIntervalMs: number;
    timeoutMs: number;
    idGenerator?: IdGenerator;
  }): void {
    const resource = resourceFromAttributes({
      [ATTR_SERVICE_NAME]: opts.serviceName,
      [ATTR_SERVICE_VERSION]: LIB_VERSION,
    });

    const exporter = new DarkhuntSpanExporter({
      baseUrl: opts.baseUrl,
      apiKey: opts.apiKey,
      timeoutMs: opts.timeoutMs,
      internal: opts.internal,
    });

    this.provider = new NodeTracerProvider({
      resource,
      // Lets a trace be opened with the token it was given beforehand (ids.ts).
      idGenerator: idGeneratorFor(opts.idGenerator),
      spanProcessors: [
        new BatchSpanProcessor(exporter, {
          maxExportBatchSize: opts.flushAt,
          scheduledDelayMillis: opts.flushIntervalMs,
        }),
      ],
    });

    this.tracer = this.provider.getTracer(LIB_NAME, LIB_VERSION);
  }
}

function requireField(
  value: string | undefined,
  optionName: string,
  envVarName: string
): asserts value is string {
  if (!value) {
    throw new Error(
      `DarkhuntTelemetry: ${optionName} is required. ` +
        `Pass it on dh.trace({ ${optionName}: ... }), set it as a default on ` +
        `new DarkhuntTelemetry({ ${optionName}: ... }), or set the ${envVarName} env var.`
    );
  }
}

function toInt(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : fallback;
}

function toFloat(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  const n = Number.parseFloat(value);
  return Number.isFinite(n) ? n : fallback;
}
