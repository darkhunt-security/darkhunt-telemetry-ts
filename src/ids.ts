// Lets a span be started with ids that were chosen before it, which is what a
// trace opened with a token needs (see token.ts).
//
// OpenTelemetry gives a span its ids when it starts and takes none from the
// caller. It does ask the provider's id generator for them, so the generator here
// hands out the ids that were asked for, once, and the client's own the rest of the
// time: random ones, unless it was given an `idGenerator`.

import type { Context, Span, SpanOptions, Tracer } from '@opentelemetry/api';
import { RandomIdGenerator, type IdGenerator } from '@opentelemetry/sdk-trace-base';

// The ids of the span being started by `startSpanAs`. Starting a span is
// synchronous, so nothing else can ask for an id in between, and every client can
// share it.
let asked: { traceId?: string; spanId?: string } | undefined;

/**
 * The id generator of a tracer provider this SDK builds: the ids asked for with
 * {@link startSpanAs} come first, `own` makes all the others.
 */
export function idGeneratorFor(own: IdGenerator = new RandomIdGenerator()): IdGenerator {
  return {
    generateTraceId(): string {
      const traceId = asked?.traceId;
      if (asked === undefined || traceId === undefined) return own.generateTraceId();
      asked.traceId = undefined;
      return traceId;
    },
    generateSpanId(): string {
      const spanId = asked?.spanId;
      if (asked === undefined || spanId === undefined) return own.generateSpanId();
      asked.spanId = undefined;
      return spanId;
    },
  };
}

/**
 * Starts a span with the given ids. Only a tracer whose provider uses
 * {@link idGeneratorFor} takes them: any other gives the span ids of its own.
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
