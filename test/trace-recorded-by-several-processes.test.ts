/**
 * Tests for a run that several processes record: its token is made before any of
 * them begins (`traceToken`), each records its steps under it (`joinTrace`), and
 * one records the trace itself, with it (`trace({ token })`). What matters is that
 * every step ends up a child of the ONE trace span, whichever process sent what.
 */

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';

import { DarkhuntTelemetry } from '../src/client.js';
import { currentObservation } from '../src/current.js';
import { idGeneratorFor } from '../src/ids.js';
import { traceToken } from '../src/index.js';
import { registerOtelContextGlobals } from '../src/otel-globals.js';
import { ATTR } from '../src/attributes.js';
import { HANDOFF_LINK_KIND, LINK_KIND_ATTR } from '../src/span.js';
import { traceToken as workflowTraceToken } from '../src/temporal/workflow-interceptors.js';
import { Trace } from '../src/trace.js';
import { ROUTING, spanByName } from './support/in-memory-tracer.js';

registerOtelContextGlobals();

const SEED = '3f2a9c1e-8f14-4e45-bce1-0a1b2c3d4e5f';
const SEED_SPAN = 'bce10a1b2c3d4e5f';
const UPSTREAM = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';
const UPSTREAM_TRACE = '0af7651916cd43dd8448eb211c80319c';
const UPSTREAM_SPAN = 'b7ad6b7169203331';

/** One process: a tracer of this SDK's kind, and what it exported. */
function oneProcess() {
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({
    spanProcessors: [new SimpleSpanProcessor(exporter)],
    idGenerator: idGeneratorFor(),
  });
  return { exporter, tracer: provider.getTracer('test') };
}

describe('traceToken', () => {
  it('is in the trace of the upstream it answers, with a span of its own', () => {
    assert.equal(traceToken(SEED, UPSTREAM), `00-${UPSTREAM_TRACE}-${SEED_SPAN}-01`);
  });

  it('is a trace of its own without an upstream', () => {
    assert.equal(traceToken(SEED), `00-3f2a9c1e8f144e45${SEED_SPAN}-${SEED_SPAN}-01`);
  });

  it('gives the same token for the same seed, however the seed is written', () => {
    assert.equal(traceToken(SEED.toUpperCase(), UPSTREAM), traceToken(SEED, UPSTREAM));
    assert.equal(traceToken(SEED.replace(/-/g, ''), UPSTREAM), traceToken(SEED, UPSTREAM));
  });

  it('keeps an upstream that is not sampled unsampled', () => {
    const unsampled = `00-${UPSTREAM_TRACE}-${UPSTREAM_SPAN}-00`;
    assert.equal(traceToken(SEED, unsampled), `00-${UPSTREAM_TRACE}-${SEED_SPAN}-00`);
  });

  it('is a trace of its own when the upstream is not a token', () => {
    assert.equal(traceToken(SEED, 'not-a-token'), traceToken(SEED));
    assert.equal(traceToken(SEED, ''), traceToken(SEED));
  });

  it('refuses a seed that is not 32 hex digits, or is all zeros', () => {
    assert.throws(() => traceToken('abc'), TypeError);
    assert.throws(() => traceToken('z'.repeat(32)), TypeError);
    assert.throws(() => traceToken('0'.repeat(32)), TypeError);
    assert.throws(() => traceToken(`${'1'.repeat(16)}${'0'.repeat(16)}`), TypeError);
  });

  it('is the same function on the workflow subpath', () => {
    assert.equal(workflowTraceToken, traceToken);
  });
});

describe('a trace opened with a token', () => {
  it('has the ids the token names, nested under the upstream it was made within', () => {
    const { exporter, tracer } = oneProcess();
    const token = traceToken(SEED, UPSTREAM);

    const trace = new Trace(tracer, { ...ROUTING, name: 'run', token, handoffFrom: [UPSTREAM] });
    assert.equal(trace.handoffToken(), token);
    trace.end();

    const run = spanByName(exporter, 'run');
    assert.equal(run.spanContext().traceId, UPSTREAM_TRACE);
    assert.equal(run.spanContext().spanId, SEED_SPAN);
    assert.equal(run.parentSpanContext?.spanId, UPSTREAM_SPAN);
    assert.equal(run.links[0]?.attributes?.[LINK_KIND_ATTR], HANDOFF_LINK_KIND);
  });

  it('is a root of its own trace when the token names no upstream', () => {
    const { exporter, tracer } = oneProcess();
    const token = traceToken(SEED);

    new Trace(tracer, { ...ROUTING, name: 'run', token }).end();

    const run = spanByName(exporter, 'run');
    assert.equal(run.spanContext().traceId, `3f2a9c1e8f144e45${SEED_SPAN}`);
    assert.equal(run.spanContext().spanId, SEED_SPAN);
    assert.equal(run.parentSpanContext, undefined);
  });

  it('stays in the token’s trace when the upstream is in another: a link, not a parent', () => {
    const { exporter, tracer } = oneProcess();
    const token = traceToken(SEED);

    new Trace(tracer, { ...ROUTING, name: 'run', token, handoffFrom: [UPSTREAM] }).end();

    const run = spanByName(exporter, 'run');
    assert.equal(run.spanContext().traceId, `3f2a9c1e8f144e45${SEED_SPAN}`);
    assert.equal(run.parentSpanContext, undefined);
    assert.equal(run.links.length, 1);
    assert.equal(run.links[0]?.context.spanId, UPSTREAM_SPAN);
  });

  it('begins when it is said to have begun', () => {
    const { exporter, tracer } = oneProcess();
    const began = new Date('2026-12-12T10:00:00.000Z');
    const ended = new Date('2026-12-12T10:03:00.000Z');

    new Trace(tracer, { ...ROUTING, name: 'run', token: traceToken(SEED), startTime: began }).end(
      ended
    );

    const run = spanByName(exporter, 'run');
    assert.equal(run.startTime[0], began.getTime() / 1000);
    assert.equal(run.endTime[0], ended.getTime() / 1000);
  });

  it('gives the spans opened after it ids of their own', () => {
    const { exporter, tracer } = oneProcess();
    const trace = new Trace(tracer, { ...ROUTING, name: 'run', token: traceToken(SEED) });
    trace.span('step').end();
    trace.end();

    assert.notEqual(spanByName(exporter, 'step').spanContext().spanId, SEED_SPAN);
    assert.equal(spanByName(exporter, 'step').parentSpanContext?.spanId, SEED_SPAN);
  });

  it('refuses a token that is not one', () => {
    const { tracer } = oneProcess();
    assert.throws(() => new Trace(tracer, { ...ROUTING, token: 'not-a-token' }), TypeError);
  });
});

describe('joinTrace', () => {
  it('records steps under the token and no span for the trace', () => {
    const { exporter, tracer } = oneProcess();
    const token = traceToken(SEED, UPSTREAM);

    const share = Trace.join(tracer, { ...ROUTING, token, sessionId: 's1', userId: 'u1' });
    assert.equal(share.handoffToken(), token);
    share.generation('model call', { model: 'm' }).end();
    share.span('reply', { observationType: 'tool', toolName: 'reply' }).end();
    share.update({ userEmail: 'a@example.com' });
    share.end();

    const spans = exporter.getFinishedSpans();
    assert.deepEqual(spans.map((s) => s.name).sort(), ['model call', 'reply']);
    for (const span of spans) {
      assert.equal(span.spanContext().traceId, UPSTREAM_TRACE);
      assert.equal(span.parentSpanContext?.spanId, SEED_SPAN);
      assert.equal(span.attributes[ATTR.SESSION_ID], 's1');
      assert.equal(span.attributes[ATTR.TENANT_ID], ROUTING.tenantId);
    }
  });

  it('puts the steps of two processes under the one trace a third records', () => {
    const a = oneProcess();
    const b = oneProcess();
    const closer = oneProcess();
    const token = traceToken(SEED, UPSTREAM);
    const run = { ...ROUTING, name: 'conversation', sessionId: 's1' };

    Trace.join(a.tracer, { ...run, token })
      .generation('model call')
      .end();
    Trace.join(b.tracer, { ...run, token })
      .span('reply')
      .end();
    new Trace(closer.tracer, { ...run, token, handoffFrom: [UPSTREAM] }).end();

    const root = spanByName(closer.exporter, 'conversation');
    assert.equal(closer.exporter.getFinishedSpans().length, 1);
    for (const step of [spanByName(a.exporter, 'model call'), spanByName(b.exporter, 'reply')]) {
      assert.equal(step.parentSpanContext?.spanId, root.spanContext().spanId);
      assert.equal(step.spanContext().traceId, root.spanContext().traceId);
      assert.equal(step.attributes[ATTR.TRACE_NAME], 'conversation');
    }
  });

  it('is the current run while active, so a guarded tool reads its session', () => {
    const { tracer } = oneProcess();
    const share = Trace.join(tracer, { ...ROUTING, token: traceToken(SEED), sessionId: 's1' });
    assert.equal(
      share.activate(() => currentObservation()),
      share
    );
  });

  it('refuses a token that is not one', () => {
    const { tracer } = oneProcess();
    assert.throws(() => Trace.join(tracer, { ...ROUTING, token: 'not-a-token' }), TypeError);
  });
});

describe('DarkhuntTelemetry', () => {
  const KEYS = ['DARKHUNT_TENANT_ID', 'DARKHUNT_WORKSPACE_ID', 'DARKHUNT_APPLICATION_ID'] as const;
  let env: Record<string, string | undefined>;
  beforeEach(() => {
    env = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
    for (const k of KEYS) delete process.env[k];
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('joins with the client’s routing defaults, and requires them', () => {
    const token = traceToken(SEED);
    const dh = new DarkhuntTelemetry({ enabled: false, ...ROUTING });
    const share = dh.joinTrace({ token, sessionId: 's1' });
    assert.equal(share.tenantId, ROUTING.tenantId);
    assert.equal(share.sessionId, 's1');
    assert.equal(share.handoffToken(), token);

    const bare = new DarkhuntTelemetry({ enabled: false });
    assert.throws(() => bare.joinTrace({ token }), /tenantId is required/);
  });

  it('opens a trace with the token it was given: the client’s own tracer takes it', async () => {
    const token = traceToken(SEED, UPSTREAM);
    const dh = new DarkhuntTelemetry({ ...ROUTING, internal: true, baseUrl: 'http://127.0.0.1:9' });
    try {
      const trace = dh.trace({ token, handoffFrom: [UPSTREAM] });
      assert.equal(trace.handoffToken(), token);
      assert.equal(trace.span('step').handoffToken().split('-')[1], UPSTREAM_TRACE);
    } finally {
      await dh.shutdown();
    }
  });
});
