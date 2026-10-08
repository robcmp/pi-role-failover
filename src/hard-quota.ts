import type {
  AgentBeforeSettleEventResult,
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";

import { classifyFailure } from "./classify.ts";
import type { CooldownKind, CooldownStore } from "./cooldown.ts";
import { parseTarget, type FailoverConfig, type Target } from "./config.ts";
import { FAILOVER_PROVIDER, targetKey } from "./router.ts";

function hasUsableTarget(
  chain: readonly string[],
  ctx: ExtensionContext,
  store: CooldownStore,
): boolean {
  for (const raw of chain) {
    const target: Target | undefined = parseTarget(raw);
    if (target === undefined) continue;
    const model = ctx.modelRegistry.find(target.provider, target.model);
    if (model === undefined) continue;
    if (!ctx.modelRegistry.hasConfiguredAuth(model)) continue;
    if (store.isCooling(targetKey(target))) continue;
    return true;
  }
  return false;
}

/**
 * Handle hard-quota failures that Pi does not retry.
 *
 * When a `failover/<role>` request ends with an error, the failing physical target is cooled and
 * the runtime is asked for one more provider request so the router can pick the next target. To
 * avoid an endless settle/continue loop, at most `chain.length - 1` forced continuations are
 * allowed per agent run.
 *
 * Observed Pi 1.1.0 behavior (integration test): on `agent_before_settle` with outcome `error`,
 * `context.llmMessages` still ends with the failed `assistant` error message, so `canContinue` is
 * `false` and the boundary rejects `{ continue: true }`. The handler therefore appends a
 * `context_edit` that omits the failed assistant entry; that both makes `finalContext.canContinue`
 * true (the projection then ends with the user message) and keeps the failed error message out of
 * the next provider request. Without the edit the continuation is impossible; Pi never drops the
 * failed attempt on the hard-quota path itself (only its retry and overflow paths do).
 *
 * The loop-guard counter resets on `agent_start`. Pi emits `agent_start` for each low-level loop,
 * including the continuation this handler requests, so the reset is skipped while a forced
 * continuation is in flight; otherwise the guard would reset itself on every retry.
 */
export function registerHardQuotaFailover(
  pi: ExtensionAPI,
  config: FailoverConfig,
  store: CooldownStore,
): void {
  let forced = 0;
  let continuing = false;

  pi.on("agent_start", () => {
    if (continuing) {
      continuing = false;
      return;
    }
    forced = 0;
  });

  pi.on("agent_before_settle", (event, ctx) => {
    if (event.outcome !== "error") return;

    const selected = ctx.model;
    if (selected === undefined || selected.provider !== FAILOVER_PROVIDER) return;
    const chain = config.roles[selected.id];
    if (chain === undefined) return;

    const lastAssistant = event.context.contextMessages.findLast(
      (message) => message.role === "assistant",
    );
    if (lastAssistant === undefined || lastAssistant.role !== "assistant") return;

    const kind = classifyFailure(lastAssistant.errorMessage, lastAssistant.stopReason);
    if (kind !== "hard-quota" && kind !== "transient") return;

    const failedKind: CooldownKind = kind;
    store.markFailed(
      `${lastAssistant.provider}/${lastAssistant.model}`,
      failedKind,
      lastAssistant.errorMessage ?? "",
    );

    if (forced >= chain.length - 1) return;
    if (!hasUsableTarget(chain, ctx, store)) return;

    const result: AgentBeforeSettleEventResult = { continue: true };
    const failedEntry = event.context.contextEntries.findLast((entry) =>
      entry.messages.includes(lastAssistant),
    );
    if (failedEntry !== undefined) {
      result.entries = [
        {
          type: "context_edit",
          targetId: failedEntry.sourceEntry.id,
          replacement: null,
        },
      ];
    }

    forced++;
    continuing = true;
    return result;
  });
}
