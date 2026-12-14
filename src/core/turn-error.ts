import { codexProxyResetAt, type CodexProxy } from "../model/codex-proxy.ts";
import type { TurnResult } from "../types.ts";
import { headSlice } from "../util/text.ts";

export class NonRetryableTurnError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "NonRetryableTurnError";
  }
}

class ProviderLimitError extends NonRetryableTurnError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ProviderLimitError";
  }
}

export class TitleRejected extends Error {
  readonly rule: string;
  constructor(rule: string, sample: string) {
    super(`${rule}: ${JSON.stringify(headSlice(sample, 80))}`);
    this.name = "TitleRejected";
    this.rule = rule;
  }
}

export type TurnFailurePayload = { kind: "turn_failure"; message: string; runId?: string };
export type ModelAccountFallbackPayload = { kind: "model_account_fallback"; message: string };

const GENERIC_TURN_FAILURE = "That turn failed and couldn't be completed. The details are in the operator error log.";

export interface ProviderLimit {
  kind: "usage" | "rate";
  provider?: string;
  model?: string;
  viaCodexProxy: boolean;
  subscription?: string;
  resetAt?: number;
  resetText?: string;
}

const USAGE_LIMIT_CODE = /model_cooldown|usage_limit_reached/;
const RATE_LIMIT_CODE = /rate_limit_error|API error \(429\)/;
const BILLING_CODE = /insufficient_quota|billing_hard_limit/;
const SUBSCRIPTION_LIMIT = /usage limit|hit your (?:\w+ )?limit/i;
const CODEX_USAGE_MESSAGE = /\bCodex(?: (?:error|response failed))?:.*usage limit|\bChatGPT usage limit/i;
const TRANSIENT_RESET_MS = 60_000;
const MAX_DATE_MS = 8.64e15;

function resetAtFrom(text: string, now: number): number | undefined {
  const at = /(?:resets_at\W{0,3}|limit reached\|)(\d{9,})/.exec(text)?.[1];
  const inSeconds = /(?:resets_in_seconds|reset_seconds)\W{0,3}(\d+)/.exec(text)?.[1];
  const inMinutes = /\btry again in ~?(\d+) min(?:utes?)?\b/i.exec(text)?.[1];
  const delayMs = inSeconds ? Number(inSeconds) * 1000 : Number(inMinutes) * 60_000;
  const reset = at ? Number(at) * 1000 : now + delayMs;
  return Number.isFinite(reset) && reset <= MAX_DATE_MS ? reset : undefined;
}

function providerFrom(text: string): string | undefined {
  if (/anthropic|claude|rate_limit_error/i.test(text)) return "Anthropic";
  if (/openai|codex|chatgpt|\bgpt-/i.test(text)) return "OpenAI";
  return undefined;
}

export function providerLimit(err: unknown, fallbackModel?: string, now = Date.now()): ProviderLimit | null {
  const text = err instanceof Error ? err.message : String(err);
  const usage =
    USAGE_LIMIT_CODE.test(text) ||
    CODEX_USAGE_MESSAGE.test(text) ||
    (fallbackModel?.startsWith("codex/") === true && SUBSCRIPTION_LIMIT.test(text));
  if (!usage && (!RATE_LIMIT_CODE.test(text) || BILLING_CODE.test(text))) return null;
  const model = /for model ([\w:/-]+(?:\.[\w:/-]+)*)/.exec(text)?.[1] ?? fallbackModel;
  const viaCodexProxy = /model_cooldown|via provider codex/.test(text);
  const provider = providerFrom(`${text} ${model ?? ""}`);
  const resetAt = resetAtFrom(text, now);
  const resetText = resetAt ? undefined : /\bresets (?:at )?([^·∙|\n.]{1,40})/i.exec(text)?.[1]?.trim();
  return {
    kind: usage || SUBSCRIPTION_LIMIT.test(text) ? "usage" : "rate",
    viaCodexProxy,
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(provider === "OpenAI" && (viaCodexProxy || /plan_type/.test(text) || CODEX_USAGE_MESSAGE.test(text))
      ? { subscription: "the connected ChatGPT subscription" }
      : {}),
    ...(resetAt ? { resetAt } : {}),
    ...(resetText ? { resetText } : {}),
  };
}

function resetsIn(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) return `in ${minutes} minute${minutes === 1 ? "" : "s"}`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `in about ${hours} hour${hours === 1 ? "" : "s"}`;
  return `in about ${Math.round(hours / 24)} days`;
}

function utcLabel(epochMs: number): string {
  const [weekday = "", day = "", month = "", , time = ""] = new Date(epochMs).toUTCString().split(" ");
  return `${weekday.slice(0, 3)} ${Number(day)} ${month}, ${time.slice(0, 5)} UTC`;
}

export function providerLimitMessage(limit: ProviderLimit, now = Date.now()): string {
  const owner = limit.provider ? `the ${limit.provider}` : "the model provider's";
  const head =
    `You've reached ${owner} ${limit.kind} limit` +
    (limit.model ? ` for ${limit.model}` : "") +
    (limit.subscription ? ` on ${limit.subscription}` : "") +
    ".";
  if (limit.resetAt && limit.resetAt > now)
    return `${head} It resets ${resetsIn(limit.resetAt - now)} (${utcLabel(limit.resetAt)}). Pick another model to keep working now.`;
  if (limit.resetText) return `${head} It resets ${limit.resetText}. Pick another model to keep working now.`;
  return `${head} Try again later or pick another model.`;
}

export function personalUsageLimitMessage(
  limit: ProviderLimit,
  authentication: "codex" | "claude" | "api",
  now = Date.now(),
): string {
  const account = {
    codex: "your personal ChatGPT / Codex account",
    claude: "your personal Claude account",
    api: `your personal ${limit.provider ? `${limit.provider} ` : ""}API key`,
  }[authentication];
  const model = limit.model?.replace(/^codex\//, "");
  const head = `You've reached the usage limit on ${account}${model ? ` for ${model}` : ""}.`;
  if (limit.resetAt && limit.resetAt > now)
    return `${head} Access is expected to reset ${resetsIn(limit.resetAt - now)} (${utcLabel(limit.resetAt)}).`;
  if (limit.resetText) return `${head} Access resets ${limit.resetText}.`;
  return `${head} QM couldn't determine the reset time. Check your account's usage page for the latest limit.`;
}

export function personalUsageLimitError(message: string, cause: unknown): NonRetryableTurnError {
  return new ProviderLimitError(message, { cause });
}

export async function settleProviderLimit(
  err: unknown,
  opts: { model?: string; codexProxy?: CodexProxy },
): Promise<unknown> {
  if (err instanceof ProviderLimitError) return err;
  const limit = providerLimit(err, opts.model);
  if (!limit) return err;
  const resetAt =
    limit.resetAt ?? (limit.viaCodexProxy && opts.codexProxy ? await codexProxyResetAt(opts.codexProxy) : undefined);
  const settled = resetAt ? { ...limit, resetAt } : limit;
  const now = Date.now();
  const transient = settled.resetAt ? settled.resetAt - now <= TRANSIENT_RESET_MS : settled.kind === "rate";
  if (transient) return err;
  return new ProviderLimitError(providerLimitMessage(settled, now), { cause: err });
}

const CREDENTIAL_STATUSES = new Set([401, 403, 429]);
const CREDENTIAL_REJECTION =
  /authentication_error|permission_error|invalid[_ -]?(?:x-)?api[_ -]?key|incorrect api key|authentication (?:error|failed)|failed to authenticate|(?:oauth|authentication|access) token (?:has )?(?:expired|been revoked)|token_expired|missing bearer|missing (?:api key|credentials)|not logged in|codex login|insufficient[_ -]?quota|exceeded your current quota|credit(?: balance| limit)|out of credits|credits_depleted|api error\W{0,3}(?:401|403)\b|status(?: code)?\W{0,3}(?:401|403)\b|\b(?:401|403) (?:unauthorized|forbidden)\b/i;

export function providerStatusError(status: number, message: string, options?: ErrorOptions): Error {
  const error = status === 429 ? new Error(message, options) : new NonRetryableTurnError(message, options);
  return Object.assign(error, { providerStatus: status });
}

export function subscriptionLimitMessage(message: string): boolean {
  return SUBSCRIPTION_LIMIT.test(message);
}

export function credentialRejected(err: unknown): boolean {
  const status = (err as { providerStatus?: unknown } | null)?.providerStatus;
  if (typeof status === "number") return CREDENTIAL_STATUSES.has(status);
  if (providerLimit(err)) return true;
  const text = err instanceof Error ? err.message : String(err);
  return (
    CREDENTIAL_REJECTION.test(text) ||
    BILLING_CODE.test(text) ||
    /usage limit|last status: 429|429 too many requests/i.test(text)
  );
}

export function turnFailureMessage(err: unknown): string {
  if (err instanceof ProviderLimitError) return err.message;
  const limit = providerLimit(err);
  if (limit) return providerLimitMessage(limit);
  return err instanceof NonRetryableTurnError && err.message.trim() ? err.message : GENERIC_TURN_FAILURE;
}

export function turnFailureKind(err: unknown): TurnResult["refusalKind"] {
  return err instanceof ProviderLimitError || providerLimit(err) ? "provider_limit" : undefined;
}
