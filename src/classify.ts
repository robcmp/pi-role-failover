export type FailureKind = "transient" | "hard-quota" | "none";

/** A request that overflowed the model context window is not a failover signal. */
const CONTEXT_OVERFLOW_PATTERNS: RegExp[] = [
  /context length/i,
  /context_length_exceeded/i,
  /maximum context/i,
  /too many tokens/i,
  /prompt is too long/i,
];

/** User cancellations are terminal, not failures worth retrying elsewhere. */
const USER_ABORT_PATTERNS: RegExp[] = [
  /user abort/i,
  /\baborted by (the )?user\b/i,
  /\brequest (was )?aborted\b/i,
  /AbortError/,
];

/** Account, budget, or subscription limits: retrying will not help. */
const HARD_QUOTA_PATTERNS: RegExp[] = [
  /insufficient_quota/i,
  /quota exceeded/i,
  /exceeded your current quota/i,
  /out of budget/i,
  // Claude Code's subscription "extra usage" pool is drained; only a reset helps.
  /out of extra usage/i,
  /billing/i,
  /available balance/i,
  /monthly usage limit/i,
  /usage limit reached/i,
  /usage_limit_reached/i,
  /usage_not_included/i,
  /subscription_sharing_usage_limit_exceeded/i,
  /credit balance/i,
  /payment required/i,
  /GoUsageLimitError/i,
  /FreeUsageLimitError/i,
  /hit your limit/i,
  /you've reached your/i,
  // The model is unavailable to this account; waiting will not fix it either.
  /model[^.]{0,80}\bnot supported\b/i,
  /model_not_found/i,
  /\bmodel\b[^.]{0,60}\b(does not exist|not found)\b/i,
  /do(es)? not have access to (the )?model/i,
];

/**
 * `limit reached` alone is generic. When the same message also reads like a
 * rate-limit throttle, the specific transient classification wins.
 */
const GENERIC_LIMIT_REACHED = /\blimit reached\b/i;
const RATE_LIMIT_HINT = /rate.?limit|too many requests/i;

/**
 * A bare number such as "500 tokens" is not an HTTP status. A code counts only
 * at the start of the message or right after status/HTTP/code/error wording.
 */
function hasStatus(message: string, codes: readonly number[]): boolean {
  const alternatives = codes.join("|");
  const pattern = new RegExp(
    `^\\W{0,3}(?:${alternatives})\\b|\\b(?:status|http|code|error)\\b\\W{0,12}(?:\\w+\\W{1,3})?(?:${alternatives})\\b`,
    "i",
  );
  return pattern.test(message);
}

const HARD_QUOTA_STATUSES = [402] as const;
const TRANSIENT_STATUSES = [401, 403, 429, 500, 502, 503, 504, 520, 524, 529] as const;

/** Throttles, upstream outages, and transport/auth failures worth another model. */
const TRANSIENT_PATTERNS: RegExp[] = [
  /rate.?limit/i,
  /too many requests/i,
  /overloaded/i,
  /server_busy/i,
  /at capacity/i,
  /high demand/i,
  /service.?unavailable/i,
  /internal.?error/i,
  /ResourceExhausted/i,
  /resource_exhausted/i,
  /timeout/i,
  /timed out/i,
  /fetch failed/i,
  /ECONNRESET/,
  /ECONNREFUSED/,
  /ENOTFOUND/,
  /EAI_AGAIN/,
  /socket hang up/i,
  /network.?error/i,
  /connection.?error/i,
  /terminated/i,
  /connection.?refused/i,
  /upstream.?connect/i,
  /reset before headers/i,
  /server.?error/i,
  /stream ended/i,
  /ended without/i,
  /websocket.?(closed|error)/i,
  /other side closed/i,
  /unauthorized/i,
  /authentication/i,
  /invalid api key/i,
  /not logged in/i,
];

function matchesAny(patterns: RegExp[], message: string): boolean {
  return patterns.some((pattern) => pattern.test(message));
}

function isHardQuota(message: string): boolean {
  if (matchesAny(HARD_QUOTA_PATTERNS, message)) return true;
  if (hasStatus(message, HARD_QUOTA_STATUSES)) return true;
  return (
    GENERIC_LIMIT_REACHED.test(message) &&
    !RATE_LIMIT_HINT.test(message) &&
    !hasStatus(message, [429])
  );
}

/**
 * Classify a failed assistant message.
 *
 * Returns `"none"` unless `stopReason` is `"error"` with a non-empty message,
 * `"hard-quota"` for account/budget exhaustion, and `"transient"` for throttles,
 * outages, transport, and auth failures. Hard quota wins when both match.
 */
export function classifyFailure(
  errorMessage: string | undefined,
  stopReason?: string,
): FailureKind {
  if (stopReason !== "error") return "none";
  if (errorMessage === undefined) return "none";

  const message = errorMessage.trim();
  if (message.length === 0) return "none";

  if (matchesAny(CONTEXT_OVERFLOW_PATTERNS, message)) return "none";
  if (matchesAny(USER_ABORT_PATTERNS, message)) return "none";
  if (isHardQuota(message)) return "hard-quota";
  if (matchesAny(TRANSIENT_PATTERNS, message)) return "transient";
  if (hasStatus(message, TRANSIENT_STATUSES)) return "transient";
  return "none";
}
