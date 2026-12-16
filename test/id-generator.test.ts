/**
 * Tests for the client's `idGenerator` option: the ids of its spans come from the
 * caller's generator, except the ids a trace's `token` already names. Read from the
 * spans themselves, so they hold only if the option reaches the tracer.
 */

import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import { DarkhuntTelemetry, traceToken, Trace, type IdGenerator } from '../src/index.js';
import { ROUTING, setup } from './support/in-memory-tracer.js';

const SEED = '3f2a9c1e-8f14-4e45-bce1-0a1b2c3d4e5f';
const SEED_TRACE = '3f2a9c1e8f144e45bce10a1b2c3d4e5f';
const SEED_SPAN = 'bce10a1b2c3d4e5f';
const UPSTREAM = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';
const UPSTREAM_TRACE = '0af7651916cd43dd8448eb211c80319c';

/** Counts up behind a prefix, so an id says which generator made it, and in what order. */
class Counting implements IdGenerator {
  private spans = 0;
  private traces = 0;
  constructor(private readonly prefix: string) {}
  generateSpanId(): string {
    return this.prefix + String(++this.spans).padStart(16 - this.prefix.length, '0');
  }
  generateTraceId(): string {
    return this.prefix + String(++this.traces).padStart(32 - this.prefix.length, '0');
  }
}

/** `<trace id>:<span id>` of a trace's or a span's own span. */
function idsOf(of: { handoffToken(): string }): string {
  const [, traceId, spanId] = of.handoffToken().split('-');
  return `${traceId}:${spanId}`;
}

const spanId = (prefix: string, n: number) => prefix + String(n).padStart(16 - prefix.length, '0');
const traceId = (prefix: string, n: number) => prefix + String(n).padStart(32 - prefix.length, '0');

describe('the idGenerator option', () => {
  const clients: DarkhuntTelemetry[] = [];
  // The spans are never ended, so nothing is sent to the address.
  function client(idGenerator?: IdGenerator, enabled = true): DarkhuntTelemetry {
    const dh = new DarkhuntTelemetry({
      ...ROUTING,
      internal: true,
      baseUrl: 'http://127.0.0.1:9',
      enabled,
      ...(idGenerator ? { idGenerator } : {}),
    });
    clients.push(dh);
    return dh;
  }
  afterEach(async () => {
    for (const dh of clients.splice(0)) await dh.shutdown();
  });

  it('makes the ids of the trace and of every span in it', () => {
    const trace = client(new Counting('a')).trace();
    const generation = trace.generation('model call');
    const tool = generation.span('tool');

    assert.equal(idsOf(trace), `${traceId('a', 1)}:${spanId('a', 1)}`);
    assert.equal(idsOf(generation), `${traceId('a', 1)}:${spanId('a', 2)}`);
    assert.equal(idsOf(tool), `${traceId('a', 1)}:${spanId('a', 3)}`);
  });

  it('leaves the ids random when it is not given', () => {
    const dh = client();
    const [one, two] = [idsOf(dh.trace()), idsOf(dh.trace())];
    assert.match(one, /^[0-9a-f]{32}:[0-9a-f]{16}$/);
    assert.notEqual(one, two);
  });

  it('gives way to a token for the trace, and makes the ids of the steps under it', () => {
    const dh = client(new Counting('a'));
    const trace = dh.trace({ token: traceToken(SEED) });
    const step = trace.span('step');
    const next = dh.trace();

    assert.equal(idsOf(trace), `${SEED_TRACE}:${SEED_SPAN}`);
    assert.equal(idsOf(step), `${SEED_TRACE}:${spanId('a', 1)}`);
    assert.equal(idsOf(next), `${traceId('a', 1)}:${spanId('a', 2)}`);
  });

  it('does not see the trace id of a token whose trace nested under its upstream', () => {
    // OpenTelemetry asks for no trace id then, so the token's is left over.
    const dh = client(new Counting('a'));
    const token = traceToken(SEED, UPSTREAM);

    assert.equal(
      idsOf(dh.trace({ token, handoffFrom: [UPSTREAM] })),
      `${UPSTREAM_TRACE}:${SEED_SPAN}`
    );
    assert.equal(idsOf(dh.trace()), `${traceId('a', 1)}:${spanId('a', 1)}`);
  });

  it('makes the ids of the steps of a joined trace', () => {
    const share = client(new Counting('a')).joinTrace({ token: traceToken(SEED) });
    assert.equal(idsOf(share.span('step')), `${SEED_TRACE}:${spanId('a', 1)}`);
  });

  it('belongs to its own client: others in the process keep theirs', () => {
    const a = client(new Counting('a'));
    const b = client(new Counting('b'));
    const plain = client();

    const traceA = a.trace();
    const traceB = b.trace({ token: traceToken(SEED) });
    const stepA = traceA.span('step');
    const stepB = traceB.span('step');

    assert.equal(idsOf(stepA), `${traceId('a', 1)}:${spanId('a', 2)}`);
    assert.equal(idsOf(traceB), `${SEED_TRACE}:${SEED_SPAN}`);
    assert.equal(idsOf(stepB), `${SEED_TRACE}:${spanId('b', 1)}`);
    assert.equal(idsOf(b.trace()), `${traceId('b', 1)}:${spanId('b', 2)}`);
    assert.doesNotMatch(idsOf(plain.trace()), /^[ab]0{20}/);
  });

  it('is not used by a tracer the client did not build', () => {
    const asked: string[] = [];
    const own: IdGenerator = {
      generateSpanId: () => (asked.push('span'), spanId('a', 1)),
      generateTraceId: () => (asked.push('trace'), traceId('a', 1)),
    };
    client(own, false).trace().span('step');
    client(own);
    new Trace(setup().tracer, ROUTING).span('step');

    assert.deepEqual(asked, []);
  });
});
