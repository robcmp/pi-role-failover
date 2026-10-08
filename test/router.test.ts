import { test } from "node:test";
import assert from "node:assert/strict";

import { fauxAssistantMessage, type FauxResponseStep } from "@earendil-works/pi-ai";
import type { AssistantMessage } from "@earendil-works/pi-ai";

import {
  chooseTarget,
  type RoutingStore,
} from "../src/router.ts";
import type { CooldownKind } from "../src/cooldown.ts";
import { createFailoverHarness } from "./helpers/failover-session.ts";

interface FakeStore extends RoutingStore {
  cooling: Map<string, number>;
  failures: Array<{ target: string; kind: CooldownKind; error: string }>;
}

function makeStore(initialCooling: Record<string, number> = {}): FakeStore {
  const cooling = new Map<string, number>(Object.entries(initialCooling));
  const failures: FakeStore["failures"] = [];
  return {
    cooling,
    failures,
    markFailed(target: string, kind: CooldownKind, error: string): void {
      failures.push({ target, kind, error });
      cooling.set(target, (cooling.get(target) ?? 0) + 60_000);
    },
    isCooling(target: string): boolean {
      return cooling.has(target);
    },
    cooldownUntil(target: string): number | undefined {
      return cooling.get(target);
    },
  };
}

const CHAIN = ["faux-a/m1", "faux-b/m2", "faux-c/m3"];

test("user picks the first usable target and applies the selected thinking", () => {
  const store = makeStore();
  const decision = chooseTarget({
    chain: CHAIN,
    reason: "user",
    isAvailable: () => true,
    store,
    selectedThinking: "high",
    role: "worker",
  });

  assert.deepEqual(decision, {
    raw: "faux-a/m1",
    provider: "faux-a",
    model: "m1",
    thinking: "high",
  });
});

test("user skips cooling and unavailable targets", () => {
  const store = makeStore({ "faux-a/m1": 5_000 });
  const decision = chooseTarget({
    chain: CHAIN,
    reason: "user",
    isAvailable: (target) => target.model !== "m2",
    store,
    selectedThinking: "medium",
    role: "worker",
  });

  assert.equal(decision.provider, "faux-c");
  assert.equal(decision.model, "m3");
  assert.equal(decision.thinking, "medium");
});

test("direct behaves like user", () => {
  const store = makeStore({ "faux-a/m1": 5_000 });
  const decision = chooseTarget({
    chain: CHAIN,
    reason: "direct",
    isAvailable: () => true,
    store,
    selectedThinking: "low",
    role: "worker",
  });

  assert.equal(decision.provider, "faux-b");
});

test("continuation stays on previous for prompt-cache reuse", () => {
  const store = makeStore();
  const decision = chooseTarget({
    chain: CHAIN,
    reason: "continuation",
    previous: { provider: "faux-b", model: "m2", thinkingLevel: "low" },
    isAvailable: () => true,
    store,
    selectedThinking: "medium",
    role: "worker",
  });

  assert.equal(decision.provider, "faux-b");
  assert.equal(decision.thinking, "low");
});

test("continuation falls back to the first usable target when previous is not in the chain", () => {
  const store = makeStore();
  const decision = chooseTarget({
    chain: CHAIN,
    reason: "continuation",
    previous: { provider: "other", model: "x" },
    isAvailable: () => true,
    store,
    selectedThinking: "medium",
    role: "worker",
  });

  assert.equal(decision.provider, "faux-a");
});

test("continuation does not reuse a cooling previous target", () => {
  const store = makeStore({ "faux-b/m2": 5_000 });
  const decision = chooseTarget({
    chain: CHAIN,
    reason: "continuation",
    previous: { provider: "faux-b", model: "m2" },
    isAvailable: () => true,
    store,
    selectedThinking: "medium",
    role: "worker",
  });

  assert.equal(decision.provider, "faux-a");
});

test("chain entry thinking overrides the selected thinking", () => {
  const store = makeStore();
  const decision = chooseTarget({
    chain: ["faux-a/m1:high"],
    reason: "user",
    isAvailable: () => true,
    store,
    selectedThinking: "low",
    role: "worker",
  });

  assert.equal(decision.thinking, "high");
});

test("retry classifies a transient failure, cools the failed target, and moves to the next", () => {
  const store = makeStore();
  const decision = chooseTarget({
    chain: CHAIN,
    reason: "retry",
    failed: {
      provider: "faux-a",
      model: "m1",
      stopReason: "error",
      errorMessage: "429 Rate limit reached",
    },
    isAvailable: () => true,
    store,
    selectedThinking: "medium",
    role: "worker",
  });

  assert.equal(decision.provider, "faux-b");
  assert.deepEqual(store.failures, [
    { target: "faux-a/m1", kind: "transient", error: "429 Rate limit reached" },
  ]);
});

test("retry classifies a hard-quota failure", () => {
  const store = makeStore();
  const decision = chooseTarget({
    chain: CHAIN,
    reason: "retry",
    failed: {
      provider: "faux-a",
      model: "m1",
      stopReason: "error",
      errorMessage: '429 {"error":{"code":"insufficient_quota"}}',
    },
    isAvailable: () => true,
    store,
    selectedThinking: "medium",
    role: "worker",
  });

  assert.equal(decision.provider, "faux-b");
  assert.equal(store.failures[0]?.kind, "hard-quota");
});

test("retry wraps to earlier targets after the failed one", () => {
  const store = makeStore();
  const decision = chooseTarget({
    chain: CHAIN,
    reason: "retry",
    failed: {
      provider: "faux-c",
      model: "m3",
      stopReason: "error",
      errorMessage: "503 Service Unavailable",
    },
    isAvailable: () => true,
    store,
    selectedThinking: "medium",
    role: "worker",
  });

  assert.equal(decision.provider, "faux-a");
});

test("retry skips a cooling next target", () => {
  const store = makeStore({ "faux-b/m2": 5_000 });
  const decision = chooseTarget({
    chain: CHAIN,
    reason: "retry",
    failed: {
      provider: "faux-a",
      model: "m1",
      stopReason: "error",
      errorMessage: "overloaded",
    },
    isAvailable: () => true,
    store,
    selectedThinking: "medium",
    role: "worker",
  });

  assert.equal(decision.provider, "faux-c");
});

test("retry with a non-failover classification stays on the failed model", () => {
  const store = makeStore();
  const decision = chooseTarget({
    chain: CHAIN,
    reason: "retry",
    failed: {
      provider: "faux-b",
      model: "m2",
      thinkingLevel: "high",
      stopReason: "error",
      errorMessage: "context length exceeded",
    },
    isAvailable: () => true,
    store,
    selectedThinking: "medium",
    role: "worker",
  });

  assert.equal(decision.provider, "faux-b");
  assert.equal(decision.thinking, "high");
  assert.deepEqual(store.failures, []);
});

test("when every available target is cooling, the soonest to expire wins", () => {
  const store = makeStore({
    "faux-a/m1": 10_000,
    "faux-b/m2": 4_000,
    "faux-c/m3": 7_000,
  });
  const decision = chooseTarget({
    chain: CHAIN,
    reason: "user",
    isAvailable: () => true,
    store,
    selectedThinking: "medium",
    role: "worker",
  });

  assert.equal(decision.provider, "faux-b");
});

test("throws naming the role when no target exists with credentials", () => {
  const store = makeStore();
  assert.throws(
    () =>
      chooseTarget({
        chain: CHAIN,
        reason: "user",
        isAvailable: () => false,
        store,
        selectedThinking: "medium",
        role: "researcher",
      }),
    /researcher/,
  );
});

test("integration: transient failure on faux-a fails over to faux-b", async (t) => {
  const errorResponse = (): FauxResponseStep =>
    fauxAssistantMessage("a failed", {
      stopReason: "error",
      errorMessage: "429 Rate limit reached",
    });

  const harness = await createFailoverHarness({
    chain: ["faux-a/m1", "faux-b/m2"],
    responses: {
      a: [errorResponse(), errorResponse(), errorResponse()],
      b: [fauxAssistantMessage("hello from b")],
    },
  });
  t.after(() => harness.dispose());

  const seen: AssistantMessage[] = [];
  harness.session.subscribe((event) => {
    if (event.type === "message_end" && event.message.role === "assistant") {
      seen.push(event.message);
    }
  });

  await harness.session.prompt("hello");

  const final = seen.at(-1);
  assert.equal(final?.provider, "faux-b");
  assert.equal(final?.model, "m2");
  assert.equal(harness.readStore.isCooling("faux-a/m1"), true);
  assert.equal(harness.readStore.snapshot().targets["faux-a/m1"]?.kind, "transient");
});
