// Lets a span be started with ids that were chosen before it, which is what a
// trace opened with a token needs (see token.ts).
//
// OpenTelemetry gives a span its ids when it starts and takes none from the
// caller. It does ask the provider's id generator for them, so the generator here
// hands out the ids that were asked for, once, and random ones the rest of the time.

import type { Context, Span, SpanOptions, Tracer } from '@opentelemetry/api';
import { RandomIdGenerator, type IdGenerator } from '@opentelemetry/sdk-trace-base';

const random = new RandomIdGenerator();

// The ids of the span being started by `startSpanAs`. Starting a span is
// synchronous, so nothing else can ask for an id in between.
let asked: { traceId?: string; spanId?: string } | undefined;

/** The id generator of every tracer provider this SDK builds. */
export const idGenerator: IdGenerator = {
  generateTraceId(): string {
    const traceId = asked?.traceId;
    if (asked === undefined || traceId === undefined) return random.generateTraceId();
    asked.traceId = undefined;
    return traceId;
  },
  generateSpanId(): string {
    const spanId = asked?.spanId;
    if (asked === undefined || spanId === undefined) return random.generateSpanId();
    asked.spanId = undefined;
    return spanId;
  },
};

/**
 * Starts a span with the given ids. Only a tracer whose provider uses
 * {@link idGenerator} takes them: any other gives the span ids of its own.
 */
export function startSpanAs(
  tracer: Tracer,
  ids: { traceId: string; spanId: string },
  name: string,
  options: SpanOptions | undefined,
  parent: Context
): Span {
  asked = { traceId: ids.traceId, spanId: ids.spanId };
  try {
    return tracer.startSpan(name, options, parent);
  } finally {
    asked = undefined;
  }
}
