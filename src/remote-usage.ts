import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** Account-wide tokens per bare remote model id for the current period. */
export type RemoteByModel = Record<
  string,
  {
    prompt: number;
    completion: number;
    /** Cached input tokens, part of `prompt`, when the provider reports them. */
    cached?: number;
    /** Credits the provider billed for this model, when reported. */
    credits?: number;
  }
>;

const TIMEOUT_MS = 10_000;

/** `YYYY-MM-DD` of an instant in UTC, the day unit the usage API counts in. */
export function utcDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function usageUrl(base: string, periodStart: number, now: number): string {
  const url = new URL(base);
  url.searchParams.set("start_date", utcDate(periodStart));
  url.searchParams.set("end_date", utcDate(now));
  return url.toString();
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** The provider's own credit balance for the current billing period. */
export interface ExactCredits {
  periodStart: number;
  periodEnd: number;
  allowance: number;
  remaining: number;
  packCredits: number;
  frozen: boolean;
}

export interface RemoteUsage {
  byModel: RemoteByModel;
  /** Absent when the account is not billed in credits or the object is malformed. */
  credits?: ExactCredits;
}

/** Parse the optional `credits` object; anything malformed reads as absent, never as an error. */
function parseCredits(raw: unknown): ExactCredits | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  const periodStart = typeof value.period_start === "string" ? Date.parse(value.period_start) : NaN;
  const periodEnd = typeof value.period_end === "string" ? Date.parse(value.period_end) : NaN;
  const allowance = count(value.allowance);
  const remaining = count(value.remaining);
  if (!Number.isFinite(periodStart) || !(periodEnd > periodStart) || allowance === undefined || remaining === undefined) {
    return undefined;
  }
  return {
    periodStart,
    periodEnd,
    allowance,
    remaining,
    packCredits: count(value.pack_credits) ?? 0,
    frozen: value.frozen === true,
  };
}

/**
 * Read `totals.by_model[]` and the optional `credits` balance from the usage endpoint. Throws on
 * any non-200 or a missing `totals.by_model`; error messages never include the key.
 */
export async function fetchUsage(url: string, apiKey: string, fetchFn: typeof fetch): Promise<RemoteUsage> {
  const response = await fetchFn(url, {
    method: "GET",
    redirect: "error",
    signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
  });
  if (response.status !== 200) throw new Error(`usage request failed with HTTP ${response.status}`);

  const payload = (await response.json()) as { totals?: { by_model?: unknown }; credits?: unknown } | null;
  const rows = payload?.totals?.by_model;
  if (!Array.isArray(rows)) throw new Error("usage response has no totals.by_model");

  const byModel: RemoteByModel = {};
  for (const row of rows as Array<Record<string, unknown>>) {
    const prompt = count(row?.prompt_tokens);
    const completion = count(row?.completion_tokens);
    if (typeof row?.model !== "string" || prompt === undefined || completion === undefined) {
      throw new Error("usage response has a malformed by_model row");
    }
    const entry: RemoteByModel[string] = { prompt, completion };
    const cached = count(row.cached_tokens);
    if (cached !== undefined && cached <= prompt) entry.cached = cached;
    const credits = count(row.credits);
    if (credits !== undefined) entry.credits = credits;
    byModel[row.model] = entry;
  }
  const usage: RemoteUsage = { byModel };
  const credits = parseCredits(payload?.credits);
  if (credits !== undefined) usage.credits = credits;
  return usage;
}

/** Read a JSON state file; missing or corrupt files read as `undefined`. */
export function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return undefined;
  }
}

/** Atomically replace a JSON state file; failures are swallowed so the agent keeps working. */
export function writeJsonAtomic(file: string, value: unknown): void {
  try {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    renameSync(tmp, file);
  } catch {
    // Best-effort, like the cooldown state.
  }
}
