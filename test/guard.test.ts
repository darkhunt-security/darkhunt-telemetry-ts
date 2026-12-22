/**
 * guard() against a stub /verify server: what reaches the server, what the caller
 * gets back, and what is recorded on the trace.
 */

import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
  type ReadableSpan,
} from '@opentelemetry/sdk-trace-base';

import { ATTR, GEN_AI } from '../src/attributes.js';
import { currentObservation } from '../src/current.js';
import { contextToSend } from '../src/guard/check.js';
import {
  configureGuard,
  DarkhuntBlockedError,
  guard,
  resetGuardConfig,
  type GuardConfigOptions,
  type Verdict,
} from '../src/guard/index.js';
import { registerOtelContextGlobals } from '../src/otel-globals.js';
import { traceToken } from '../src/token.js';
import { Trace } from '../src/trace.js';
import { CARD, MARKER, VerifyStub } from './support/verify-stub.js';

const META = ATTR.METADATA_PREFIX;

function setup() {
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
  return { exporter, tracer: provider.getTracer('test') };
}

function byName(exporter: InMemorySpanExporter, name: string): ReadableSpan[] {
  return exporter.getFinishedSpans().filter((s) => s.name === name);
}

describe('guard', () => {
  let stub: VerifyStub;
  let mem: ReturnType<typeof setup>;
  let calls: string[];

  const configure = (options: GuardConfigOptions = {}) =>
    configureGuard({ url: stub.url, apiKey: 'dh-test', mode: 'enforce', fail: 'open', ...options });
  const newTrace = (sessionId = 's-1') =>
    new Trace(mem.tracer, {
      name: 'agent',
      tenantId: 't1',
      workspaceId: 'ws1',
      applicationId: 'app1',
      sessionId,
      userId: 'u-1',
      agent: 'care-nav',
    });
  const sendReferral = guard(async function send_referral(input: {
    patientId: string;
    to: string;
  }) {
    calls.push(input.patientId);
    return `sent ${input.patientId} to ${input.to}`;
  });

  before(() => registerOtelContextGlobals());
  beforeEach(async () => {
    stub = await new VerifyStub().start();
    mem = setup();
    calls = [];
  });
  afterEach(async () => {
    await stub.stop();
    resetGuardConfig();
  });
  after(() => resetGuardConfig());

  // --- the request ---

  it('checks an allowed call before and after, with the run’s identity', async () => {
    configure();
    const trace = newTrace();
    const out = await trace.activate(() =>
      sendReferral({ patientId: 'p-1', to: 'gp@stmarys.health' })
    );
    trace.end();
    assert.equal(out, 'sent p-1 to gp@stmarys.health');
    assert.deepEqual(stub.stages(), ['TOOL_CALL:send_referral', 'TOOL_RESULT:send_referral']);
    const [pre, post] = stub.requests;
    assert.equal(pre!.path, '/api/t/t1/verify');
    assert.equal(pre!.headers.authorization, 'Bearer dh-test');
    assert.equal(pre!.body.sessionId, 's-1');
    assert.equal(pre!.body.userId, 'u-1');
    assert.equal(pre!.body.source, 'care-nav');
    assert.equal(pre!.body.applicationId, 'app1');
    assert.deepEqual(pre!.body.tool.arguments, { patientId: 'p-1', to: 'gp@stmarys.health' });
    assert.equal(post!.body.tool.result, 'sent p-1 to gp@stmarys.health');
    assert.equal(pre!.body.tool.callId, post!.body.tool.callId);
  });

  it('sends only the first (input) argument by default, or what `args` builds', async () => {
    configure();
    const withContext = guard(async function lookup(input: { id: string }, _runContext: object) {
      return input.id;
    });
    const positional = guard(async function add(a: number, b: number) {
      return a + b;
    });
    const mapped = guard(async (a: number, b: number) => a * b, {
      name: 'multiply',
      args: (a, b) => ({ a, b }),
    });
    await newTrace().activate(async () => {
      await withContext({ id: 'x' }, { secret: 'framework state' });
      await positional(1, 2);
      await mapped(3, 4);
    });
    const args = stub.requests
      .filter((r) => r.body.stage === 'TOOL_CALL')
      .map((r) => r.body.tool.arguments);
    assert.deepEqual(args, [{ id: 'x' }, { args: [1, 2] }, { a: 3, b: 4 }]);
  });

  it('sends a large result truncated', async () => {
    configure({ maxResultBytes: 100 });
    const big = guard(async function read_file() {
      return 'x'.repeat(10_000);
    });
    await newTrace().activate(() => big());
    const result = stub.requests[1]!.body.tool.result as {
      truncated: boolean;
      bytes: number;
      head: string;
    };
    assert.equal(result.truncated, true);
    assert.equal(result.bytes, 10_002);
    assert.equal(result.head.length, 100);
  });

  // --- decisions ---

  it('a deny before the call means the function never runs', async () => {
    configure();
    stub.deny('TOOL_CALL', 'send_referral');
    const out = await newTrace().activate(() =>
      sendReferral({ patientId: 'p-1', to: 'x@other.example' })
    );
    assert.deepEqual(calls, []);
    assert.equal(
      out,
      'Blocked by Darkhunt: No sending outside the care team. The send_referral tool was not run.'
    );
    assert.deepEqual(stub.stages(), ['TOOL_CALL:send_referral']);
  });

  it('a deny after the call withholds the output', async () => {
    configure();
    stub.deny('TOOL_RESULT', 'send_referral', 'Patient data in tool output');
    const out = await newTrace().activate(() => sendReferral({ patientId: 'p-1', to: 'gp@x' }));
    assert.deepEqual(calls, ['p-1']);
    assert.match(String(out), /^Withheld by Darkhunt: Patient data in tool output\./);
  });

  it('shadow mode records a deny but runs the tool', async () => {
    configure({ mode: 'shadow' });
    stub.deny('TOOL_CALL', 'send_referral');
    const trace = newTrace();
    const out = await trace.activate(() => sendReferral({ patientId: 'p-1', to: 'x' }));
    trace.end();
    assert.equal(out, 'sent p-1 to x');
    const [check] = byName(mem.exporter, 'darkhunt.guard.tool_call');
    assert.equal(check!.attributes[META + 'guard.blocked'], false);
    assert.match(String(check!.attributes[ATTR.STATUS_MESSAGE]), /^Would block \(shadow\)/);
  });

  it('observed rules are reported without blocking', async () => {
    configure();
    stub.observe('TOOL_RESULT', 'send_referral', 'Patient data in tool output');
    const seen: Verdict[] = [];
    configure({ onVerdict: (v) => seen.push(v) });
    const trace = newTrace();
    const out = await trace.activate(() => sendReferral({ patientId: 'p-1', to: 'x' }));
    trace.end();
    assert.equal(out, 'sent p-1 to x');
    assert.deepEqual(
      seen.at(-1)!.observedRules.map((r) => r.ruleName),
      ['Patient data in tool output']
    );
    const [check] = byName(mem.exporter, 'darkhunt.guard.tool_result');
    assert.equal(check!.attributes[ATTR.OBSERVATION_LEVEL], 'WARNING');
  });

  it('an unreachable Darkhunt follows the fail mode', async () => {
    for (const [fail, runs] of [
      ['open', true],
      ['closed', false],
    ] as const) {
      calls = [];
      configureGuard({
        url: 'http://127.0.0.1:9',
        apiKey: 'k',
        mode: 'enforce',
        fail,
        callTimeoutMs: 300,
      });
      const out = await newTrace().activate(() => sendReferral({ patientId: 'p-1', to: 'x' }));
      assert.equal(calls.length === 1, runs, `fail=${fail}`);
      if (!runs) assert.match(String(out), /^Blocked by Darkhunt: Darkhunt unavailable/);
    }
  });

  it('onDeny can throw or return what a function gives', async () => {
    configure();
    stub.deny('TOOL_CALL', 'get_labs');
    const throwing = guard(
      async function get_labs() {
        return ['hba1c'];
      },
      { onDeny: 'throw' }
    );
    const empty = guard(
      async function get_labs() {
        return ['hba1c'];
      },
      { onDeny: () => [] as string[] }
    );
    await newTrace().activate(async () => {
      await assert.rejects(throwing(), (err: unknown) => {
        assert.ok(err instanceof DarkhuntBlockedError);
        assert.equal(err.verdict.stage, 'TOOL_CALL');
        return true;
      });
      assert.deepEqual(await empty(), []);
    });
  });

  it('off mode makes no calls', async () => {
    configure({ mode: 'off' });
    assert.equal(await sendReferral({ patientId: 'p-1', to: 'x' }), 'sent p-1 to x');
    assert.equal(stub.requests.length, 0);
  });

  // --- recording ---

  it('records each check under a tool span, and marks a blocked tool', async () => {
    configure();
    stub.deny('TOOL_CALL', 'send_referral');
    const trace = newTrace();
    await trace.activate(() => sendReferral({ patientId: 'p-1', to: 'x' }));
    trace.end();
    const [tool] = byName(mem.exporter, 'send_referral');
    const [check] = byName(mem.exporter, 'darkhunt.guard.tool_call');
    const [root] = byName(mem.exporter, 'agent');
    assert.equal(tool!.attributes[ATTR.OBSERVATION_TYPE], 'tool');
    assert.equal(tool!.parentSpanContext?.spanId, root!.spanContext().spanId);
    assert.equal(check!.parentSpanContext?.spanId, tool!.spanContext().spanId);
    assert.equal(check!.attributes[ATTR.OBSERVATION_TYPE], 'guardrail');
    assert.equal(check!.attributes[META + 'guard.decision'], 'DENY');
    assert.equal(check!.attributes[META + 'guard.rule_name'], 'No sending outside the care team');
    assert.equal(tool!.attributes[ATTR.OBSERVATION_LEVEL], 'WARNING');
    assert.equal(tool!.attributes[META + 'guard.blocked_at'], 'TOOL_CALL');
    assert.equal(tool!.attributes[META + 'guard.executed'], false);
  });

  it('sends each check the trace and the span it is recorded as', async () => {
    configure();
    const trace = newTrace();
    await trace.activate(() => sendReferral({ patientId: 'p-1', to: 'x' }));
    trace.end();
    const [before] = byName(mem.exporter, 'darkhunt.guard.tool_call');
    const [after] = byName(mem.exporter, 'darkhunt.guard.tool_result');
    const [pre, post] = stub.requests;
    assert.equal(pre!.body.traceId, before!.spanContext().traceId);
    assert.equal(pre!.body.spanId, before!.spanContext().spanId);
    assert.equal(post!.body.traceId, after!.spanContext().traceId);
    assert.equal(post!.body.spanId, after!.spanContext().spanId);
  });

  it('reuses an existing span for the same tool instead of nesting a second one', async () => {
    configure();
    const trace = newTrace();
    await trace.startActiveSpan(
      'send_referral',
      { observationType: 'tool', toolName: 'send_referral' },
      () => sendReferral({ patientId: 'p-1', to: 'gp@x' })
    );
    trace.end();
    const tools = byName(mem.exporter, 'send_referral');
    assert.equal(tools.length, 1);
    const checks = mem.exporter
      .getFinishedSpans()
      .filter((s) => s.name.startsWith('darkhunt.guard.'));
    assert.deepEqual(
      new Set(checks.map((c) => c.parentSpanContext?.spanId)),
      new Set([tools[0]!.spanContext().spanId])
    );
  });

  it('outside a run, checks still go out on the configured routing', async () => {
    configure({ tenantId: 't9', workspaceId: 'ws9', applicationId: 'app9' });
    assert.equal(await sendReferral({ patientId: 'p-1', to: 'x' }), 'sent p-1 to x');
    assert.equal(stub.requests[0]!.path, '/api/t/t9/verify');
    assert.equal(stub.requests[0]!.body.applicationId, 'app9');
    assert.equal(stub.requests[0]!.body.sessionId, undefined);
    // Nothing is recorded, so there is no place in a trace to name.
    assert.equal(stub.requests[0]!.body.traceId, undefined);
    assert.equal(stub.requests[0]!.body.spanId, undefined);
  });

  // --- context and declaration ---

  it('trace.activate makes the trace current and restores the previous context', async () => {
    const trace = newTrace();
    assert.equal(currentObservation(), undefined);
    await trace.activate(async () => {
      assert.equal(currentObservation(), trace);
      await trace.startActiveSpan('step', (span) => assert.equal(currentObservation(), span));
      assert.equal(currentObservation(), trace);
    });
    assert.equal(currentObservation(), undefined);
    trace.end();
  });

  it('wraps sync functions too (the guarded function is async)', async () => {
    configure();
    const add = guard(function add(input: { a: number; b: number }) {
      return input.a + input.b;
    });
    assert.equal(await newTrace().activate(() => add({ a: 2, b: 3 })), 5);
  });

  it('sends the roles the run names for the person, and none when it names none', async () => {
    configure();
    const trace = newTrace();
    await trace.activate(() => sendReferral({ patientId: 'p-1', to: 'x' }));
    trace.update({ userRoles: ['administrator', 'administrator', 'support'] });
    await trace.activate(() => sendReferral({ patientId: 'p-2', to: 'x' }));
    assert.deepEqual(
      stub.requests.map((r) => r.body.userRoles),
      [undefined, undefined, ['administrator', 'support'], ['administrator', 'support']]
    );
  });

  it('leaves out roles the check would be refused for', async () => {
    configure();
    const many = Array.from({ length: 25 }, (_, i) => `role-${i}`);
    const trace = new Trace(mem.tracer, {
      name: 'agent',
      tenantId: 't1',
      workspaceId: 'ws1',
      applicationId: 'app1',
      userRoles: ['', 'x'.repeat(65), ...many],
    });
    await trace.activate(() => sendReferral({ patientId: 'p-1', to: 'x' }));
    assert.deepEqual(stub.requests[0]!.body.userRoles, many.slice(0, 20));
  });

  it('takes one role named as a string, and what is no role never breaks the tool', async () => {
    configure({ mode: 'shadow' });
    // What plain JavaScript can pass where the type asks for a list.
    const loose = (roles: unknown) => ({ userRoles: roles as string[] });
    const trace = newTrace().update(loose('administrator'));
    assert.equal(
      await trace.activate(() => sendReferral({ patientId: 'p-1', to: 'x' })),
      'sent p-1 to x'
    );
    trace.update(loose({ administrator: true }));
    assert.equal(
      await trace.activate(() => sendReferral({ patientId: 'p-2', to: 'x' })),
      'sent p-2 to x'
    );
    assert.deepEqual(
      stub.requests.map((r) => r.body.userRoles),
      [['administrator'], ['administrator'], undefined, undefined]
    );
  });

  it('sends what the run says about the situation, and nothing when it says nothing', async () => {
    configure();
    const trace = newTrace();
    await trace.activate(() => sendReferral({ patientId: 'p-1', to: 'x' }));
    trace.update({ context: { conversation: 'channel', people: 12, external: false } });
    await trace.activate(() => sendReferral({ patientId: 'p-2', to: 'x' }));
    trace.end();
    const said = { conversation: 'channel', people: 12, external: false };
    assert.deepEqual(
      stub.requests.map((r) => r.body.context),
      [undefined, undefined, said, said]
    );
    // Sent with checks only.
    for (const span of mem.exporter.getFinishedSpans()) {
      assert.ok(!JSON.stringify(span.attributes).includes('conversation'));
    }
  });

  it('takes the context at the start of a run, and in one recorded elsewhere', async () => {
    configure();
    const ids = {
      tenantId: 't1',
      workspaceId: 'ws1',
      applicationId: 'app1',
      context: { conversation: 'direct_message' },
    };
    const joined = Trace.join(mem.tracer, { ...ids, token: traceToken('ab'.repeat(16)) });
    for (const trace of [new Trace(mem.tracer, ids), joined]) {
      await trace.activate(() => sendReferral({ patientId: 'p-1', to: 'x' }));
    }
    assert.deepEqual(
      stub.requests.map((r) => r.body.context),
      Array(4).fill({ conversation: 'direct_message' })
    );
  });

  it('falls back to the configured context, which a run’s own replaces whole', async () => {
    configure({ context: { conversation: 'channel', region: 'eu' } });
    const trace = newTrace();
    await trace.activate(() => sendReferral({ patientId: 'p-1', to: 'x' }));
    trace.update({ context: { conversation: 'direct_message' } });
    await trace.activate(() => sendReferral({ patientId: 'p-2', to: 'x' }));
    assert.deepEqual(
      [stub.requests[0]!.body.context, stub.requests[2]!.body.context],
      [{ conversation: 'channel', region: 'eu' }, { conversation: 'direct_message' }]
    );
  });

  it('leaves out of the context what the check would be refused for', () => {
    const warnings: string[] = [];
    const emit = process.emitWarning;
    process.emitWarning = ((message: string) => warnings.push(message)) as typeof emit;
    try {
      assert.deepEqual(
        contextToSend({
          conversation: 'channel',
          'a.b_c-1': [1, 'two', true],
          unsaid: undefined,
          '1st': 'starts with a digit',
          ['n'.repeat(65)]: 'name too long',
          'with space': 'x',
          long: 'made-up-value'.repeat(30),
          nested: { a: 1 },
          nothing: null,
          notANumber: Number.NaN,
          mixed: ['kept', { a: 1 }, 'y'.repeat(257)],
          many: Array.from({ length: 25 }, (_, i) => i),
        }),
        {
          conversation: 'channel',
          'a.b_c-1': [1, 'two', true],
          mixed: ['kept'],
          many: Array.from({ length: 20 }, (_, i) => i),
        }
      );
      const names = Array.from({ length: 25 }, (_, i) => [`name-${i}`, i] as const);
      assert.deepEqual(
        contextToSend(Object.fromEntries(names)),
        Object.fromEntries(names.slice(0, 20))
      );
      for (const loose of ['channel', ['channel'], 7, {}, null]) {
        assert.equal(contextToSend(loose), undefined);
      }
    } finally {
      process.emitWarning = emit;
    }
    // Said once, and never with a value.
    assert.equal(warnings.length, 1);
    assert.ok(!warnings[0]!.includes('made-up-value'));
  });

  it('a deny that asks for approval says so, and nothing runs', async () => {
    const seen: Verdict[] = [];
    configure({ onVerdict: (v) => seen.push(v) });
    stub.requireApproval('TOOL_CALL', 'send_referral');
    const trace = newTrace();
    const out = await trace.activate(() => sendReferral({ patientId: 'p-1', to: 'x' }));
    trace.end();
    assert.deepEqual(calls, []);
    assert.equal(
      out,
      'Blocked by Darkhunt: Refunds need approval. The send_referral tool was not run. It needs approval.'
    );
    const verdict = seen.at(-1)!;
    assert.equal(verdict.blocked, true);
    assert.equal(verdict.requiresApproval, true);
    assert.deepEqual(
      verdict.approvalRules.map((r) => r.ruleId),
      ['r-3']
    );
    const [check] = byName(mem.exporter, 'darkhunt.guard.tool_call');
    assert.equal(check!.attributes[META + 'guard.requires_approval'], true);
  });

  it('an outright deny beside it leaves nothing to ask for', async () => {
    const seen: Verdict[] = [];
    configure({ onVerdict: (v) => seen.push(v) });
    stub.requireApproval('TOOL_CALL', 'send_referral', true);
    const trace = newTrace();
    const out = await trace.activate(() => sendReferral({ patientId: 'p-1', to: 'x' }));
    trace.end();
    assert.equal(seen.at(-1)!.requiresApproval, false);
    assert.deepEqual(
      seen.at(-1)!.approvalRules.map((r) => r.ruleId),
      ['r-3']
    );
    assert.doesNotMatch(String(out), /needs approval/);
    const [check] = byName(mem.exporter, 'darkhunt.guard.tool_call');
    assert.equal(check!.attributes[META + 'guard.requires_approval'], undefined);
  });

  it('an ordinary deny, an allow and no answer ask for no approval', async () => {
    const seen: Verdict[] = [];
    configure({ onVerdict: (v) => seen.push(v) });
    await newTrace().activate(() => sendReferral({ patientId: 'p-1', to: 'x' }));
    stub.deny('TOOL_CALL', 'send_referral');
    await newTrace().activate(() => sendReferral({ patientId: 'p-1', to: 'x' }));
    await stub.stop();
    await newTrace().activate(() => sendReferral({ patientId: 'p-1', to: 'x' }));
    assert.deepEqual(
      seen.map((v) => [v.decision, v.requiresApproval, v.exceptedRules.length]),
      [
        ['ALLOW', false, 0],
        ['ALLOW', false, 0],
        ['DENY', false, 0],
        [undefined, false, 0],
        [undefined, false, 0],
      ]
    );
  });

  it('a call an approval let through runs, and names the approval', async () => {
    const seen: Verdict[] = [];
    configure({ onVerdict: (v) => seen.push(v) });
    stub.approved('TOOL_CALL', 'send_referral');
    const trace = newTrace();
    const out = await trace.activate(() => sendReferral({ patientId: 'p-1', to: 'x' }));
    trace.end();
    assert.equal(out, 'sent p-1 to x');
    const verdict = seen[0]!;
    assert.equal(verdict.blocked, false);
    assert.equal(verdict.requiresApproval, false);
    assert.deepEqual(verdict.exceptedRules, [
      {
        ruleId: 'r-3',
        ruleName: 'Refunds need approval',
        exceptionRuleId: 'r-4',
        exceptionRuleName: 'Maria approved',
        expiresAt: '2026-12-06T18:00:00Z',
      },
    ]);
    const [check] = byName(mem.exporter, 'darkhunt.guard.tool_call');
    assert.equal(check!.attributes[META + 'guard.excepted_rules'], '["Refunds need approval"]');
    assert.equal(check!.attributes[META + 'guard.approved_by'], '["Maria approved"]');
  });

  // --- masking ---

  /** A tool that notes what it was run with, and returns it. */
  const echo = () => {
    const ran: unknown[][] = [];
    const note = guard(
      async (...args: unknown[]) => {
        ran.push(args);
        return args[0];
      },
      { name: 'note' }
    );
    return { ran, note };
  };

  it('says it uses masked content with every check it can use it in', async () => {
    configure();
    const mapped = guard(async (a: number) => a, { name: 'mapped', args: (a) => ({ a }) });
    const applied = guard(async (a: number) => a, {
      name: 'applied',
      args: (a) => ({ a }),
      applyArgs: ({ a }) => [a as number],
    });
    await newTrace().activate(async () => {
      await echo().note({ text: 'x' });
      await mapped(1);
      await applied(1);
    });
    assert.deepEqual(
      stub.requests.map((r) => [r.body.stage, r.body.tool.name, r.body.acceptsMasked]),
      [
        ['TOOL_CALL', 'note', true],
        ['TOOL_RESULT', 'note', true],
        ['TOOL_CALL', 'mapped', undefined],
        ['TOOL_RESULT', 'mapped', true],
        ['TOOL_CALL', 'applied', true],
        ['TOOL_RESULT', 'applied', true],
      ]
    );
  });

  it('gives the caller the masked result, and records it instead of the original', async () => {
    configure();
    stub.mask('TOOL_RESULT', 'read_order');
    const readOrder = guard(async function read_order(input: { id: string }) {
      return { id: input.id, note: `paid with ${CARD}`, lines: [CARD, 2] };
    });
    const trace = newTrace();
    const out = await trace.activate(() => readOrder({ id: 'o-1' }));
    trace.end();
    assert.deepEqual(out, { id: 'o-1', note: `paid with ${MARKER}`, lines: [MARKER, 2] });
    const [tool] = byName(mem.exporter, 'read_order');
    assert.deepEqual(JSON.parse(tool!.attributes[ATTR.OBSERVATION_OUTPUT] as string), out);
    const [check] = byName(mem.exporter, 'darkhunt.guard.tool_result');
    assert.equal(check!.attributes[META + 'guard.decision'], 'ALLOW');
    assert.equal(check!.attributes[META + 'guard.blocked'], false);
    assert.equal(check!.attributes[META + 'guard.masked'], true);
    assert.equal(check!.attributes[META + 'guard.masked_findings'], '["credit_card"]');
    assert.equal(check!.attributes[ATTR.STATUS_MESSAGE], 'Masked: Mask card numbers');
    assert.equal(check!.attributes[ATTR.OBSERVATION_LEVEL], 'WARNING');
    assert.ok(
      !JSON.stringify(mem.exporter.getFinishedSpans().map((s) => s.attributes)).includes(CARD)
    );
  });

  it('a masked result over the size limit is the masked beginning, never the original', async () => {
    configure({ maxResultBytes: 100 });
    stub.mask('TOOL_RESULT', 'read_file');
    const text = `${CARD} ${'x'.repeat(200)} ${CARD}`;
    const readFile = guard(async function read_file() {
      return text;
    });
    const out = await newTrace().activate(() => readFile());
    assert.deepEqual(out, {
      truncated: true,
      bytes: Buffer.byteLength(JSON.stringify(text)),
      head: JSON.stringify(text).slice(0, 100).replace(CARD, MARKER),
    });
  });

  it('with `applyResult`, the caller decides what a masked result becomes, or refuses it', async () => {
    configure({ fail: 'open' });
    stub.mask('TOOL_RESULT', 'read_page');
    const page = { note: CARD, at: new Date(0) };
    const read = async () => page;
    const kept = guard(read, {
      name: 'read_page',
      applyResult: (masked, original) => ({
        note: (masked as { note: string }).note,
        at: original.at,
      }),
    });
    assert.deepEqual(await newTrace().activate(() => kept()), { note: MARKER, at: page.at });

    const refuses = guard(read, {
      name: 'read_page',
      applyResult: () => {
        throw new Error('the code after it cannot use this');
      },
    });
    const out = await newTrace().activate(() => refuses());
    assert.match(String(out), /^Withheld by Darkhunt: Mask card numbers\./);
    const check = byName(mem.exporter, 'darkhunt.guard.tool_result').at(-1)!;
    assert.equal(check.attributes[META + 'guard.blocked'], true);
    assert.equal(check.attributes[META + 'guard.masked'], undefined);
  });

  it('runs the tool with the masked arguments, and records those', async () => {
    configure();
    stub.mask('TOOL_CALL', 'note');
    const { ran, note } = echo();
    const context = { signal: () => 'framework state', card: CARD };
    const trace = newTrace();
    const out = await trace.activate(() => note({ text: `card ${CARD}`, n: 1 }, context));
    trace.end();
    const masked = { text: `card ${MARKER}`, n: 1 };
    assert.deepEqual(out, masked);
    assert.deepEqual(ran[0]![0], masked);
    assert.equal(ran[0]![1], context);
    const [tool] = byName(mem.exporter, 'note');
    assert.deepEqual(JSON.parse(tool!.attributes[GEN_AI.TOOL_CALL_ARGUMENTS] as string), masked);
    // The check of the result says what the tool was run with.
    assert.deepEqual(stub.requests[1]!.body.tool.arguments, masked);
  });

  it('masks positional arguments in place, and leaves the others as they are', async () => {
    configure();
    stub.mask('TOOL_CALL', 'note');
    const { ran, note } = echo();
    const when = new Date(0);
    await newTrace().activate(() => note(`card ${CARD}`, when, 3));
    assert.deepEqual(ran, [[`card ${MARKER}`, when, 3]]);
    assert.equal(ran[0]![1], when);
  });

  it('with `args`, masks through `applyArgs`, and blocks without it', async () => {
    configure();
    stub.mask('TOOL_CALL', 'send');
    const sent: string[] = [];
    const send = async (to: string, text: string) => {
      sent.push(`${to}: ${text}`);
      return 'sent';
    };
    const args = (to: string, text: string) => ({ to, text });
    const run = (fn: (to: string, text: string) => Promise<string>) =>
      newTrace().activate(() => fn('desk', CARD));

    assert.equal(
      await run(guard(send, { name: 'send', args })),
      'Blocked by Darkhunt: Mask card numbers. The send tool was not run.'
    );
    assert.deepEqual(sent, []);

    const applyArgs = (masked: Record<string, unknown>, to: string): [string, string] => [
      to,
      String(masked.text),
    ];
    assert.equal(await run(guard(send, { name: 'send', args, applyArgs })), 'sent');
    assert.deepEqual(sent, [`desk: ${MARKER}`]);

    // No exact way back: nothing runs, whatever the fail mode is.
    const refuses = guard(send, {
      name: 'send',
      args,
      applyArgs: () => {
        throw new Error('no way back');
      },
    });
    const trace = newTrace();
    assert.equal(
      await trace.activate(() => refuses('desk', CARD)),
      'Blocked by Darkhunt: Mask card numbers. The send tool was not run.'
    );
    assert.equal(sent.length, 1);
    const check = byName(mem.exporter, 'darkhunt.guard.tool_call').at(-1)!;
    assert.equal(check.attributes[META + 'guard.blocked'], true);
    assert.equal(check.attributes[META + 'guard.masked'], undefined);
    assert.equal(check.attributes[ATTR.STATUS_MESSAGE], 'Blocked: Mask card numbers');
    assert.equal(check.attributes[META + 'guard.error'], 'masked content could not be put to use');
  });

  it('shadow replaces nothing and says what would be masked', async () => {
    const seen: Verdict[] = [];
    configure({ mode: 'shadow', onVerdict: (v) => seen.push(v) });
    stub.mask('TOOL_CALL', 'note');
    stub.mask('TOOL_RESULT', 'note');
    const { ran, note } = echo();
    const input = { text: CARD };
    assert.equal(await newTrace().activate(() => note(input)), input);
    assert.equal(ran[0]![0], input);
    assert.deepEqual(
      stub.requests.map((r) => r.body.acceptsMasked),
      [true, true]
    );
    for (const v of seen) {
      assert.equal(v.masked, undefined);
      assert.deepEqual(v.maskedFindings, ['credit_card']);
    }
    const [check] = byName(mem.exporter, 'darkhunt.guard.tool_result');
    assert.equal(check!.attributes[ATTR.STATUS_MESSAGE], 'Would mask (shadow): Mask card numbers');
    assert.equal(check!.attributes[META + 'guard.masked'], undefined);
    assert.equal(check!.attributes[META + 'guard.masked_findings'], '["credit_card"]');
  });

  it('names the rule that denied, where one that masks matched first', async () => {
    configure({ fail: 'open' });
    stub.rules.set('TOOL_CALL:note', {
      decision: 'DENY',
      matchedRules: [
        { ruleId: 'r-5', ruleName: 'Mask card numbers', action: 'ALLOW', masks: true },
        { ruleId: 'r-6', ruleName: 'No keys', action: 'DENY' },
      ],
    });
    const { ran, note } = echo();
    const out = await newTrace().activate(() => note({ text: CARD }));
    assert.equal(out, 'Blocked by Darkhunt: No keys. The note tool was not run.');
    assert.deepEqual(ran, []);
    const [check] = byName(mem.exporter, 'darkhunt.guard.tool_call');
    assert.equal(check!.attributes[META + 'guard.rule_id'], 'r-6');
    assert.equal(check!.attributes[META + 'guard.rule_name'], 'No keys');
  });

  it('never goes on with the original when the masked content does not come', async () => {
    configure({ fail: 'open' });
    const matchedRules = [
      { ruleId: 'r-5', ruleName: 'Mask card numbers', action: 'ALLOW', masks: true },
    ];
    const answers = [
      { decision: 'ALLOW', matchedRules },
      { decision: 'ALLOW', matchedRules, masked: null },
      { decision: 'ALLOW', matchedRules, masked: { findings: { credit_card: 1 } } },
      { decision: 'ALLOW', masked: { arguments: 'text', findings: {} } },
    ];
    for (const stage of ['TOOL_CALL', 'TOOL_RESULT']) {
      for (const answer of answers) {
        stub.rules.clear();
        stub.rules.set(`${stage}:note`, answer);
        const { ran, note } = echo();
        const out = await newTrace().activate(() => note({ text: CARD }));
        assert.match(String(out), /by Darkhunt: /);
        assert.equal(ran.length, stage === 'TOOL_CALL' ? 0 : 1);
      }
    }
    // Positional arguments that came back as something else.
    stub.rules.clear();
    stub.rules.set('TOOL_CALL:note', {
      decision: 'ALLOW',
      matchedRules,
      masked: { arguments: { args: [MARKER] }, findings: { credit_card: 1 } },
    });
    const { ran, note } = echo();
    assert.match(String(await newTrace().activate(() => note(CARD, 2))), /was not run/);
    assert.deepEqual(ran, []);
  });

  it('enforce needs a fail mode, and an anonymous function needs a name', () => {
    assert.throws(() => configureGuard({ mode: 'enforce' }), /needs a fail mode/);
    assert.throws(() => guard(async () => 1), /needs a name/);
  });
});
