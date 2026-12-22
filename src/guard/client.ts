/**
 * The guardrail manager's `/verify` over HTTP. One request per check and no
 * retries: a retry would double the latency of the call being guarded. Every
 * failure — timeout, network, non-2xx, unreadable body — comes back as a verdict
 * with no decision and an `error`; nothing is thrown into the tool.
 */

import type { GuardConfig } from './config.js';
import {
  Verdict,
  type ExceptedRule,
  type MaskedContent,
  type RuleMatch,
  type Stage,
} from './verdict.js';

interface VerifyResponse {
  decision?: string;
  matchedRules?: RuleMatch[] | null;
  observedRules?: RuleMatch[] | null;
  exceptedRules?: ExceptedRule[] | null;
  masked?: unknown;
  failed?: boolean;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The masked messages, when they are the ones that were sent: as many, each with a text. */
function maskedMessages(given: unknown, sent: unknown): MaskedContent['messages'] {
  if (!Array.isArray(given) || !Array.isArray(sent) || given.length !== sent.length) {
    return undefined;
  }
  const asked = sent as { role: string }[];
  const messages: { role: string; content: string }[] = [];
  for (const [i, message] of (given as unknown[]).entries()) {
    if (!isRecord(message) || typeof message.content !== 'string') return undefined;
    messages.push({ role: asked[i]!.role, content: message.content });
  }
  return messages;
}

/** The masked part of an answer, or `undefined` when it does not hold what the stage needs. */
function usableMasked(
  stage: Stage,
  masked: unknown,
  body: Record<string, unknown>
): MaskedContent | undefined {
  // A caller that did not say it uses masked content would go on with its own.
  if (body.acceptsMasked !== true || !isRecord(masked)) return undefined;
  const findings = Object.fromEntries(
    Object.entries(isRecord(masked.findings) ? masked.findings : {}).filter(
      (entry): entry is [string, number] => typeof entry[1] === 'number'
    )
  );
  switch (stage) {
    case 'TOOL_CALL':
      return isRecord(masked.arguments) ? { arguments: masked.arguments, findings } : undefined;
    case 'TOOL_RESULT':
      return masked.result === undefined ? undefined : { result: masked.result, findings };
    default: {
      const messages = maskedMessages(masked.messages, body.messages);
      return messages && { messages, findings };
    }
  }
}

export async function verify(
  config: GuardConfig,
  tenantId: string,
  body: Record<string, unknown>,
  timeoutMs: number
): Promise<Verdict> {
  const tool = (body.tool as { name?: string } | undefined)?.name ?? '';
  const stage = body.stage as Stage;
  const headers: Record<string, string> = { 'Content-Type': 'application/json', ...config.headers };
  if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;
  const started = performance.now();
  const latency = () => performance.now() - started;
  let response: Response;
  try {
    response = await fetch(`${config.url}/api/t/${encodeURIComponent(tenantId)}/verify`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const name = err instanceof Error ? err.name : 'Error';
    const error = name === 'TimeoutError' ? `timeout after ${timeoutMs}ms` : name;
    return new Verdict(tool, stage, undefined, [], [], false, error, latency());
  }
  if (!response.ok) {
    return new Verdict(tool, stage, undefined, [], [], false, `HTTP ${response.status}`, latency());
  }
  let data: VerifyResponse;
  try {
    data = (await response.json()) as VerifyResponse;
  } catch {
    return new Verdict(tool, stage, undefined, [], [], false, 'unreadable response', latency());
  }
  const matchedRules = data.matchedRules ?? [];
  // Allowed, but not as it was sent: without the masked content there is nothing to go on with.
  const masks =
    data.decision === 'ALLOW' &&
    (isRecord(data.masked) || matchedRules.some((r) => r.masks === true && r.action === 'ALLOW'));
  const masked = masks ? usableMasked(stage, data.masked, body) : undefined;
  const maskMissing = masks && masked === undefined;
  return new Verdict(
    tool,
    stage,
    data.decision,
    matchedRules,
    data.observedRules ?? [],
    data.failed ?? false,
    maskMissing ? 'masked content missing or unusable' : undefined,
    latency(),
    undefined,
    undefined,
    undefined,
    data.exceptedRules ?? [],
    masked,
    Object.keys(masked?.findings ?? {}).sort((a, b) => a.localeCompare(b)),
    maskMissing
  );
}
