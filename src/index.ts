export { DarkhuntTelemetry, type DarkhuntTelemetryOptions } from './client.js';
// OpenTelemetry's own type, for writing the `idGenerator` option without depending on it.
export type { IdGenerator } from '@opentelemetry/sdk-trace-node';
export { registerOtelContextGlobals } from './otel-globals.js';
export { currentObservation } from './current.js';
// Darkhunt enforcement on tool calls, the request and the answer (also at the
// `./guard` subpath). The optional
// Microsoft AGT plug-in lives at the separate `./agt` subpath.
export {
  guard,
  configureGuard,
  getGuardConfig,
  resetGuardConfig,
  Verdict,
  DarkhuntBlockedError,
  checkInput,
  checkOutput,
  refusal,
  type Content,
  type ContentCheckOptions,
  type GuardOptions,
  type GuardConfig,
  type GuardConfigOptions,
  type GuardMode,
  type FailMode,
  type RuleMatch,
  type ExceptedRule,
  type MaskedContent,
} from './guard/index.js';
export {
  Trace,
  type TraceArgs,
  type JoinTraceArgs,
  type TraceUpdateArgs,
  type HandoffToken,
} from './trace.js';
// The token of a run several processes record, made before any of them begins.
// Also at the `./temporal/workflow` subpath, for a workflow to make one.
export { traceToken } from './token.js';
export {
  Span,
  Generation,
  type ChatMessage,
  type SpanOptions,
  type SpanUpdateOptions,
  type SpanEndOptions,
  type GenerationOptions,
  type GenerationUpdateOptions,
  type GenerationEndOptions,
} from './span.js';
export type {
  ObservationType,
  ObservationLevel,
  Usage,
  Cost,
  Metadata,
  GuardContext,
  GuardContextValue,
} from './types.js';
// Dependency-free transport helpers for carrying a handoff token across a service
// boundary (HTTP `traceparent` header / queue message metadata). Also available at
// the `./transports` subpath. The optional Temporal interceptors live at the
// separate `./temporal` subpath and are intentionally NOT re-exported here, so the
// core entry loads with zero Temporal packages installed.
export {
  TRACEPARENT_HEADER,
  handoffToHttpHeaders,
  handoffFromHttpHeaders,
  type HttpHeadersLike,
  HANDOFF_MESSAGE_META_KEY,
  handoffToMessageMeta,
  handoffFromMessageMeta,
  handoffsFromMessages,
  type MessageMeta,
  type MessageMetaValue,
} from './transports/index.js';
