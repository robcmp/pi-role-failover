import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createCooldownStore, defaultStateDir } from "../src/cooldown.ts";

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "role-failover-cooldown-"));
}

function fakeClock(start = 0) {
  let t = start;
  return {
    now: (): number => t,
    advance: (ms: number): void => {
      t += ms;
    },
  };
}

test("markFailed applies exponential backoff and caps it", (t) => {
  const dir = tempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const clock = fakeClock();
  const store = createCooldownStore({ baseMs: 1000, capMs: 10000, now: clock.now, dir });
  const target = "openai/gpt-5";

  store.markFailed(target, "transient", "e1");
  assert.equal(store.cooldownUntil(target), 1000);

  store.markFailed(target, "transient", "e2");
  assert.equal(store.cooldownUntil(target), 2000);

  store.markFailed(target, "transient", "e3");
  assert.equal(store.cooldownUntil(target), 4000);

  store.markFailed(target, "transient", "e4");
  assert.equal(store.cooldownUntil(target), 8000);

  store.markFailed(target, "transient", "e5");
  assert.equal(store.cooldownUntil(target), 10000);

  const entry = store.snapshot().targets[target];
  assert.equal(entry?.failures, 5);
  assert.equal(entry?.kind, "transient");
});

test("hard-quota goes straight to the cap", (t) => {
  const dir = tempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const clock = fakeClock();
  const store = createCooldownStore({ baseMs: 1000, capMs: 10000, now: clock.now, dir });
  const target = "anthropic/claude-sonnet-4-5";

  store.markFailed(target, "hard-quota", "insufficient_quota");
  assert.equal(store.cooldownUntil(target), 10000);

  clock.advance(500);
  store.markFailed(target, "hard-quota", "insufficient_quota again");
  assert.equal(store.cooldownUntil(target), 10500);
  assert.equal(store.snapshot().targets[target]?.kind, "hard-quota");
});

test("cooldown expires once the clock passes until", (t) => {
  const dir = tempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const clock = fakeClock();
  const store = createCooldownStore({ baseMs: 1000, capMs: 10000, now: clock.now, dir });
  const target = "openai/gpt-5";

  store.markFailed(target, "transient", "rate limit");
  assert.equal(store.isCooling(target), true);

  clock.advance(999);
  assert.equal(store.isCooling(target), true);

  clock.advance(1);
  assert.equal(store.isCooling(target), false);
});

test("markSucceeded clears the entry", (t) => {
  const dir = tempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const clock = fakeClock();
  const store = createCooldownStore({ baseMs: 1000, capMs: 10000, now: clock.now, dir });
  const target = "openai/gpt-5";

  store.markFailed(target, "transient", "rate limit");
  assert.equal(store.isCooling(target), true);

  store.markSucceeded(target);
  assert.equal(store.isCooling(target), false);
  assert.equal(store.cooldownUntil(target), undefined);
  assert.deepEqual(store.snapshot().targets, {});

  store.markFailed(target, "transient", "rate limit again");
  assert.equal(store.snapshot().targets[target]?.failures, 1);
});

test("two stores on the same dir observe each other's writes", (t) => {
  const dir = tempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const clock = fakeClock();
  const options = { baseMs: 1000, capMs: 10000, now: clock.now, dir };
  const a = createCooldownStore(options);
  const b = createCooldownStore(options);
  const target = "openai/gpt-5";

  a.markFailed(target, "transient", "rate limit");
  assert.equal(b.isCooling(target), true);
  assert.equal(b.cooldownUntil(target), 1000);

  b.markSucceeded(target);
  assert.equal(a.isCooling(target), false);
});

test("a corrupt state file is tolerated", (t) => {
  const dir = tempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const clock = fakeClock();
  writeFileSync(join(dir, "cooldown.json"), "{ this is not json");
  const store = createCooldownStore({ baseMs: 1000, capMs: 10000, now: clock.now, dir });

  assert.equal(store.isCooling("openai/gpt-5"), false);
  assert.deepEqual(store.snapshot(), { version: 1, targets: {} });

  store.markFailed("openai/gpt-5", "transient", "rate limit");
  assert.equal(store.cooldownUntil("openai/gpt-5"), 1000);
});

test("a missing state file is tolerated", (t) => {
  const dir = tempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createCooldownStore({ dir });

  assert.deepEqual(store.snapshot(), { version: 1, targets: {} });
  assert.equal(store.isCooling("openai/gpt-5"), false);
  assert.equal(store.cooldownUntil("openai/gpt-5"), undefined);
});

test("reset clears all targets", (t) => {
  const dir = tempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createCooldownStore({ dir });

  store.markFailed("a/b", "transient", "x");
  store.markFailed("c/d", "hard-quota", "y");
  store.reset();

  assert.deepEqual(store.snapshot(), { version: 1, targets: {} });
});

test("lastError is truncated to 200 characters", (t) => {
  const dir = tempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createCooldownStore({ dir });

  store.markFailed("openai/gpt-5", "transient", "x".repeat(500));

  assert.equal(store.snapshot().targets["openai/gpt-5"]?.lastError.length, 200);
});

test("PI_ROLE_FAILOVER_STATE_DIR overrides the state directory", (t) => {
  const dir = tempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const previous = process.env.PI_ROLE_FAILOVER_STATE_DIR;
  try {
    process.env.PI_ROLE_FAILOVER_STATE_DIR = dir;
    const store = createCooldownStore({ now: fakeClock().now });

    assert.equal(store.path, join(dir, "cooldown.json"));
    store.markFailed("openai/gpt-5", "transient", "rate limit");
    assert.equal(store.isCooling("openai/gpt-5"), true);
  } finally {
    if (previous === undefined) delete process.env.PI_ROLE_FAILOVER_STATE_DIR;
    else process.env.PI_ROLE_FAILOVER_STATE_DIR = previous;
  }
});

test("defaultStateDir lives under the Pi agent dir", () => {
  const previous = process.env.PI_CODING_AGENT_DIR;
  try {
    process.env.PI_CODING_AGENT_DIR = "/tmp/agent-home";
    assert.equal(defaultStateDir(), join("/tmp/agent-home", "state", "role-failover"));
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  }
});
