/**
 * One check against `/verify`: build the request from the current run, ask, and record
 * the verdict as a `guardrail` span. Shared by {@link guard} and the AGT plug-in.
 */

import { isSpanContextValid } from '@opentelemetry/api';
import { Span, safeJsonStringify } from '../span.js';
import type { Trace } from '../trace.js';
import type { GuardContext, GuardContextValue, Metadata } from '../types.js';
import { verify } from './client.js';
import type { GuardConfig } from './config.js';
import { Verdict, type MaskedContent, type Stage } from './verdict.js';

const warned = new Set<string>();

/** Emit a Node warning once per `key` (misconfiguration that silently weakens checks). */
export function warnOnce(key: string, message: string): void {
  if (warned.has(key)) return;
  warned.add(key);
  process.emitWarning(message, { code: 'DARKHUNT_GUARD' });
}

/** The trace a host belongs to: a Span's trace, or the Trace itself. */
export function traceOf(host: Trace | Span | undefined): Trace | undefined {
  if (host === undefined) return undefined;
  return host instanceof Span ? host.trace : host;
}

/** `value` as plain JSON, via the SDK's lenient encoder. */
export function jsonSafe(value: unknown): unknown {
  if (value === undefined) return null;
  return JSON.parse(safeJsonStringify(value)) as unknown;
}

/** `value` as JSON, or its first `limit` bytes as text when it is larger. */
export function capped(value: unknown, limit: number): unknown {
  const encoded = safeJsonStringify(value === undefined ? null : value);
  const bytes = Buffer.byteLength(encoded, 'utf8');
  if (bytes <= limit) return JSON.parse(encoded) as unknown;
  // Too big to send whole: send the beginning and say so. A rule on content sees
  // the first `limit` bytes; one on the tool name is unaffected.
  const head = Buffer.from(encoded, 'utf8').subarray(0, limit).toString('utf8');
  return { truncated: true, bytes, head };
}

/* What `/verify` accepts: more roles, or a longer one, and it refuses the whole check. */
const MAX_ROLES = 20;
const MAX_ROLE_LENGTH = 64;

/** The person's roles as `/verify` takes them, or `undefined` when there are none to send. */
export function rolesToSend(roles: unknown): string[] | undefined {
  if (!roles) return undefined;
  // Not always a list: plain JavaScript may name one role as a string, and an AGT
  // snapshot holds whatever the host put in it. Neither may throw into the tool.
  const given: unknown[] = Array.isArray(roles) ? roles : [roles];
  const usable = [
    ...new Set(
      given.filter(
        (r): r is string => typeof r === 'string' && r !== '' && r.length <= MAX_ROLE_LENGTH
      )
    ),
  ];
  if (usable.length !== new Set(given).size || usable.length > MAX_ROLES) {
    warnOnce(
      'roles',
      `darkhunt guard: some of the person's roles were not sent: a check carries at most ` +
        `${MAX_ROLES} roles of 1 to ${MAX_ROLE_LENGTH} characters. Rules that read roles may ` +
        'decide differently.'
    );
  }
  return usable.length > 0 ? usable.slice(0, MAX_ROLES) : undefined;
}

const MAX_CONTEXT_NAMES = 20;
const MAX_CONTEXT_VALUES = 20;
const MAX_CONTEXT_VALUE_LENGTH = 256;
const CONTEXT_NAME = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;

const isContextScalar = (v: unknown): v is string | number | boolean =>
  typeof v === 'boolean' ||
  (typeof v === 'number' && Number.isFinite(v)) ||
  (typeof v === 'string' && v.length <= MAX_CONTEXT_VALUE_LENGTH);

/** The part of one value `/verify` takes, or `undefined` when there is none. */
function contextValue(value: unknown): GuardContextValue | undefined {
  if (!Array.isArray(value)) return isContextScalar(value) ? value : undefined;
  const usable = (value as unknown[]).filter(isContextScalar).slice(0, MAX_CONTEXT_VALUES);
  return usable.length > 0 ? usable : undefined;
}

/**
 * What the caller says about the situation as `/verify` takes it, or `undefined` when
 * there is nothing to send. One value it would not take refuses the whole check, so
 * that value is left out instead.
 */
export function contextToSend(context: unknown): GuardContext | undefined {
  if (context === undefined || context === null) return undefined;
  // Not always an object of values: plain JavaScript may pass anything here.
  const given: [string, unknown][] =
    typeof context === 'object' && !Array.isArray(context) ? Object.entries(context) : [];
  let complete = typeof context === 'object' && !Array.isArray(context);
  const usable: [string, GuardContextValue][] = [];
  for (const [name, value] of given) {
    if (value === undefined) continue; // Nothing said, as anywhere else in the SDK.
    const sent = CONTEXT_NAME.test(name) ? contextValue(value) : undefined;
    if (sent === undefined || usable.length === MAX_CONTEXT_NAMES) {
      complete = false;
      continue;
    }
    if (Array.isArray(value) && Array.isArray(sent) && sent.length !== value.length) {
      complete = false;
    }
    usable.push([name, sent]);
  }
  if (!complete) {
    warnOnce(
      'context',
      `darkhunt guard: part of the context was not sent: a check carries at most ` +
        `${MAX_CONTEXT_NAMES} names of 1 to 64 letters, digits, "_", "-" or ".", starting with a ` +
        `letter, each with at most ${MAX_CONTEXT_VALUES} strings (up to ${MAX_CONTEXT_VALUE_LENGTH} ` +
        'characters), numbers or booleans. Rules that read the context may decide differently.'
    );
  }
  return usable.length > 0 ? Object.fromEntries(usable) : undefined;
}

/**
 * Where a check is recorded, as `/verify` takes it: the trace, and the check's own
 * `guardrail` span. Darkhunt keeps them with the decision, which is what ties a rule
 * event to its place in the trace. Empty for a check that is not recorded.
 */
export function placeOf(g: Span | undefined): { traceId?: string; spanId?: string } {
  const recorded = g?.otel.spanContext();
  if (recorded === undefined || !isSpanContextValid(recorded)) return {};
  return { traceId: recorded.traceId, spanId: recorded.spanId };
}

/** Whether a verdict stops the call under this configuration. */
export function blocks(config: GuardConfig, verdict: Verdict): boolean {
  if (config.mode !== 'enforce') return false;
  if (verdict.maskMissing) return true;
  if (verdict.unanswered) return config.fail === 'closed';
  return verdict.denied;
}

/** Puts masked content to use. False when it cannot be: the call is then blocked. */
export type TakeMasked = (masked: MaskedContent) => boolean;

/** What an answer comes to under this configuration: whether it blocks, and what to use instead. */
export function settle(
  config: GuardConfig,
  answer: Verdict,
  sessionId: string | undefined,
  take?: TakeMasked
): Verdict {
  // Only enforce replaces content, as only enforce blocks.
  const enforced = config.mode === 'enforce';
  let verdict = answer;
  if (enforced && answer.masked && take?.(answer.masked) === false) {
    verdict = answer.with({ maskMissing: true, error: 'masked content could not be put to use' });
  }
  const blocked = blocks(config, verdict);
  return verdict.with({
    mode: config.mode,
    blocked,
    sessionId,
    masked: enforced && !blocked ? verdict.masked : undefined,
  });
}

export interface CheckRequest {
  config: GuardConfig;
  /** The current run (for routing, session and user), if any. */
  host: Trace | Span | undefined;
  /** Where to record the check; a `tool` span is also marked when the check blocks. */
  recordUnder: Trace | Span | undefined;
  stage: Stage;
  tool: string;
  callId: string;
  args: unknown;
  result?: unknown;
  /** Overrides taken from outside the run (e.g. an AGT snapshot envelope). */
  sessionId?: string;
  userId?: string;
  userRoles?: string[];
  source?: string;
  tenantId?: string;
  /** The caller uses masked content in place of its own: a mask rule need not deny. */
  acceptsMasked?: boolean;
  /** Called in enforce mode with the masked content, before the verdict is recorded. */
  take?: TakeMasked;
}

export async function check(request: CheckRequest): Promise<Verdict> {
  const { config, stage, tool } = request;
  const trace = traceOf(request.host);
  const tenant = request.tenantId || trace?.tenantId || config.tenantId;
  const toolBody: Record<string, unknown> = {
    name: tool,
    callId: request.callId,
    arguments: request.args ?? {},
  };
  if (stage === 'TOOL_RESULT') toolBody.result = capped(request.result, config.maxResultBytes);
  const body: Record<string, unknown> = {
    stage,
    workspaceId: trace?.workspaceId || config.workspaceId,
    applicationId: trace?.applicationId || config.applicationId,
    sessionId: request.sessionId ?? trace?.sessionId,
    userId: request.userId ?? trace?.userId,
    userEmail: trace?.userEmail,
    userRoles: rolesToSend(request.userRoles ?? trace?.userRoles),
    context: contextToSend(trace?.guardContext ?? config.context),
    source: config.source ?? request.source ?? trace?.agent,
    acceptsMasked: request.acceptsMasked,
    tool: toolBody,
  };
  for (const key of Object.keys(body)) if (!body[key]) delete body[key];

  if (request.host === undefined) {
    warnOnce(
      'no-run',
      `darkhunt guard: ${tool} was called outside an active trace, so its checks carry no ` +
        'session — rules over a session’s history cannot apply. Run the agent inside ' +
        '`trace.activate(() => ...)`.'
    );
  }
  const g = request.recordUnder?.span(`darkhunt.guard.${stage.toLowerCase()}`, {
    observationType: 'guardrail',
  });
  Object.assign(body, placeOf(g));
  let verdict: Verdict;
  if (!tenant) {
    warnOnce('no-tenant', 'darkhunt guard: no tenant id (DARKHUNT_TENANT_ID); checks are skipped');
    verdict = new Verdict(tool, stage, undefined, [], [], false, 'no tenant configured');
  } else {
    const timeout = stage === 'TOOL_CALL' ? config.callTimeoutMs : config.resultTimeoutMs;
    verdict = await verify(config, tenant, body, timeout);
  }
  verdict = settle(config, verdict, body.sessionId as string | undefined, request.take);
  recordVerdict(g, request.recordUnder, verdict);
  if (config.onVerdict) {
    try {
      config.onVerdict(verdict);
    } catch (err) {
      warnOnce('hook', `darkhunt guard: onVerdict threw: ${String(err)}`);
    }
  }
  return verdict;
}

/** Write one check onto its `guardrail` span and, when it blocked, mark the tool span. */
export function recordVerdict(
  g: Span | undefined,
  host: Trace | Span | undefined,
  v: Verdict
): void {
  if (g === undefined) return;
  const meta: Metadata = {
    'guard.stage': v.stage,
    'guard.decision': v.decision ?? 'NONE',
    'guard.blocked': v.blocked,
    'guard.mode': v.mode,
    'guard.latency_ms': Math.round(v.latencyMs * 10) / 10,
  };
  const first = v.matchedRules[0];
  if (first) {
    meta['guard.rule_id'] = first.ruleId;
    meta['guard.rule_name'] = first.ruleName;
    meta['guard.matched_rules'] = v.matchedRules.map((r) => r.ruleName);
  }
  if (v.observedRules.length > 0)
    meta['guard.observed_rules'] = v.observedRules.map((r) => r.ruleName);
  if (v.requiresApproval) meta['guard.requires_approval'] = true;
  if (v.exceptedRules.length > 0) {
    meta['guard.excepted_rules'] = v.exceptedRules.map((r) => r.ruleName);
    meta['guard.approved_by'] = [...new Set(v.exceptedRules.map((r) => r.exceptionRuleName))];
  }
  if (v.masked) meta['guard.masked'] = true;
  if (v.maskedFindings.length > 0) meta['guard.masked_findings'] = v.maskedFindings;
  if (v.failed) meta['guard.failed'] = true;
  if (v.error) meta['guard.error'] = v.error;
  g.update({
    metadata: meta,
    output: Object.fromEntries(Object.entries(meta).map(([k, val]) => [k.slice(6), val])),
  });
  const wouldMask =
    !v.masked &&
    !v.unanswered &&
    (v.maskedFindings.length > 0 || v.maskRules.some((r) => r.action === 'ALLOW'));
  const flagged =
    v.denied ||
    v.failed ||
    v.unanswered ||
    v.masked !== undefined ||
    wouldMask ||
    v.observedRules.length > 0;
  let status: string | undefined;
  if (v.blocked) status = `Blocked: ${v.reason}`;
  else if (v.denied || v.maskMissing) status = `Would block (${v.mode}): ${v.reason}`;
  else if (v.masked) status = `Masked: ${v.reason}`;
  else if (wouldMask) status = `Would mask (${v.mode}): ${v.reason}`;
  else if (v.observedRules[0]) status = `Observed: ${v.observedRules[0].ruleName}`;
  else if (v.unanswered) status = v.reason;
  g.end({ level: flagged ? 'WARNING' : undefined, statusMessage: status });
  if (v.blocked && host instanceof Span && host.observationType === 'tool') {
    host.update({
      level: 'WARNING',
      statusMessage: status,
      metadata: { 'guard.blocked_at': v.stage, 'guard.executed': v.stage !== 'TOOL_CALL' },
    });
  }
}
