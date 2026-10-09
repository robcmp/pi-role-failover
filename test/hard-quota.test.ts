import { test } from "node:test";
import assert from "node:assert/strict";

import {
  fauxAssistantMessage,
  fauxToolCall,
  type FauxResponseStep,
} from "@earendil-works/pi-ai";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";

import { createFailoverHarness } from "./helpers/failover-session.ts";

const HARD_QUOTA_MESSAGE = '429 {"error":{"code":"insufficient_quota"}}';

interface SettleLog {
  agentStarts: number;
  errorSettles: number;
  canContinueOnError: boolean;
  llmRoles: string[];
}

function makeCounter(): { factory: ExtensionFactory; log: SettleLog } {
  const log: SettleLog = {
    agentStarts: 0,
    errorSettles: 0,
    canContinueOnError: false,
    llmRoles: [],
  };
  const factory: ExtensionFactory = (pi) => {
    pi.on("agent_start", () => {
      log.agentStarts++;
    });
    pi.on("agent_before_settle", (event) => {
      if (event.outcome === "error") {
        log.errorSettles++;
        log.canContinueOnError = event.context.canContinue;
        log.llmRoles = event.context.llmMessages.map((message) => message.role);
      }
    });
  };
  return { factory, log };
}

function hardQuotaError(): FauxResponseStep {
  return fauxAssistantMessage("quota exhausted", {
    stopReason: "error",
    errorMessage: HARD_QUOTA_MESSAGE,
  });
}

function transientError(): FauxResponseStep {
  return fauxAssistantMessage("upstream down", {
    stopReason: "error",
    errorMessage: "503 Service Unavailable",
  });
}

test("integration: hard quota forces exactly one continuation onto the next target", async (t) => {
  const counter = makeCounter();
  let continuationMessages: ReadonlyArray<{ role: string }> = [];
  const harness = await createFailoverHarness({
    chain: ["faux-a/m1", "faux-b/m2"],
    responses: {
      a: [hardQuotaError()],
      b: [
        (context) => {
          continuationMessages = context.messages;
          return fauxAssistantMessage("rescued by b");
        },
      ],
    },
    extraFactories: [counter.factory],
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
  assert.equal(final?.stopReason !== "error", true);

  // Observed: the handler drops the failed assistant entry, so the continuation request that
  // reaches faux-b never contains the failed error message.
  assert.equal(
    continuationMessages.some((message) => message.role === "assistant"),
    false,
  );

  // Exactly one forced continuation: the initial run plus one `agent.continue()`.
  assert.equal(counter.log.agentStarts, 2);
  assert.equal(counter.log.errorSettles, 1);

  const aEntry = harness.readStore.snapshot().targets["faux-a/m1"];
  assert.equal(aEntry?.kind, "hard-quota");
  assert.equal(harness.readStore.isCooling("faux-a/m1"), true);
});

test("integration: when every target is hard-quota the run ends with an error, no loop", async (t) => {
  const counter = makeCounter();
  const harness = await createFailoverHarness({
    chain: ["faux-a/m1", "faux-b/m2"],
    responses: {
      a: [hardQuotaError()],
      b: [hardQuotaError()],
    },
    extraFactories: [counter.factory],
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
  // faux-a failed, one forced continuation ran faux-b, then no usable target remained.
  assert.equal(final?.provider, "faux-b");
  assert.equal(final?.stopReason, "error");
  assert.equal(counter.log.agentStarts, 2);

  assert.equal(harness.readStore.snapshot().targets["faux-a/m1"]?.kind, "hard-quota");
  assert.equal(harness.readStore.snapshot().targets["faux-b/m2"]?.kind, "hard-quota");
});

test("integration: direct physical transient error reaches backup after built-in retries", async (t) => {
  const counter = makeCounter();
  const harness = await createFailoverHarness({
    chain: ["faux-a/m1", "faux-b/m2"],
    selectPhysical: "faux-a/m1",
    responses: {
      a: [transientError(), transientError(), transientError(), transientError()],
      b: [fauxAssistantMessage("rescued by b")],
    },
    extraFactories: [counter.factory],
  });
  t.after(() => harness.dispose());

  const seen: AssistantMessage[] = [];
  harness.session.subscribe((event) => {
    if (event.type === "message_end" && event.message.role === "assistant") {
      seen.push(event.message);
    }
  });

  await harness.session.prompt("hello");

  // Built-in retry budget is 3, so the physical source is attempted 4 times.
  assert.equal(harness.providerA.state.callCount, 4);
  const final = seen.at(-1);
  assert.equal(final?.provider, "faux-b");
  assert.equal(final?.model, "m2");
  assert.equal(final?.stopReason !== "error", true);
  assert.equal(harness.readStore.isCooling("faux-a/m1"), true);
  assert.equal(harness.readStore.snapshot().targets["faux-a/m1"]?.kind, "transient");
  assert.equal(harness.session.model?.provider, "failover");
  assert.equal(harness.session.model?.id, "worker");
});

test("integration: direct physical hard-quota error reaches backup at settlement", async (t) => {
  const harness = await createFailoverHarness({
    chain: ["faux-a/m1", "faux-b/m2"],
    selectPhysical: "faux-a/m1",
    responses: {
      a: [hardQuotaError()],
      b: [fauxAssistantMessage("rescued by b")],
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

  // Hard quota is not retryable, so only the initial physical request runs.
  assert.equal(harness.providerA.state.callCount, 1);
  const final = seen.at(-1);
  assert.equal(final?.provider, "faux-b");
  assert.equal(harness.readStore.snapshot().targets["faux-a/m1"]?.kind, "hard-quota");
  assert.equal(harness.session.model?.id, "worker");
});

test("integration: a successful direct physical turn stays physical", async (t) => {
  const harness = await createFailoverHarness({
    chain: ["faux-a/m1", "faux-b/m2"],
    selectPhysical: "faux-a/m1",
    responses: { a: [fauxAssistantMessage("all good")] },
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
  assert.equal(final?.provider, "faux-a");
  assert.equal(final?.model, "m1");
  assert.equal(harness.session.model?.provider, "faux-a");
  assert.equal(harness.session.model?.id, "m1");
  assert.deepEqual(harness.readStore.snapshot().targets, {});
});

test("integration: a physical model without a mapping is unchanged", async (t) => {
  const harness = await createFailoverHarness({
    chain: ["faux-a/m1", "faux-b/m2"],
    selectPhysical: "faux-a/m1",
    directFallbacks: {},
    responses: {
      a: [transientError(), transientError(), transientError(), transientError()],
      b: [fauxAssistantMessage("never used")],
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
  assert.equal(final?.provider, "faux-a");
  assert.equal(final?.stopReason, "error");
  assert.equal(harness.providerB.state.callCount, 0);
  assert.equal(harness.session.model?.provider, "faux-a");
  assert.equal(harness.session.model?.id, "m1");
  assert.deepEqual(harness.readStore.snapshot().targets, {});
});

test("integration: a manual selection after the failure is not overridden", async (t) => {
  const switchAway: ExtensionFactory = (pi) => {
    pi.on("agent_before_settle", async (event, ctx) => {
      if (event.outcome !== "error") return;
      const other = ctx.modelRegistry.find("faux-b", "m2");
      if (other !== undefined) await pi.setModel(other);
    });
  };

  const harness = await createFailoverHarness({
    chain: ["faux-a/m1", "faux-b/m2"],
    selectPhysical: "faux-a/m1",
    responses: {
      a: [transientError(), transientError(), transientError(), transientError()],
      b: [fauxAssistantMessage("never used")],
    },
    extraFactoriesBefore: [switchAway],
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
  assert.equal(final?.provider, "faux-a");
  assert.equal(final?.stopReason, "error");
  assert.equal(harness.providerB.state.callCount, 0);
  assert.equal(harness.session.model?.provider, "faux-b");
  assert.equal(harness.session.model?.id, "m2");
  assert.deepEqual(harness.readStore.snapshot().targets, {});
});

test("integration: a direct physical failure with all targets failing is bounded", async (t) => {
  const counter = makeCounter();
  const harness = await createFailoverHarness({
    chain: ["faux-a/m1", "faux-b/m2"],
    selectPhysical: "faux-a/m1",
    responses: {
      a: [transientError(), transientError(), transientError(), transientError()],
      b: [hardQuotaError()],
    },
    extraFactories: [counter.factory],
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
  assert.equal(final?.stopReason, "error");
  // Exactly one forced continuation after the physical failure; the virtual chain cap
  // (chain length - 1) then stops the follow-up failure from continuing again.
  assert.equal(counter.log.agentStarts, 5);
  assert.equal(harness.providerA.state.callCount, 4);
  assert.equal(harness.providerB.state.callCount, 1);
  assert.equal(harness.readStore.snapshot().targets["faux-a/m1"]?.kind, "transient");
  assert.equal(harness.readStore.snapshot().targets["faux-b/m2"]?.kind, "hard-quota");
});

test("integration: direct physical failover does not replay an executed tool", async (t) => {
  let bMessages: ReadonlyArray<{ role: string }> = [];
  let toolExecutions = 0;
  const harness = await createFailoverHarness({
    chain: ["faux-a/m1", "faux-b/m2"],
    selectPhysical: "faux-a/m1",
    tools: ["read"],
    responses: {
      a: [
        fauxAssistantMessage([fauxToolCall("read", { path: "missing.txt" })], {
          stopReason: "toolUse",
        }),
        transientError(),
        transientError(),
        transientError(),
        transientError(),
      ],
      b: [
        (context) => {
          bMessages = context.messages;
          return fauxAssistantMessage("done after the tool");
        },
      ],
    },
  });
  t.after(() => harness.dispose());

  harness.session.subscribe((event) => {
    if (event.type === "tool_execution_start") toolExecutions++;
  });

  await harness.session.prompt("hello");

  assert.equal(toolExecutions, 1, "the tool executes exactly once");
  assert.equal(
    bMessages.filter((message) => message.role === "toolResult").length,
    1,
    "the backup request keeps one tool result",
  );
  assert.equal(
    bMessages.filter((message) => message.role === "user").length,
    1,
    "the user prompt is not replayed",
  );
});
