import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** Account-wide tokens per bare remote model id for the current period. */
export type RemoteByModel = Record<string, { prompt: number; completion: number }>;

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

/**
 * Read `totals.by_model[]` from the usage endpoint. Throws on any non-200 or unexpected payload;
 * error messages never include the key.
 */
export async function fetchUsageByModel(
  url: string,
  apiKey: string,
  fetchFn: typeof fetch,
): Promise<RemoteByModel> {
  const response = await fetchFn(url, {
    method: "GET",
    redirect: "error",
    signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
  });
  if (response.status !== 200) throw new Error(`usage request failed with HTTP ${response.status}`);

  const payload = (await response.json()) as { totals?: { by_model?: unknown } } | null;
  const rows = payload?.totals?.by_model;
  if (!Array.isArray(rows)) throw new Error("usage response has no totals.by_model");

  const byModel: RemoteByModel = {};
  for (const row of rows as Array<Record<string, unknown>>) {
    const prompt = count(row?.prompt_tokens);
    const completion = count(row?.completion_tokens);
    if (typeof row?.model !== "string" || prompt === undefined || completion === undefined) {
      throw new Error("usage response has a malformed by_model row");
    }
    byModel[row.model] = { prompt, completion };
  }
  return byModel;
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
