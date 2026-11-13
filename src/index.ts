import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { createBudgetGuard, creditsCommand, withBudget } from "./budget.ts";
import { createCooldownStore } from "./cooldown.ts";
import { loadConfig } from "./config.ts";
import { registerHardQuotaFailover } from "./hard-quota.ts";
import {
  FAILOVER_PROVIDER,
  formatFailoverStatus,
  registerFailoverModels,
} from "./router.ts";

/** Best-effort UI feedback; skipped when no dialog-capable UI (headless). */
function notify(ctx: ExtensionContext, message: string, type: "info" | "warning" | "error" = "info"): void {
  if (!ctx.hasUI) return;
  ctx.ui.notify(message, type);
}

/** Supported Pi range; kept in sync with `peerDependencies` in package.json. */
const SUPPORTED_PI = "@earendil-works/pi-coding-agent >=1.1.0 <2";

/** Extension API methods this extension calls; a Pi that lacks any of them cannot host it. */
const REQUIRED_API = ["on", "registerVirtualModel", "registerCommand", "setModel"] as const;

function missingApi(pi: ExtensionAPI): string[] {
  // The static type promises every method; the installed Pi decides at runtime, so probe it.
  return REQUIRED_API.filter((name) => typeof pi[name] !== "function");
}

/**
 * Role failover extension entry point.
 *
 * Loads the config once, shares one cooldown store across every role, and registers a
 * `failover/<role>` virtual model plus the hard-quota settle handler.
 */
export default function roleFailover(pi: ExtensionAPI): void {
  const missing = missingApi(pi);
  if (missing.length > 0) {
    const message = `role-failover disabled: this Pi does not expose ${missing
      .map((name) => `pi.${name}`)
      .join(", ")} (requires ${SUPPORTED_PI})`;
    if (typeof pi.on !== "function") {
      console.error(message);
      return;
    }
    pi.on("session_start", (_event, ctx) => notify(ctx, message, "warning"));
    return;
  }

  const { config, warnings } = loadConfig();
  const cooldowns = createCooldownStore({
    baseMs: config.cooldown.baseMs,
    capMs: config.cooldown.capMs,
  });
  // With a budget, paused priced targets read as cooling everywhere the router looks.
  const guard = config.budget === undefined ? undefined : createBudgetGuard({ budget: config.budget });
  const store = guard === undefined ? cooldowns : withBudget(cooldowns, guard);

  // The usage key comes from Pi's own credential resolution; it is never stored or shown.
  const usageKey = (ctx: ExtensionContext) => async (): Promise<string | undefined> => {
    const provider = config.budget?.remote?.provider;
    const registry = ctx.modelRegistry as
      | { getApiKeyForProvider?(provider: string): Promise<string | undefined> }
      | undefined;
    if (provider === undefined || typeof registry?.getApiKeyForProvider !== "function") return undefined;
    return registry.getApiKeyForProvider(provider);
  };

  // Limits are unknown until a session registry exists; register now and refresh on session_start.
  registerFailoverModels(pi, config, store);
  registerHardQuotaFailover(pi, config, store);

  let warningsReported = false;
  pi.on("session_start", (_event, ctx) => {
    registerFailoverModels(pi, config, store, { modelRegistry: ctx.modelRegistry });
    void guard?.refresh(usageKey(ctx));
    if (warningsReported || warnings.length === 0) return;
    warningsReported = true;
    notify(ctx, `role-failover config warnings:\n${warnings.join("\n")}`, "warning");
  });

  // A successful physical response clears any stale cooldown for that target.
  pi.on("message_end", (event, ctx) => {
    const message = event.message;
    if (message.role !== "assistant") return;
    // Spend counts for every priced response, whatever selected the model and however it ended.
    if (guard !== undefined && message.usage !== undefined) {
      guard.record(`${message.provider}/${message.model}`, message.usage);
      // Skipped while the cached account-wide usage is fresher than `refreshMinutes`.
      void guard.refresh(usageKey(ctx));
    }
    if (message.stopReason === "error" || message.stopReason === "aborted") return;
    if (ctx.model?.provider !== FAILOVER_PROVIDER) return;
    store.markSucceeded(`${message.provider}/${message.model}`);
  });

  pi.registerCommand("failover-status", {
    description: "Show each failover role chain and its cooling state",
    handler: async (_args, ctx) => {
      notify(ctx, formatFailoverStatus(config, store, guard));
    },
  });

  pi.registerCommand("failover-credits", {
    description: "Show remaining credits, or `sync <remaining>` to set them from the provider dashboard",
    handler: async (args, ctx) => {
      if (guard === undefined) {
        notify(ctx, "role-failover: no budget configured");
        return;
      }
      notify(ctx, await creditsCommand(guard, args ?? "", () => guard.refresh(usageKey(ctx))));
    },
  });

  pi.registerCommand("failover-reset", {
    description: "Clear all failover cooldowns",
    handler: async (_args, ctx) => {
      store.reset();
      notify(ctx, "role-failover: cooldowns cleared");
    },
  });
}
