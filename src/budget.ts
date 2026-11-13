import { appendFileSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import type { BudgetConfig, ModelPrice } from "./config.ts";
import { defaultStateDir, type CooldownStore } from "./cooldown.ts";
import {
  fetchUsage,
  readJson,
  usageUrl,
  writeJsonAtomic,
  type ExactCredits,
  type RemoteByModel,
} from "./remote-usage.ts";

export type { BudgetConfig, ModelPrice } from "./config.ts";

/** Why a priced target is paused: premium past the soft limit, or every priced target past the allowance. */
export type BudgetPause = "premium" | "exhausted";

/** Token counts as reported on an assistant message; missing fields count as zero. */
export interface TokenUsage {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

export interface BudgetPeriod {
  /** Local midnight of the latest renew day. */
  start: number;
  /** Local midnight of the next renew day. */
  end: number;
  /** Whole local days since `start` (0 on the renew day). */
  day: number;
}

export interface BudgetStatus extends BudgetPeriod {
  spent: number;
  allowance: number;
  credits: number;
  paceDays: number;
  state: "on pace" | "premium paused" | "paid models paused";
  /**
   * `exact` when the provider reported the credit balance, `estimated` when only account-wide
   * usage backs `spent`, else `local only` (this machine's ledger).
   */
  source: "exact" | "estimated" | "local only";
  /** Purchased pack credits left, reported with an exact balance. */
  packCredits?: number;
  /** The provider froze credit billing (for example, a failed payment). */
  frozen?: boolean;
  /** The last refresh failed or the snapshot is older than twice the refresh interval. */
  stale: boolean;
  /** The guard's clock when this status was computed. */
  checkedAt: number;
  fetchedAt?: number;
  syncedAt?: number;
}

export interface BudgetGuard {
  /** Add the credits of one assistant message; unpriced models cost nothing. */
  record(key: string, usage: TokenUsage): void;
  pause(key: string): BudgetPause | undefined;
  /** When the current pause of `key` can lift, or `undefined` when it is not paused. */
  pausedUntil(key: string): number | undefined;
  status(): BudgetStatus;
  /**
   * Refresh the account-wide usage snapshot when `budget.remote` is set and the cached one is
   * older than `refreshMinutes`. Never throws; one request at a time per process.
   */
  refresh(getApiKey: () => Promise<string | undefined>, options?: { force?: boolean }): Promise<void>;
  /** Anchor spend to the real remaining credits read from the provider dashboard. */
  sync(remaining: number): void;
}

export interface BudgetGuardOptions {
  budget: BudgetConfig;
  /** Directory holding the per-period ledgers; defaults like the cooldown state. */
  dir?: string;
  now?: () => number;
  /** Injectable for tests; defaults to the global `fetch`. */
  fetchFn?: typeof fetch;
}

interface LedgerView {
  total: number;
  entries: Array<{ t: number; credits: number }>;
  /** Per key: prompt tokens (fresh + cached + cache write) and cached tokens seen locally. */
  tokens: Record<string, { prompt: number; cached: number }>;
}

interface RemoteSnapshot {
  periodStart: number;
  fetchedAt: number;
  byModel: RemoteByModel;
  credits?: ExactCredits;
}

interface SyncState {
  periodStart: number;
  at: number;
  remaining: number;
  estimateAtSync: number;
  source: BudgetStatus["source"];
}

const DAY_MS = 86_400_000;

function localMidnight(ms: number): number {
  const date = new Date(ms);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

function nextLocalMidnight(ms: number): number {
  const date = new Date(ms);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1).getTime();
}

function localDate(ms: number): string {
  const date = new Date(ms);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function localDateTime(ms: number): string {
  const date = new Date(ms);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${localDate(ms)} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** The credit period containing `now`, in local time. */
export function budgetPeriod(now: number, renewDay: number): BudgetPeriod {
  const date = new Date(now);
  const year = date.getFullYear();
  const month = date.getDate() >= renewDay ? date.getMonth() : date.getMonth() - 1;
  const start = new Date(year, month, renewDay).getTime();
  const end = new Date(year, month + 1, renewDay).getTime();
  // Rounding absorbs the hour a DST change adds or removes.
  const day = Math.round((localMidnight(now) - start) / DAY_MS);
  return { start, end, day };
}

/** Credits that may be spent by the end of `day`; unused credits carry over. */
export function allowanceFor(budget: BudgetConfig, day: number): number {
  return budget.credits * Math.min(1, (day + 1) / budget.paceDays);
}

export function messageCredits(price: ModelPrice, usage: TokenUsage): number {
  const tokens =
    (usage.input ?? 0) * price.input +
    (usage.cacheRead ?? 0) * price.cached +
    (usage.cacheWrite ?? 0) * (price.cacheWrite ?? price.input) +
    (usage.output ?? 0) * price.output;
  return tokens / 1_000_000;
}

function resolveDir(dir: string | undefined): string {
  if (dir !== undefined && dir.length > 0) return dir;
  const envDir = process.env.PI_ROLE_FAILOVER_STATE_DIR;
  if (envDir !== undefined && envDir.length > 0) return envDir;
  return defaultStateDir();
}

/**
 * Pace spend on priced models across sibling processes.
 *
 * Each period has its own append-only ledger (`budget-<start date>.jsonl`, one line per priced
 * message), so concurrent subagents add spend without overwriting each other and a new period
 * starts from zero. Ledger failures never break the agent: an unreadable ledger counts as no spend.
 */
export function createBudgetGuard(options: BudgetGuardOptions): BudgetGuard {
  const { budget } = options;
  const dir = resolveDir(options.dir);
  const now = options.now ?? Date.now;
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const remote = budget.remote;
  const remoteFile = join(dir, "budget-remote.json");
  const syncFile = join(dir, "budget-sync.json");
  let cache: { file: string; size: number; view: LedgerView } | undefined;
  let inFlight: Promise<void> | undefined;
  let lastRefreshFailed = false;

  const ledgerFile = (period: BudgetPeriod): string =>
    join(dir, `budget-${localDate(period.start)}.jsonl`);

  const emptyView = (): LedgerView => ({ total: 0, entries: [], tokens: {} });

  const readLedger = (file: string): LedgerView => {
    let size: number;
    try {
      size = statSync(file).size;
    } catch {
      return emptyView();
    }
    if (cache !== undefined && cache.file === file && cache.size === size) return cache.view;
    const view = emptyView();
    const num = (value: unknown): number =>
      typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
    try {
      for (const line of readFileSync(file, "utf8").split("\n")) {
        if (line.trim().length === 0) continue;
        try {
          const entry = JSON.parse(line) as Record<string, unknown>;
          const credits = num(entry.credits);
          if (credits > 0) {
            view.total += credits;
            view.entries.push({ t: num(entry.t), credits });
          }
          // Lines written before token fields existed still count for credits, not for ratios.
          if (typeof entry.key === "string" && "cacheRead" in entry) {
            const sums = (view.tokens[entry.key] ??= { prompt: 0, cached: 0 });
            sums.prompt += num(entry.input) + num(entry.cacheRead) + num(entry.cacheWrite);
            sums.cached += num(entry.cacheRead);
          }
        } catch {
          // A torn or corrupt line is skipped; the rest of the ledger still counts.
        }
      }
    } catch {
      return emptyView();
    }
    cache = { file, size, view };
    return view;
  };

  /** Cached share of prompt tokens for `key`: its own local history, then all models, then config. */
  const cachedRatio = (view: LedgerView, key: string): number => {
    const own = view.tokens[key];
    if (own !== undefined && own.prompt > 0) return own.cached / own.prompt;
    let prompt = 0;
    let cached = 0;
    for (const sums of Object.values(view.tokens)) {
      prompt += sums.prompt;
      cached += sums.cached;
    }
    if (prompt > 0) return cached / prompt;
    return remote?.cachedRatio ?? 0;
  };

  const remoteEstimate = (snapshot: RemoteSnapshot, view: LedgerView): number => {
    let credits = 0;
    const rows = Object.values(snapshot.byModel);
    // Credits the provider billed per model beat any estimate from prices.
    if (rows.length > 0 && rows.every((row) => typeof row.credits === "number")) {
      return rows.reduce((sum, row) => sum + row.credits!, 0);
    }
    for (const [model, usage] of Object.entries(snapshot.byModel)) {
      const key = `${remote!.provider}/${model}`;
      const price = budget.prices[key];
      if (price === undefined) continue;
      const ratio =
        usage.cached !== undefined && usage.prompt > 0 ? usage.cached / usage.prompt : cachedRatio(view, key);
      credits +=
        (usage.prompt * (ratio * price.cached + (1 - ratio) * price.input) +
          usage.completion * price.output) /
        1_000_000;
    }
    return credits;
  };

  /**
   * The cached snapshot when it still describes the current period: an exact balance whose
   * provider period contains now, or an estimate taken for the configured period.
   */
  const currentSnapshot = (period: BudgetPeriod): RemoteSnapshot | undefined => {
    if (remote === undefined) return undefined;
    const snapshot = readJson<RemoteSnapshot>(remoteFile);
    if (
      snapshot === undefined ||
      typeof snapshot.fetchedAt !== "number" ||
      snapshot.byModel === null ||
      typeof snapshot.byModel !== "object"
    ) {
      return undefined;
    }
    const exact = snapshot.credits;
    if (exact !== undefined) {
      const time = now();
      return time >= exact.periodStart && time < exact.periodEnd ? snapshot : undefined;
    }
    return snapshot.periodStart === period.start ? snapshot : undefined;
  };

  /**
   * Spend before any sync: the provider's balance or account-wide estimate plus local spend
   * recorded after it was read, else this machine's ledger. The ledger stays keyed by the
   * configured period, since local spend is only added for the time after each read.
   */
  const measure = (period: BudgetPeriod) => {
    const view = readLedger(ledgerFile(period));
    const snapshot = currentSnapshot(period);
    if (snapshot === undefined) {
      return { estimate: view.total, source: "local only" as const, snapshot };
    }
    let after = 0;
    for (const entry of view.entries) if (entry.t > snapshot.fetchedAt) after += entry.credits;
    if (snapshot.credits !== undefined) {
      const exact = snapshot.credits;
      return { estimate: exact.allowance - exact.remaining + after, source: "exact" as const, snapshot };
    }
    return { estimate: remoteEstimate(snapshot, view) + after, source: "estimated" as const, snapshot };
  };

  const status = (): BudgetStatus => {
    const time = now();
    const configured = budgetPeriod(time, budget.renewDay);
    const measured = measure(configured);
    const exact = measured.snapshot?.credits;
    // With an exact balance, the provider's period and allowance drive the pace.
    const period: BudgetPeriod =
      exact === undefined
        ? configured
        : {
            start: exact.periodStart,
            end: exact.periodEnd,
            day: Math.floor((time - exact.periodStart) / DAY_MS),
          };
    const total = exact?.allowance ?? budget.credits;
    let spent = measured.estimate;
    const synced = readJson<SyncState>(syncFile);
    const sync =
      exact === undefined &&
      synced !== undefined &&
      synced.periodStart === configured.start &&
      typeof synced.remaining === "number"
        ? synced
        : undefined;
    if (sync !== undefined) {
      const anchored = budget.credits - sync.remaining;
      spent =
        sync.source === measured.source
          ? anchored + Math.max(0, measured.estimate - sync.estimateAtSync)
          : Math.max(measured.estimate, anchored);
    }
    const allowance = total * Math.min(1, (period.day + 1) / budget.paceDays);
    const stale =
      remote !== undefined &&
      measured.snapshot !== undefined &&
      (lastRefreshFailed || time - measured.snapshot.fetchedAt > 2 * remote.refreshMinutes * 60_000);
    const state =
      spent >= allowance
        ? "paid models paused"
        : spent >= (allowance * budget.softPercent) / 100
          ? "premium paused"
          : "on pace";
    const result: BudgetStatus = {
      ...period,
      spent,
      allowance,
      credits: total,
      paceDays: budget.paceDays,
      state,
      source: measured.source,
      stale,
      checkedAt: time,
    };
    if (measured.snapshot !== undefined) result.fetchedAt = measured.snapshot.fetchedAt;
    if (exact !== undefined) {
      result.packCredits = exact.packCredits;
      result.frozen = exact.frozen;
    }
    if (sync !== undefined) result.syncedAt = sync.at;
    return result;
  };

  const doRefresh = async (getApiKey: () => Promise<string | undefined>, force: boolean): Promise<void> => {
    if (remote === undefined) return;
    const time = now();
    const period = budgetPeriod(time, budget.renewDay);
    const snapshot = currentSnapshot(period);
    if (!force && snapshot !== undefined && time - snapshot.fetchedAt < remote.refreshMinutes * 60_000) return;
    try {
      const apiKey = await getApiKey();
      if (apiKey === undefined || apiKey.length === 0) return;
      const usage = await fetchUsage(usageUrl(remote.url, period.start, time), apiKey, fetchFn);
      const snapshot: RemoteSnapshot = { periodStart: period.start, fetchedAt: time, byModel: usage.byModel };
      if (usage.credits !== undefined) snapshot.credits = usage.credits;
      writeJsonAtomic(remoteFile, snapshot);
      lastRefreshFailed = false;
    } catch {
      lastRefreshFailed = true;
    }
  };

  const pause = (key: string): BudgetPause | undefined => {
    const price = budget.prices[key];
    if (price === undefined) return undefined;
    const current = status();
    if (current.state === "paid models paused") return "exhausted";
    if (current.state === "premium paused" && price.premium === true) return "premium";
    return undefined;
  };

  return {
    record(key, usage) {
      const price = budget.prices[key];
      if (price === undefined) return;
      const credits = messageCredits(price, usage);
      if (!(credits > 0)) return;
      const time = now();
      const line = {
        t: time,
        key,
        credits,
        input: usage.input ?? 0,
        cacheRead: usage.cacheRead ?? 0,
        cacheWrite: usage.cacheWrite ?? 0,
        output: usage.output ?? 0,
      };
      try {
        mkdirSync(dir, { recursive: true });
        appendFileSync(ledgerFile(budgetPeriod(time, budget.renewDay)), `${JSON.stringify(line)}\n`, "utf8");
      } catch {
        // Spend tracking is best-effort; a read-only or full disk must not break the agent.
      }
    },

    pause,

    pausedUntil(key) {
      if (pause(key) === undefined) return undefined;
      const current = status();
      // Once the allowance is the full credits, it only grows again when the period renews.
      return current.allowance >= current.credits ? current.end : nextLocalMidnight(now());
    },

    status,

    refresh(getApiKey, refreshOptions = {}) {
      if (inFlight !== undefined) return inFlight;
      inFlight = doRefresh(getApiKey, refreshOptions.force === true).finally(() => {
        inFlight = undefined;
      });
      return inFlight;
    },

    sync(remaining) {
      const time = now();
      const period = budgetPeriod(time, budget.renewDay);
      const measured = measure(period);
      writeJsonAtomic(syncFile, {
        periodStart: period.start,
        at: time,
        remaining,
        estimateAtSync: measured.estimate,
        source: measured.source,
      } satisfies SyncState);
    },
  };
}

/** A cooldown store whose budget-paused targets also read as cooling. */
export interface BudgetAwareStore extends CooldownStore {
  isBudgetPaused(target: string): boolean;
}

export function withBudget(store: CooldownStore, guard: BudgetGuard): BudgetAwareStore {
  return {
    path: store.path,
    markFailed: (target, kind, error) => store.markFailed(target, kind, error),
    markSucceeded: (target) => store.markSucceeded(target),
    snapshot: () => store.snapshot(),
    reset: () => store.reset(),
    isBudgetPaused: (target) => guard.pause(target) !== undefined,
    isCooling: (target) => guard.pause(target) !== undefined || store.isCooling(target),
    cooldownUntil(target) {
      const cooling = store.cooldownUntil(target);
      const paused = guard.pausedUntil(target);
      if (paused === undefined) return cooling;
      return cooling === undefined ? paused : Math.max(cooling, paused);
    },
  };
}

/** One status line for `/failover-status`. */
export function formatBudgetLine(guard: BudgetGuard): string {
  const current = guard.status();
  return (
    `budget: day ${current.day + 1}/${current.paceDays} since ${localDate(current.start)}` +
    ` · spent ${current.spent.toFixed(2)} / today's allowance ${current.allowance.toFixed(2)}` +
    ` / ${current.credits} credits · ${current.state}`
  );
}

/** The `/failover-credits` line: remaining credits, where the number comes from, and the pace. */
export function formatCreditsLine(guard: BudgetGuard): string {
  const current = guard.status();
  const now = current.checkedAt;
  const notes: string[] = [current.source];
  if (current.frozen === true) notes.push("frozen");
  if (current.stale) notes.push("stale");
  if (current.syncedAt !== undefined) notes.push(`synced ${localDateTime(current.syncedAt)}`);
  if (current.source !== "local only" && current.fetchedAt !== undefined) {
    notes.push(`usage read ${Math.max(0, Math.floor((now - current.fetchedAt) / 60_000))} min ago`);
  }
  const left = Math.max(0, Math.round(current.credits - current.spent));
  const exact = current.source === "exact";
  const pack =
    exact && current.packCredits !== undefined && current.packCredits > 0
      ? ` (+${Math.round(current.packCredits)} pack)`
      : "";
  return (
    `credits: ${exact ? "" : "~"}${left} of ${current.credits} left${pack} (${notes.join("; ")})` +
    ` · day ${current.day + 1}/${current.paceDays}` +
    ` · today's allowance ${Math.round(current.allowance)} · ${current.state}`
  );
}

const CREDITS_USAGE = "usage: /failover-credits sync <remaining credits>";

/**
 * `/failover-credits [sync <remaining>]`. Refreshes the usage first, so the line is current.
 * Invalid input changes nothing and returns the usage text.
 */
export async function creditsCommand(
  guard: BudgetGuard,
  args: string,
  refresh: () => Promise<void>,
): Promise<string> {
  const words = args.trim().split(/\s+/).filter((word) => word.length > 0);
  if (words.length === 0) {
    await refresh();
    return formatCreditsLine(guard);
  }
  if (words[0] !== "sync" || words.length !== 2 || !/^\d+(\.\d+)?$/.test(words[1]!)) return CREDITS_USAGE;
  const remaining = Number(words[1]);
  await refresh();
  if (guard.status().source === "exact") return "credits come from the provider; sync is not needed";
  guard.sync(remaining);
  return `credits: synced ${words[1]} remaining\n${formatCreditsLine(guard)}`;
}

/** Status suffix for a budget-paused target, or `undefined` when it is not paused. */
export function formatBudgetPause(guard: BudgetGuard, key: string): string | undefined {
  const reason = guard.pause(key);
  if (reason === undefined) return undefined;
  const until = guard.pausedUntil(key);
  return `budget paused (${reason})${until === undefined ? "" : ` until ${localDateTime(until)}`}`;
}
