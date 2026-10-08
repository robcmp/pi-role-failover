import { test } from "node:test";
import assert from "node:assert/strict";

import {
  fauxAssistantMessage,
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
