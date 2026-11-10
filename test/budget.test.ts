import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  allowanceFor,
  budgetPeriod,
  createBudgetGuard,
  messageCredits,
  withBudget,
  type BudgetConfig,
} from "../src/budget.ts";
import { parseConfig } from "../src/config.ts";
import { createCooldownStore } from "../src/cooldown.ts";
import { chooseTarget, formatFailoverStatus } from "../src/router.ts";

const FLASH = { input: 10.5, cached: 0.21, output: 42 };
const PRO = { input: 66, cached: 2.2, output: 198, premium: true };

function budget(overrides: Partial<BudgetConfig> = {}): BudgetConfig {
  return {
    credits: 7000,
    renewDay: 10,
    paceDays: 28,
    softPercent: 80,
    prices: { "nan/flash": { ...FLASH }, "nan/pro": { ...PRO } },
    ...overrides,
  };
}

function usage(input: number, cacheRead: number, cacheWrite: number, output: number) {
  return { input, cacheRead, cacheWrite, output };
}

function withDir(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "role-failover-budget-"));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Mutable clock starting at a local date. */
function clock(year: number, month: number, day: number, hour = 12) {
  let current = new Date(year, month, day, hour).getTime();
  return {
    now: () => current,
    set(y: number, m: number, d: number, h = 12) {
      current = new Date(y, m, d, h).getTime();
    },
  };
}

// --- config (S2) ---

test("budget config: a valid block is kept and missing fields use defaults", () => {
  const { config, warnings } = parseConfig({
    roles: { std: ["nan/flash"] },
    budget: { credits: 7000, prices: { "nan/flash": FLASH, "nan/pro": PRO } },
  });
  assert.deepEqual(warnings, []);
  assert.deepEqual(config.budget, {
    credits: 7000,
    renewDay: 1,
    paceDays: 28,
    softPercent: 80,
    prices: { "nan/flash": FLASH, "nan/pro": PRO },
  });
});

test("budget config: no budget block leaves budget undefined without warnings", () => {
  const { config, warnings } = parseConfig({ roles: { std: ["nan/flash"] } });
  assert.equal(config.budget, undefined);
  assert.deepEqual(warnings, []);
});

test("budget config: invalid credits drops the whole budget with a warning", () => {
  const { config, warnings } = parseConfig({ budget: { credits: -5, prices: {} } });
  assert.equal(config.budget, undefined);
  assert.deepEqual(warnings, ["budget.credits must be a positive number; budget disabled"]);
});

test("budget config: invalid fields and prices are dropped with warnings", () => {
  const { config, warnings } = parseConfig({
    budget: {
      credits: 7000,
      renewDay: 31,
      paceDays: 0,
      softPercent: 100,
      prices: {
        "nan/flash": FLASH,
        "nan/flash:high": FLASH,
        "failover/std": FLASH,
        "nan/bad": { input: 1, cached: -1, output: 2 },
        "nan/cw": { input: 1, cached: 0.1, output: 2, cacheWrite: 3 },
      },
    },
  });
  assert.deepEqual(config.budget, {
    credits: 7000,
    renewDay: 1,
    paceDays: 28,
    softPercent: 80,
    prices: {
      "nan/flash": FLASH,
      "nan/cw": { input: 1, cached: 0.1, output: 2, cacheWrite: 3 },
    },
  });
  assert.deepEqual(warnings, [
    "budget.renewDay must be an integer from 1 to 28; using default 1",
    "budget.paceDays must be an integer from 1 to 31; using default 28",
    "budget.softPercent must be an integer from 1 to 99; using default 80",
    'budget.prices: key "nan/flash:high" must be a physical provider/model without thinking; dropping',
    'budget.prices: key "failover/std" must be a physical provider/model without thinking; dropping',
    'budget.prices: "nan/bad" needs non-negative input, cached and output credits; dropping',
  ]);
});

// --- period and allowance (S3) ---

test("budget period: starts on the latest renew day in local time", () => {
  const after = budgetPeriod(new Date(2026, 10, 12, 15).getTime(), 10);
  assert.equal(after.start, new Date(2026, 10, 10).getTime());
  assert.equal(after.end, new Date(2026, 11, 10).getTime());
  assert.equal(after.day, 2);

  const before = budgetPeriod(new Date(2026, 10, 5, 8).getTime(), 10);
  assert.equal(before.start, new Date(2026, 9, 10).getTime());
  assert.equal(before.day, 26);

  const january = budgetPeriod(new Date(2027, 0, 3).getTime(), 10);
  assert.equal(january.start, new Date(2026, 11, 10).getTime());
});

test("budget allowance: grows by credits/paceDays per day and caps at credits", () => {
  const config = budget();
  assert.equal(allowanceFor(config, 0), 250);
  assert.equal(allowanceFor(config, 2), 750);
  assert.equal(allowanceFor(config, 27), 7000);
  assert.equal(allowanceFor(config, 30), 7000);
});

// --- spend (S4) ---

test("message credits: prices input, cached, cache write and output per 1M tokens", () => {
  assert.equal(messageCredits(FLASH, usage(1_000_000, 2_000_000, 0, 500_000)), 10.5 + 0.42 + 21);
  // cacheWrite defaults to the input rate.
  assert.equal(messageCredits(FLASH, usage(0, 0, 1_000_000, 0)), 10.5);
  assert.equal(messageCredits({ ...FLASH, cacheWrite: 100 }, usage(0, 0, 1_000_000, 0)), 100);
});

test("budget guard: spend is shared through the ledger and unpriced models cost nothing", () => {
  withDir((dir) => {
    const time = clock(2026, 10, 10);
    const a = createBudgetGuard({ budget: budget(), dir, now: time.now });
    const b = createBudgetGuard({ budget: budget(), dir, now: time.now });

    a.record("nan/flash", usage(1_000_000, 0, 0, 0));
    a.record("nan/qwen3.6", usage(50_000_000, 0, 0, 50_000_000));
    b.record("nan/flash", usage(0, 0, 0, 1_000_000));

    assert.equal(a.status().spent, 10.5 + 42);
    assert.equal(b.status().spent, 10.5 + 42);
    assert.deepEqual(readdirSync(dir), ["budget-2026-11-10.jsonl"]);
  });
});

// --- pausing (S5) ---

test("budget guard: soft limit pauses premium targets, the allowance pauses every priced one", () => {
  withDir((dir) => {
    const time = clock(2026, 10, 10);
    const guard = createBudgetGuard({ budget: budget(), dir, now: time.now });
    const nextMidnight = new Date(2026, 10, 11).getTime();

    // Day 0 allowance 250, soft limit 200.
    guard.record("nan/flash", usage(0, 0, 0, 4_700_000)); // 197.4
    assert.equal(guard.pause("nan/pro"), undefined);

    guard.record("nan/flash", usage(0, 0, 0, 100_000)); // 201.6
    assert.equal(guard.pause("nan/pro"), "premium");
    assert.equal(guard.pause("nan/flash"), undefined);
    assert.equal(guard.pausedUntil("nan/pro"), nextMidnight);

    guard.record("nan/flash", usage(0, 0, 0, 1_200_000)); // 252
    assert.equal(guard.pause("nan/flash"), "exhausted");
    assert.equal(guard.pause("nan/pro"), "exhausted");
    assert.equal(guard.pause("nan/qwen3.6"), undefined);
    assert.equal(guard.pausedUntil("nan/qwen3.6"), undefined);

    // Next day the allowance is 500: unused credits carry over and pauses lift.
    time.set(2026, 10, 11);
    assert.equal(guard.pause("nan/flash"), undefined);
    assert.equal(guard.pause("nan/pro"), undefined);
  });
});

test("budget guard: once the full credits are spent, pauses last until the period renews", () => {
  withDir((dir) => {
    const time = clock(2026, 11, 8); // day 28 of the period that started Nov 10
    const guard = createBudgetGuard({ budget: budget(), dir, now: time.now });
    guard.record("nan/flash", usage(0, 0, 0, 170_000_000)); // 7140
    assert.equal(guard.pause("nan/flash"), "exhausted");
    assert.equal(guard.pausedUntil("nan/flash"), new Date(2026, 11, 10).getTime());

    time.set(2026, 11, 10);
    assert.equal(guard.status().spent, 0);
    assert.equal(guard.pause("nan/flash"), undefined);
  });
});

test("budget store: paused targets read as cooling until the pause ends", () => {
  withDir((dir) => {
    const time = clock(2026, 10, 10);
    const guard = createBudgetGuard({ budget: budget(), dir, now: time.now });
    const store = withBudget(createCooldownStore({ dir, now: time.now }), guard);
    guard.record("nan/flash", usage(0, 0, 0, 6_000_000)); // 252

    assert.equal(store.isCooling("nan/flash"), true);
    assert.equal(store.isBudgetPaused("nan/flash"), true);
    assert.equal(store.cooldownUntil("nan/flash"), new Date(2026, 10, 11).getTime());
    assert.equal(store.isCooling("antigravity/free"), false);
  });
});

// --- routing (S5, S6) ---

test("routing: a budget-paused target is skipped for the next free target", () => {
  withDir((dir) => {
    const time = clock(2026, 10, 10);
    const guard = createBudgetGuard({ budget: budget(), dir, now: time.now });
    const store = withBudget(createCooldownStore({ dir, now: time.now }), guard);
    guard.record("nan/flash", usage(0, 0, 0, 6_000_000));

    const decision = chooseTarget({
      chain: ["nan/flash:medium", "nan/qwen3.6:high"],
      reason: "user",
      isAvailable: () => true,
      store,
      selectedThinking: "medium",
      role: "fast",
    });
    assert.equal(decision.raw, "nan/qwen3.6:high");
  });
});

test("routing: a chain with every target budget-paused fails instead of spending", () => {
  withDir((dir) => {
    const time = clock(2026, 10, 10);
    const guard = createBudgetGuard({ budget: budget(), dir, now: time.now });
    const store = withBudget(createCooldownStore({ dir, now: time.now }), guard);
    guard.record("nan/flash", usage(0, 0, 0, 6_000_000));

    assert.throws(
      () =>
        chooseTarget({
          chain: ["nan/flash", "nan/pro"],
          reason: "user",
          isAvailable: () => true,
          store,
          selectedThinking: "medium",
          role: "fast",
        }),
      {
        message:
          'No usable model available for role "fast": every credentialed target is paused by the credit budget',
      },
    );
  });
});

test("routing: when everything is unusable, an error-cooling target wins over a budget-paused one", () => {
  withDir((dir) => {
    const time = clock(2026, 10, 10);
    const guard = createBudgetGuard({ budget: budget(), dir, now: time.now });
    const cooldown = createCooldownStore({ dir, now: time.now, capMs: 7_200_000 });
    const store = withBudget(cooldown, guard);
    guard.record("nan/flash", usage(0, 0, 0, 6_000_000));
    cooldown.markFailed("antigravity/free", "hard-quota", "quota");

    const decision = chooseTarget({
      chain: ["nan/flash", "antigravity/free"],
      reason: "user",
      isAvailable: () => true,
      store,
      selectedThinking: "medium",
      role: "fast",
    });
    assert.equal(decision.raw, "antigravity/free");
  });
});

// --- status (S8) ---

test("status: shows the budget line and marks budget-paused targets", () => {
  withDir((dir) => {
    const time = clock(2026, 10, 12);
    const config = parseConfig({
      roles: { fast: ["nan/flash:medium", "nan/pro", "nan/qwen3.6"] },
    }).config;
    const guard = createBudgetGuard({ budget: budget(), dir, now: time.now });
    const store = withBudget(createCooldownStore({ dir, now: time.now }), guard);
    guard.record("nan/flash", usage(0, 0, 0, 15_000_000)); // 630 of 750 => premium paused

    assert.equal(
      formatFailoverStatus(config, store, guard),
      [
        "budget: day 3/28 since 2026-11-10 · spent 630.00 / today's allowance 750.00 / 7000 credits · premium paused",
        "failover/fast",
        "  - nan/flash:medium [ready]",
        "  - nan/pro [budget paused (premium) until 2026-11-13 00:00]",
        "  - nan/qwen3.6 [ready]",
      ].join("\n"),
    );
  });
});
