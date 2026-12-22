/**
 * A `/verify` stand-in for guard tests: records each request and answers from
 * `rules`, a `${stage}:${tool}` → response map (ALLOW when absent).
 */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface RecordedRequest {
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: {
    stage: string;
    sessionId?: string;
    traceId?: string;
    spanId?: string;
    userId?: string;
    userRoles?: string[];
    context?: Record<string, unknown>;
    acceptsMasked?: boolean;
    source?: string;
    applicationId?: string;
    tool: { name: string; callId: string; arguments: unknown; result?: unknown };
    messages?: { role: string; content: string }[];
  };
}

/** What the masking rule of {@link VerifyStub.mask} finds. */
export const CARD = '4111 1111 1111 1111';
export const MARKER = '[CREDIT_CARD]';

type Answer = Record<string, unknown>;

/** The checked tool's name; empty for a request or answer check, which has no tool. */
function toolName(body: RecordedRequest['body']): string {
  return (body as { tool?: { name: string } }).tool?.name ?? '';
}

export class VerifyStub {
  readonly requests: RecordedRequest[] = [];
  readonly rules = new Map<string, Answer | ((body: RecordedRequest['body']) => Answer)>();
  private server?: Server;
  url = '';

  async start(): Promise<this> {
    this.server = createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => (raw += chunk));
      req.on('end', () => {
        const body = JSON.parse(raw) as RecordedRequest['body'];
        this.requests.push({ path: req.url ?? '', headers: req.headers, body });
        const rule = this.rules.get(`${body.stage}:${toolName(body)}`);
        const answer = typeof rule === 'function' ? rule(body) : (rule ?? { decision: 'ALLOW' });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ stage: body.stage, failed: false, ...answer }));
      });
    });
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.server!.address() as AddressInfo).port}`;
    return this;
  }

  deny(stage: string, tool: string, rule = 'No sending outside the care team'): void {
    this.rules.set(`${stage}:${tool}`, {
      decision: 'DENY',
      matchedRules: [{ ruleId: 'r-1', ruleName: rule, action: 'DENY' }],
    });
  }

  /** Denied by a rule that asks for approval, and by an outright deny too when `alsoDenied`. */
  requireApproval(stage: string, tool: string, alsoDenied = false): void {
    const matchedRules: Record<string, unknown>[] = [
      { ruleId: 'r-3', ruleName: 'Refunds need approval', action: 'DENY', requiresApproval: true },
    ];
    if (alsoDenied) matchedRules.push({ ruleId: 'r-1', ruleName: 'No refunds', action: 'DENY' });
    this.rules.set(`${stage}:${tool}`, { decision: 'DENY', matchedRules });
  }

  /** Allowed because an approval let the call past a rule that asks for one. */
  approved(stage: string, tool: string): void {
    this.rules.set(`${stage}:${tool}`, {
      decision: 'ALLOW',
      matchedRules: [{ ruleId: 'r-4', ruleName: 'Maria approved', action: 'ALLOW' }],
      exceptedRules: [
        {
          ruleId: 'r-3',
          ruleName: 'Refunds need approval',
          exceptionRuleId: 'r-4',
          exceptionRuleName: 'Maria approved',
          expiresAt: '2026-12-06T18:00:00Z',
        },
      ],
    });
  }

  /**
   * A rule that masks {@link CARD}, as the guardrail manager answers it: with the masked
   * content for a caller that uses it, DENY for any other, and nothing without a card.
   */
  mask(stage: string, tool: string, rule = 'Mask card numbers'): void {
    this.rules.set(`${stage}:${tool}`, (body) => {
      const key = { TOOL_CALL: 'arguments', TOOL_RESULT: 'result' }[stage] ?? 'messages';
      const content: unknown =
        key === 'messages' ? body.messages : (body.tool as Record<string, unknown>)[key];
      const parts = JSON.stringify(content).split(CARD);
      if (parts.length === 1) return { decision: 'ALLOW' };
      const decision = body.acceptsMasked === true ? 'ALLOW' : 'DENY';
      const matchedRules = [{ ruleId: 'r-5', ruleName: rule, action: decision, masks: true }];
      if (decision === 'DENY') return { decision, matchedRules };
      const findings = { credit_card: parts.length - 1 };
      return {
        decision,
        matchedRules,
        masked: { [key]: JSON.parse(parts.join(MARKER)) as unknown, findings },
      };
    });
  }

  observe(stage: string, tool: string, rule: string): void {
    this.rules.set(`${stage}:${tool}`, {
      decision: 'ALLOW',
      observedRules: [{ ruleId: 'r-2', ruleName: rule, action: 'DENY' }],
    });
  }

  stages(): string[] {
    return this.requests.map((r) => `${r.body.stage}:${toolName(r.body)}`);
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => this.server?.close(() => resolve()));
  }
}
