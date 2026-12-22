/** What one `/verify` check decided, and the error a blocked call raises. */

/** Where Darkhunt checks: the request, a tool call, its result, or the answer. */
export type Stage = 'INPUT' | 'TOOL_CALL' | 'TOOL_RESULT' | 'OUTPUT';

export interface RuleMatch {
  ruleId: string;
  ruleName: string;
  action: string;
  /** The rule denied, and an approval would let the call past it. */
  requiresApproval?: boolean;
  /** The rule masks: `action` is then `ALLOW`, or `DENY` for a caller that cannot use it. */
  masks?: boolean;
}

/** The content to go on with, where a rule masked part of it. */
export interface MaskedContent {
  /** `INPUT` / `OUTPUT`: every message of the check, in the same order. */
  messages?: { role: string; content: string }[];
  /** `TOOL_CALL`: the arguments to run the tool with. */
  arguments?: Record<string, unknown>;
  /** `TOOL_RESULT`: what to use as the tool's result. */
  result?: unknown;
  /** How many of what was masked, by name (`credit_card`). Never a value. */
  findings: Record<string, number>;
}

/** A rule left out of the decision because an approval matched the call. */
export interface ExceptedRule {
  ruleId: string;
  ruleName: string;
  /** The approval (a rule with the "Approved" action) that let the call past. */
  exceptionRuleId: string;
  exceptionRuleName: string;
  /** When that approval ends (ISO 8601), if it has an end. */
  expiresAt?: string;
}

export class Verdict {
  constructor(
    readonly tool: string,
    readonly stage: Stage,
    /** `ALLOW` / `DENY`, or `undefined` when Darkhunt did not answer. */
    readonly decision: string | undefined,
    readonly matchedRules: RuleMatch[] = [],
    readonly observedRules: RuleMatch[] = [],
    /** The classifier gave no verdict for a rule that needed one. */
    readonly failed = false,
    readonly error?: string,
    readonly latencyMs = 0,
    readonly sessionId?: string,
    readonly mode = 'shadow',
    /** This check stopped the call (enforce mode, and a DENY or a fail-closed outage). */
    readonly blocked = false,
    /** Rules an approval let the call past. */
    readonly exceptedRules: ExceptedRule[] = [],
    /**
     * A rule masked part of the content: use this in place of your own. Set only in
     * enforce mode, and only for a caller that said it uses it (`acceptsMasked`; `guard()`
     * uses it by itself). In shadow, {@link maskedFindings} says what would be masked.
     */
    readonly masked?: MaskedContent,
    /** What was masked, or would be in shadow, by name and sorted. Never a value. */
    readonly maskedFindings: string[] = [],
    /**
     * A rule masked, and the masked content did not come or cannot be used. Going on
     * with the original would undo the rule, so enforce mode blocks, whatever its fail
     * mode is.
     */
    readonly maskMissing = false
  ) {}

  with(
    changes: Partial<
      Pick<Verdict, 'sessionId' | 'mode' | 'blocked' | 'masked' | 'maskMissing' | 'error'>
    >
  ): Verdict {
    return new Verdict(
      this.tool,
      this.stage,
      this.decision,
      this.matchedRules,
      this.observedRules,
      this.failed,
      changes.error ?? this.error,
      this.latencyMs,
      changes.sessionId ?? this.sessionId,
      changes.mode ?? this.mode,
      changes.blocked ?? this.blocked,
      this.exceptedRules,
      'masked' in changes ? changes.masked : this.masked,
      this.maskedFindings,
      changes.maskMissing ?? this.maskMissing
    );
  }

  /** A rule denied the call (whether or not it was enforced). */
  get denied(): boolean {
    return this.decision === 'DENY';
  }

  /** The matched rules that deny until somebody approves. */
  get approvalRules(): RuleMatch[] {
    return this.matchedRules.filter((r) => r.requiresApproval === true);
  }

  /**
   * The call was denied, and an approval would let it through: every rule that denied
   * it is one that asks for approval. False when any rule denies outright, since no
   * approval gets past that one.
   */
  get requiresApproval(): boolean {
    if (!this.denied) return false;
    const denying = this.matchedRules.filter((r) => r.action === 'DENY');
    return denying.length > 0 && denying.every((r) => r.requiresApproval === true);
  }

  /** The matched rules that mask. */
  get maskRules(): RuleMatch[] {
    return this.matchedRules.filter((r) => r.masks === true);
  }

  /**
   * The masked text of a check of one text or message ({@link masked} holds it too).
   * `undefined` when nothing was masked: the text you checked is the one to use.
   */
  get maskedText(): string | undefined {
    const messages = this.masked?.messages;
    return messages?.length === 1 ? messages[0]?.content : undefined;
  }

  /**
   * Darkhunt gave no answer that can be followed: none at all (timeout, network, HTTP
   * error, no tenant), or one that masks without the masked content.
   */
  get unanswered(): boolean {
    return this.decision === undefined || this.maskMissing;
  }

  /**
   * The matched rule the decision comes from: one that denied, when the call is denied,
   * even where a rule that masks matched it too and stands first.
   */
  get decidingRule(): RuleMatch | undefined {
    const decided = this.denied
      ? this.matchedRules.find((r) => r.action === 'DENY')
      : this.maskRules[0];
    return decided ?? this.matchedRules[0];
  }

  /** A short human-readable reason: the deciding rule, or why there was no answer. */
  get reason(): string {
    const rule = this.decidingRule;
    if (rule) return rule.ruleName;
    if (this.unanswered) return `Darkhunt unavailable (${this.error ?? 'no answer'})`;
    if (this.denied) return 'denied by policy';
    if (this.masked) return 'masked by policy';
    return 'allowed';
  }
}

/** What to show in place of whatever `verdict` blocked. */
export function refusal(verdict: Verdict): string {
  const text = blockedText(verdict);
  return verdict.requiresApproval ? `${text} It needs approval.` : text;
}

function blockedText(verdict: Verdict): string {
  switch (verdict.stage) {
    case 'INPUT':
      return `Blocked by Darkhunt: ${verdict.reason}. The request was not processed.`;
    case 'OUTPUT':
      return `Withheld by Darkhunt: ${verdict.reason}. The answer was not shown.`;
    case 'TOOL_CALL':
      return `Blocked by Darkhunt: ${verdict.reason}. The ${verdict.tool} tool was not run.`;
    default:
      return `Withheld by Darkhunt: ${verdict.reason}. The ${verdict.tool} tool ran, but its output was withheld.`;
  }
}

/** Thrown by a guarded tool with `onDeny: 'throw'` when Darkhunt blocks it. */
export class DarkhuntBlockedError extends Error {
  constructor(readonly verdict: Verdict) {
    super(refusal(verdict));
    this.name = 'DarkhuntBlockedError';
  }
}
