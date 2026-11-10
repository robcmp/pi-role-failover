import { appendFileSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import type { BudgetConfig, ModelPrice } from "./config.ts";
import { defaultStateDir, type CooldownStore } from "./cooldown.ts";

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
}

export interface BudgetGuard {
  /** Add the credits of one assistant message; unpriced models cost nothing. */
  record(key: string, usage: TokenUsage): void;
  pause(key: string): BudgetPause | undefined;
  /** When the current pause of `key` can lift, or `undefined` when it is not paused. */
  pausedUntil(key: string): number | undefined;
  status(): BudgetStatus;
}

export interface BudgetGuardOptions {
  budget: BudgetConfig;
  /** Directory holding the per-period ledgers; defaults like the cooldown state. */
  dir?: string;
  now?: () => number;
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
  let cache: { file: string; size: number; spent: number } | undefined;

  const ledgerFile = (period: BudgetPeriod): string =>
    join(dir, `budget-${localDate(period.start)}.jsonl`);

  const spentIn = (file: string): number => {
    let size: number;
    try {
      size = statSync(file).size;
    } catch {
      return 0;
    }
    if (cache !== undefined && cache.file === file && cache.size === size) return cache.spent;
    let spent = 0;
    try {
      for (const line of readFileSync(file, "utf8").split("\n")) {
        if (line.trim().length === 0) continue;
        try {
          const credits = (JSON.parse(line) as { credits?: unknown }).credits;
          if (typeof credits === "number" && Number.isFinite(credits) && credits > 0) spent += credits;
        } catch {
          // A torn or corrupt line is skipped; the rest of the ledger still counts.
        }
      }
    } catch {
      return 0;
    }
    cache = { file, size, spent };
    return spent;
  };

  const status = (): BudgetStatus => {
    const period = budgetPeriod(now(), budget.renewDay);
    const spent = spentIn(ledgerFile(period));
    const allowance = allowanceFor(budget, period.day);
    const state =
      spent >= allowance
        ? "paid models paused"
        : spent >= (allowance * budget.softPercent) / 100
          ? "premium paused"
          : "on pace";
    return { ...period, spent, allowance, credits: budget.credits, paceDays: budget.paceDays, state };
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
      try {
        mkdirSync(dir, { recursive: true });
        appendFileSync(
          ledgerFile(budgetPeriod(time, budget.renewDay)),
          `${JSON.stringify({ t: time, key, credits })}\n`,
          "utf8",
        );
      } catch {
        // Spend tracking is best-effort; a read-only or full disk must not break the agent.
      }
    },

    pause,

    pausedUntil(key) {
      if (pause(key) === undefined) return undefined;
      const current = status();
      // Once the allowance is the full credits, it only grows again when the period renews.
      return current.allowance >= budget.credits ? current.end : nextLocalMidnight(now());
    },

    status,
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

/** Status suffix for a budget-paused target, or `undefined` when it is not paused. */
export function formatBudgetPause(guard: BudgetGuard, key: string): string | undefined {
  const reason = guard.pause(key);
  if (reason === undefined) return undefined;
  const until = guard.pausedUntil(key);
  return `budget paused (${reason})${until === undefined ? "" : ` until ${localDateTime(until)}`}`;
}
