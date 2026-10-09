import type {
  AgentBeforeSettleEventResult,
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";

import { classifyFailure } from "./classify.ts";
import type { CooldownStore } from "./cooldown.ts";
import { parseTarget, type FailoverConfig, type Target } from "./config.ts";
import { FAILOVER_PROVIDER, targetKey } from "./router.ts";

/** Best-effort UI feedback; skipped when no dialog-capable UI (headless). */
function notify(
  ctx: ExtensionContext,
  message: string,
  type: "info" | "warning" | "error" = "info",
): void {
  if (!ctx.hasUI) return;
  ctx.ui.notify(message, type);
}

function hasUsableTarget(
  chain: readonly string[],
  ctx: ExtensionContext,
  store: CooldownStore,
  excludeKey?: string,
): boolean {
  for (const raw of chain) {
    const target: Target | undefined = parseTarget(raw);
    if (target === undefined) continue;
    const key = targetKey(target);
    if (excludeKey !== undefined && key === excludeKey) continue;
    const model = ctx.modelRegistry.find(target.provider, target.model);
    if (model === undefined) continue;
    if (!ctx.modelRegistry.hasConfiguredAuth(model)) continue;
    if (store.isCooling(key)) continue;
    return true;
  }
  return false;
}

/**
 * Handle hard-quota and direct physical failures that Pi does not recover on its own.
 *
 * Virtual path: when a `failover/<role>` request ends with an error, the failing physical target is
 * cooled and the runtime is asked for one more provider request so the router can pick the next
 * target. To avoid an endless settle/continue loop, at most `chain.length - 1` forced continuations
 * are allowed per agent run.
 *
 * Direct path: when a physically selected model fails and `directFallbacks` maps it to a role, the
 * handler cools the failed physical target, switches the session to `failover/<role>` with
 * `pi.setModel`, and requests one continuation with the same boundary `context_edit`. The router
 * then skips the cooled source and picks the next available chain target. The switch only happens
 * when the selection still matches the failed response, an alternative target is credentialed and
 * not cooling, and the failed assistant entry can be omitted. Both paths share the same forced
 * continuation budget.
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

  pi.on("agent_before_settle", async (event, ctx) => {
    if (event.outcome !== "error") return;

    const selected = ctx.model;
    if (selected === undefined) return;

    const lastAssistant = event.context.contextMessages.findLast(
      (message) => message.role === "assistant",
    );
    if (lastAssistant === undefined || lastAssistant.role !== "assistant") return;

    const kind = classifyFailure(lastAssistant.errorMessage, lastAssistant.stopReason);
    if (kind !== "hard-quota" && kind !== "transient") return;

    const failedEntry = event.context.contextEntries.findLast((entry) =>
      entry.messages.includes(lastAssistant),
    );

    const continueResult: AgentBeforeSettleEventResult = { continue: true };
    if (failedEntry !== undefined) {
      continueResult.entries = [
        {
          type: "context_edit",
          targetId: failedEntry.sourceEntry.id,
          replacement: null,
        },
      ];
    }

    if (selected.provider === FAILOVER_PROVIDER) {
      const chain = config.roles[selected.id];
      if (chain === undefined) return;

      store.markFailed(
        `${lastAssistant.provider}/${lastAssistant.model}`,
        kind,
        lastAssistant.errorMessage ?? "",
      );

      if (forced >= chain.length - 1) return;
      if (!hasUsableTarget(chain, ctx, store)) return;

      forced++;
      continuing = true;
      return continueResult;
    }

    // Direct physical selection: only fail over when the user has not changed selection.
    const failedKey = `${lastAssistant.provider}/${lastAssistant.model}`;
    if (selected.provider !== lastAssistant.provider || selected.id !== lastAssistant.model) {
      return;
    }
    const role = config.directFallbacks[failedKey];
    if (role === undefined) return;
    const chain = config.roles[role];
    if (chain === undefined) return;
    if (forced >= chain.length - 1) return;
    if (!hasUsableTarget(chain, ctx, store, failedKey)) return;
    if (failedEntry === undefined) return;

    const virtualModel = ctx.modelRegistry.find(FAILOVER_PROVIDER, role);
    if (virtualModel === undefined) return;
    const switched = await pi.setModel(virtualModel);
    if (!switched) return;

    store.markFailed(failedKey, kind, lastAssistant.errorMessage ?? "");
    forced++;
    continuing = true;
    notify(ctx, `role-failover: ${failedKey} failed; switched to failover/${role}`, "warning");
    return continueResult;
  });
}
