import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { creditsCommand, createBudgetGuard, type BudgetConfig } from "../src/budget.ts";
import { parseConfig } from "../src/config.ts";

const FLASH = { input: 10.5, cached: 0.21, output: 42 };
const KEY = "sk-test-secret";

function budget(remote: Partial<NonNullable<BudgetConfig["remote"]>> | null = {}): BudgetConfig {
  const config: BudgetConfig = {
    credits: 7000,
    renewDay: 1,
    paceDays: 28,
    softPercent: 80,
    prices: { "nan/deepseek-v4-flash": { ...FLASH } },
  };
  if (remote !== null) {
    config.remote = {
      provider: "nan",
      url: "https://api.nan.builders/v1/usage",
      refreshMinutes: 5,
      cachedRatio: 0,
      ...remote,
    };
  }
  return config;
}

function withDir(run: (dir: string) => Promise<void> | void): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "role-failover-remote-"));
  return Promise.resolve(run(dir)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

function clock(year: number, month: number, day: number, hour = 12, minute = 0) {
  let current = new Date(year, month, day, hour, minute).getTime();
  return {
    now: () => current,
    advance(ms: number) {
      current += ms;
    },
  };
}

function usageBody(byModel: Array<{ model: string; prompt_tokens: number; completion_tokens: number }>) {
  return {
    object: "usage.report",
    totals: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, api_requests: 0, by_model: byModel },
  };
}

function fakeFetch(responses: Array<{ status: number; body: unknown } | Error>) {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  const fetchFn = (async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    const next = responses.shift();
    if (next === undefined) throw new Error("no scripted response");
    if (next instanceof Error) throw next;
    return new Response(JSON.stringify(next.body), { status: next.status });
  }) as unknown as typeof fetch;
  return { fetchFn, calls };
}

const utcDate = (ms: number) => new Date(ms).toISOString().slice(0, 10);

// --- config (S11) ---

test("remote config: defaults fill a minimal block and a non-https url disables it", () => {
  const ok = parseConfig({ budget: { credits: 7000, remote: {} } });
  assert.deepEqual(ok.warnings, []);
  assert.deepEqual(ok.config.budget?.remote, {
    provider: "nan",
    url: "https://api.nan.builders/v1/usage",
    refreshMinutes: 5,
    cachedRatio: 0,
  });

  const bad = parseConfig({
    budget: { credits: 7000, remote: { url: "http://api.nan.builders/v1/usage" } },
  });
  assert.equal(bad.config.budget?.remote, undefined);
  assert.deepEqual(bad.warnings, ["budget.remote.url must be an https URL; remote usage disabled"]);

  const ratio = parseConfig({ budget: { credits: 7000, remote: { cachedRatio: 2, refreshMinutes: 0 } } });
  assert.deepEqual(ratio.warnings, [
    "budget.remote.refreshMinutes must be a positive integer; using default 5",
    "budget.remote.cachedRatio must be a number from 0 to 1; using default 0",
  ]);
});

// --- fetch (S11) ---

test("refresh: requests the period window with the key and never stores the key", async () => {
  await withDir(async (dir) => {
    const time = clock(2026, 10, 10);
    const { fetchFn, calls } = fakeFetch([
      { status: 200, body: usageBody([{ model: "deepseek-v4-flash", prompt_tokens: 0, completion_tokens: 1_000_000 }]) },
    ]);
    const guard = createBudgetGuard({ budget: budget(), dir, now: time.now, fetchFn });
    await guard.refresh(async () => KEY);

    const start = utcDate(new Date(2026, 10, 1).getTime());
    assert.equal(calls.length, 1);
    assert.equal(
      calls[0]!.url,
      `https://api.nan.builders/v1/usage?start_date=${start}&end_date=${utcDate(time.now())}`,
    );
    const headers = calls[0]!.init?.headers as Record<string, string>;
    assert.equal(headers.Authorization, `Bearer ${KEY}`);
    assert.equal(headers.Accept, "application/json");
    assert.equal(calls[0]!.init?.redirect, "error");

    assert.equal(guard.status().spent, 42);
    for (const name of readdirSync(dir)) {
      assert.ok(!readFileSync(join(dir, name), "utf8").includes(KEY), `${name} must not contain the key`);
    }
  });
});

test("refresh: a fresh snapshot is reused until refreshMinutes pass", async () => {
  await withDir(async (dir) => {
    const time = clock(2026, 10, 10);
    const body = usageBody([{ model: "deepseek-v4-flash", prompt_tokens: 0, completion_tokens: 1_000_000 }]);
    const { fetchFn, calls } = fakeFetch([
      { status: 200, body },
      { status: 200, body },
    ]);
    const guard = createBudgetGuard({ budget: budget(), dir, now: time.now, fetchFn });
    await guard.refresh(async () => KEY);
    time.advance(4 * 60_000);
    await guard.refresh(async () => KEY);
    assert.equal(calls.length, 1);
    time.advance(2 * 60_000);
    await guard.refresh(async () => KEY);
    assert.equal(calls.length, 2);
  });
});

// --- estimate (S12) ---

test("estimate: splits prompt tokens by the cached share seen locally, unpriced models cost nothing", async () => {
  await withDir(async (dir) => {
    const time = clock(2026, 10, 10);
    const { fetchFn } = fakeFetch([
      {
        status: 200,
        body: usageBody([
          { model: "deepseek-v4-flash", prompt_tokens: 10_000_000, completion_tokens: 1_000_000 },
          { model: "qwen3.6", prompt_tokens: 900_000_000, completion_tokens: 90_000_000 },
        ]),
      },
    ]);
    const guard = createBudgetGuard({ budget: budget(), dir, now: time.now, fetchFn });
    // Local response: 90% of prompt tokens came from cache.
    guard.record("nan/deepseek-v4-flash", { input: 100_000, cacheRead: 900_000, cacheWrite: 0, output: 0 });
    time.advance(60_000);
    await guard.refresh(async () => KEY);

    // 10M prompt: 9M cached * 0.21 + 1M fresh * 10.5 = 1.89 + 10.5; 1M output * 42 = 42.
    assert.equal(guard.status().spent.toFixed(4), (1.89 + 10.5 + 42).toFixed(4));
  });
});

test("estimate: without local cache data the configured cachedRatio applies", async () => {
  await withDir(async (dir) => {
    const time = clock(2026, 10, 10);
    const body = usageBody([{ model: "deepseek-v4-flash", prompt_tokens: 10_000_000, completion_tokens: 0 }]);
    const conservative = createBudgetGuard({
      budget: budget(),
      dir,
      now: time.now,
      fetchFn: fakeFetch([{ status: 200, body }]).fetchFn,
    });
    await conservative.refresh(async () => KEY);
    assert.equal(conservative.status().spent, 105);

    const dir2 = mkdtempSync(join(tmpdir(), "role-failover-remote-"));
    try {
      const half = createBudgetGuard({
        budget: budget({ cachedRatio: 0.5 }),
        dir: dir2,
        now: time.now,
        fetchFn: fakeFetch([{ status: 200, body }]).fetchFn,
      });
      await half.refresh(async () => KEY);
      assert.equal(half.status().spent.toFixed(4), (52.5 + 1.05).toFixed(4));
    } finally {
      rmSync(dir2, { recursive: true, force: true });
    }
  });
});

// --- spent and fallbacks (S13) ---

test("spent: the remote estimate plus local spend recorded after the fetch", async () => {
  await withDir(async (dir) => {
    const time = clock(2026, 10, 10);
    const { fetchFn } = fakeFetch([
      { status: 200, body: usageBody([{ model: "deepseek-v4-flash", prompt_tokens: 0, completion_tokens: 1_000_000 }]) },
    ]);
    const guard = createBudgetGuard({ budget: budget(), dir, now: time.now, fetchFn });
    guard.record("nan/deepseek-v4-flash", { output: 500_000 }); // before the fetch: already in the remote total
    time.advance(1_000);
    await guard.refresh(async () => KEY);
    time.advance(1_000);
    guard.record("nan/deepseek-v4-flash", { output: 500_000 }); // after the fetch: 21 more

    const status = guard.status();
    assert.equal(status.spent, 42 + 21);
    assert.equal(status.source, "estimated");
    assert.equal(status.stale, false);
  });
});

test("spent: a failed fetch keeps the last good value and marks it stale; no value ever means local only", async () => {
  await withDir(async (dir) => {
    const time = clock(2026, 10, 10);
    const { fetchFn } = fakeFetch([
      { status: 200, body: usageBody([{ model: "deepseek-v4-flash", prompt_tokens: 0, completion_tokens: 1_000_000 }]) },
      { status: 500, body: { error: "boom" } },
    ]);
    const guard = createBudgetGuard({ budget: budget(), dir, now: time.now, fetchFn });
    await guard.refresh(async () => KEY);
    time.advance(6 * 60_000);
    await guard.refresh(async () => KEY);
    assert.equal(guard.status().spent, 42);
    assert.equal(guard.status().stale, true);
  });

  await withDir(async (dir) => {
    const time = clock(2026, 10, 10);
    const guard = createBudgetGuard({
      budget: budget(),
      dir,
      now: time.now,
      fetchFn: fakeFetch([]).fetchFn,
    });
    guard.record("nan/deepseek-v4-flash", { output: 1_000_000 });
    await guard.refresh(async () => undefined); // no key: nothing is requested
    const status = guard.status();
    assert.equal(status.source, "local only");
    assert.equal(status.spent, 42);
  });
});

// --- sync (S14) and the command (S15) ---

test("sync: the dashboard balance anchors spend and only later usage is estimated", async () => {
  await withDir(async (dir) => {
    const time = clock(2026, 10, 10);
    const one = usageBody([{ model: "deepseek-v4-flash", prompt_tokens: 0, completion_tokens: 1_000_000 }]);
    const two = usageBody([{ model: "deepseek-v4-flash", prompt_tokens: 0, completion_tokens: 2_000_000 }]);
    const { fetchFn } = fakeFetch([
      { status: 200, body: one },
      { status: 200, body: two },
    ]);
    const guard = createBudgetGuard({ budget: budget(), dir, now: time.now, fetchFn });
    await guard.refresh(async () => KEY);

    const synced = await creditsCommand(guard, "sync 4812", async () => {});
    assert.equal(guard.status().spent, 7000 - 4812);
    assert.ok(synced.startsWith("credits: synced 4812 remaining\n"));

    time.advance(6 * 60_000);
    await guard.refresh(async () => KEY);
    assert.equal(guard.status().spent, 7000 - 4812 + 42);
  });
});

test("sync: invalid input changes nothing and shows the usage text", async () => {
  await withDir(async (dir) => {
    const time = clock(2026, 10, 10);
    const guard = createBudgetGuard({ budget: budget(), dir, now: time.now, fetchFn: fakeFetch([]).fetchFn });
    guard.record("nan/deepseek-v4-flash", { output: 1_000_000 });
    const before = readdirSync(dir).sort();
    for (const args of ["sync", "sync abc", "sync -5", "sync 12 34", "reset"]) {
      assert.equal(
        await creditsCommand(guard, args, async () => {}),
        "usage: /failover-credits sync <remaining credits>",
      );
    }
    assert.deepEqual(readdirSync(dir).sort(), before);
    assert.equal(guard.status().spent, 42);
  });
});

test("credits command: shows remaining credits, source, sync time, usage age and pace", async () => {
  await withDir(async (dir) => {
    const time = clock(2026, 10, 10, 14, 3);
    const { fetchFn } = fakeFetch([
      { status: 200, body: usageBody([{ model: "deepseek-v4-flash", prompt_tokens: 0, completion_tokens: 1_000_000 }]) },
    ]);
    const guard = createBudgetGuard({ budget: budget(), dir, now: time.now, fetchFn });
    await guard.refresh(async () => KEY);
    await creditsCommand(guard, "sync 4812", async () => {});
    time.advance(3 * 60_000);

    assert.equal(
      await creditsCommand(guard, "", async () => {}),
      // 2188 spent is past 80% of the day-10 allowance (2000), so premium models are paused.
      "credits: ~4812 of 7000 left (estimated; synced 2026-11-10 14:03; usage read 3 min ago) · day 10/28 · today's allowance 2500 · premium paused",
    );
  });

  await withDir(async (dir) => {
    const time = clock(2026, 10, 10);
    const guard = createBudgetGuard({ budget: budget(null), dir, now: time.now });
    guard.record("nan/deepseek-v4-flash", { output: 1_000_000 });
    assert.equal(
      await creditsCommand(guard, "", async () => {}),
      "credits: ~6958 of 7000 left (local only) · day 10/28 · today's allowance 2500 · on pace",
    );
  });
});

// --- exact credits from the usage endpoint (S17-S20) ---

function utcClock(iso: string) {
  let current = Date.parse(iso);
  return {
    now: () => current,
    advance(ms: number) {
      current += ms;
    },
  };
}

function creditsBody(credits: Record<string, unknown> | null, rows: Array<Record<string, unknown>> = []) {
  return {
    object: "usage.report",
    totals: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, api_requests: 0, by_model: rows },
    credits,
  };
}

const NOVEMBER = {
  period_start: "2026-11-01T00:00:00Z",
  period_end: "2026-12-01T00:00:00Z",
  allowance: 7000,
  used: 2188,
  remaining: 4812,
  pack_credits: 0,
  pack_expires_at: null,
  frozen: false,
};

test("exact credits: spent is allowance minus remaining plus local spend after the read", async () => {
  await withDir(async (dir) => {
    const time = utcClock("2026-11-12T15:00:00Z");
    const { fetchFn } = fakeFetch([{ status: 200, body: creditsBody(NOVEMBER) }]);
    const guard = createBudgetGuard({ budget: budget(), dir, now: time.now, fetchFn });
    await guard.refresh(async () => KEY);
    assert.equal(guard.status().spent, 2188);
    assert.equal(guard.status().source, "exact");

    time.advance(1_000);
    guard.record("nan/deepseek-v4-flash", { output: 1_000_000 });
    assert.equal(guard.status().spent, 2188 + 42);
  });
});

test("exact credits: the period, day and pacing total come from the response, not renewDay", async () => {
  await withDir(async (dir) => {
    const time = utcClock("2026-11-12T15:00:00Z");
    const config = { ...budget(), renewDay: 10, credits: 1000 };
    config.prices = { ...config.prices, "nan/deepseek-v4-pro": { input: 66, cached: 2.2, output: 198, premium: true } };
    const { fetchFn } = fakeFetch([
      { status: 200, body: creditsBody(NOVEMBER) },
      { status: 200, body: creditsBody({ ...NOVEMBER, used: 2500, remaining: 4500 }) },
    ]);
    const guard = createBudgetGuard({ budget: config, dir, now: time.now, fetchFn });
    await guard.refresh(async () => KEY);

    const status = guard.status();
    assert.equal(status.start, Date.parse("2026-11-01T00:00:00Z"));
    assert.equal(status.end, Date.parse("2026-12-01T00:00:00Z"));
    assert.equal(status.day, 11);
    assert.equal(status.credits, 7000);
    assert.equal(status.allowance, 3000);
    assert.equal(status.state, "on pace");
    assert.equal(guard.pause("nan/deepseek-v4-pro"), undefined);

    time.advance(6 * 60_000);
    await guard.refresh(async () => KEY);
    // 2500 spent is past 80% of 3000 (2400): premium models pause, flash ones do not.
    assert.equal(guard.pause("nan/deepseek-v4-pro"), "premium");
    assert.equal(guard.pause("nan/deepseek-v4-flash"), undefined);
  });
});

test("fallbacks: billed credits per model, then the cached_tokens split, never throwing on bad credits", async () => {
  await withDir(async (dir) => {
    const time = clock(2026, 10, 12);
    const { fetchFn } = fakeFetch([
      {
        status: 200,
        body: creditsBody(null, [
          { model: "deepseek-v4-flash", prompt_tokens: 1, completion_tokens: 1, credits: 120.5 },
          { model: "qwen3.6", prompt_tokens: 1, completion_tokens: 1, credits: 0 },
        ]),
      },
    ]);
    const guard = createBudgetGuard({ budget: budget(), dir, now: time.now, fetchFn });
    await guard.refresh(async () => KEY);
    assert.equal(guard.status().spent, 120.5);
    assert.equal(guard.status().source, "estimated");
  });

  await withDir(async (dir) => {
    const time = clock(2026, 10, 12);
    const { fetchFn } = fakeFetch([
      {
        status: 200,
        body: creditsBody({ allowance: "lots" }, [
          { model: "deepseek-v4-flash", prompt_tokens: 10_000_000, cached_tokens: 9_000_000, completion_tokens: 1_000_000 },
        ]),
      },
    ]);
    const guard = createBudgetGuard({ budget: budget(), dir, now: time.now, fetchFn });
    await guard.refresh(async () => KEY);
    // 9M cached * 0.21 + 1M fresh * 10.5 + 1M output * 42, with no local history at all.
    assert.equal(guard.status().spent.toFixed(4), (1.89 + 10.5 + 42).toFixed(4));
    assert.equal(guard.status().stale, false);
  });
});

test("exact credits command: shows packs and frozen, and sync changes nothing", async () => {
  await withDir(async (dir) => {
    const time = utcClock("2026-11-12T15:00:00Z");
    const { fetchFn } = fakeFetch([
      { status: 200, body: creditsBody({ ...NOVEMBER, pack_credits: 1200 }) },
    ]);
    const guard = createBudgetGuard({ budget: budget(), dir, now: time.now, fetchFn });
    await guard.refresh(async () => KEY);
    time.advance(3 * 60_000);
    assert.equal(
      await creditsCommand(guard, "", async () => {}),
      "credits: 4812 of 7000 left (+1200 pack) (exact; usage read 3 min ago) · day 12/28 · today's allowance 3000 · on pace",
    );

    const before = readdirSync(dir).sort();
    assert.equal(
      await creditsCommand(guard, "sync 100", async () => {}),
      "credits come from the provider; sync is not needed",
    );
    assert.deepEqual(readdirSync(dir).sort(), before);
    assert.equal(guard.status().spent, 2188);
  });

  await withDir(async (dir) => {
    const time = utcClock("2026-11-12T15:00:00Z");
    const { fetchFn } = fakeFetch([{ status: 200, body: creditsBody({ ...NOVEMBER, frozen: true }) }]);
    const guard = createBudgetGuard({ budget: budget(), dir, now: time.now, fetchFn });
    await guard.refresh(async () => KEY);
    assert.equal(
      await creditsCommand(guard, "", async () => {}),
      "credits: 4812 of 7000 left (exact; frozen; usage read 0 min ago) · day 12/28 · today's allowance 3000 · on pace",
    );
  });
});
