// The token of a trace, made before the trace is recorded.
//
// A trace is normally known by the token its root span is given when it opens, in
// the process that opens it. A run that several processes record has no such
// process: each records its share, and none of them holds the root while the others
// work. So the token is made first, by whatever starts the run, and handed to all
// of them. Each records its steps under it (`joinTrace`), and one records the trace
// itself, with it (`trace({ token })`).
//
// This module is workflow-sandbox-safe: pure JS, no imports, and no randomness or
// clock of its own. A Temporal workflow must stay deterministic, so the caller
// brings the randomness.

const TOKEN = /^[0-9a-f]{2}-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;
const SEED = /^[0-9a-f]{32}$/;
const NO_TRACE = '0'.repeat(32);
const NO_SPAN = '0'.repeat(16);

/** What a token says: the trace, the span in it, and whether it is sampled. */
export interface TokenIds {
  traceId: string;
  spanId: string;
  traceFlags: number;
}

/** Reads a token. Undefined when it is not one. */
export function tokenIds(token: string): TokenIds | undefined {
  const parts = TOKEN.exec(token);
  if (parts === null) return undefined;
  const [, traceId, spanId, flags] = parts;
  if (traceId === undefined || traceId === NO_TRACE) return undefined;
  if (spanId === undefined || spanId === NO_SPAN) return undefined;
  return { traceId, spanId, traceFlags: Number.parseInt(flags ?? '01', 16) };
}

/**
 * The token of a trace that is yet to be recorded.
 *
 * Hand it to every process that records a share of the run. Each records its steps
 * under it with `joinTrace({ token })`, and the one that knows when the run began
 * and ended records the trace itself with `trace({ token })`.
 *
 * @param seed 32 hex digits of randomness, as a UUID is: dashes are ignored. In a
 *   Temporal workflow pass `uuid4()`, which replays to the same value; anywhere
 *   else, `crypto.randomUUID()`. The same seed gives the same token.
 * @param within The token of the upstream the run answers: the new trace is in its
 *   trace, so that `trace({ token, handoffFrom: [within] })` nests under it. Left
 *   out, or not a token, the trace is one of its own.
 */
export function traceToken(seed: string, within?: string): string {
  const hex = seed.replace(/-/g, '').toLowerCase();
  if (!SEED.test(hex)) {
    throw new TypeError(
      'darkhunt-telemetry: traceToken() needs a seed of 32 hex digits, such as a UUID'
    );
  }
  const spanId = hex.slice(16);
  if (hex === NO_TRACE || spanId === NO_SPAN) {
    throw new TypeError('darkhunt-telemetry: traceToken() needs a seed that is not all zeros');
  }
  const upstream = within === undefined ? undefined : tokenIds(within);
  const traceId = upstream?.traceId ?? hex;
  const flags = (upstream?.traceFlags ?? 1).toString(16).padStart(2, '0');
  return `00-${traceId}-${spanId}-${flags}`;
}
