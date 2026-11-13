import type {
  ExtensionAPI,
  ExtensionContext,
  ModelRoute,
  ModelRouteReason,
} from "@earendil-works/pi-coding-agent";
import type { Api, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";

import { formatBudgetLine, formatBudgetPause, type BudgetGuard } from "./budget.ts";
import { classifyFailure } from "./classify.ts";
import type { CooldownKind, CooldownStore } from "./cooldown.ts";
import {
  FAILOVER_PROVIDER,
  parseTarget,
  type FailoverConfig,
  type Target,
} from "./config.ts";

export { FAILOVER_PROVIDER } from "./config.ts";

/** Thinking levels offered by every `failover/<role>` selection. */
export const FAILOVER_THINKING_LEVELS: readonly ModelThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
];

/**
 * The subset of {@link CooldownStore} the router needs. Tests can pass a plain fake; the real
 * store satisfies it structurally.
 */
export interface RoutingStore {
  markFailed(target: string, kind: CooldownKind, error: string): void;
  isCooling(target: string): boolean;
  cooldownUntil(target: string): number | undefined;
  /** Paused by the credit budget; such targets never serve as a last resort. */
  isBudgetPaused?(target: string): boolean;
}

/** Physical model reference the route request reports for a previous or failed request. */
export interface PhysicalRef {
  provider: string;
  model: string;
  thinkingLevel?: ModelThinkingLevel;
}

export interface FailedRef extends PhysicalRef {
  stopReason?: string;
  errorMessage?: string;
}

export interface ChooseTargetParams {
  /** Raw chain entries, `provider/model[:thinking]`. */
  chain: readonly string[];
  reason: ModelRouteReason;
  previous?: PhysicalRef;
  failed?: FailedRef;
  /** Whether the target exists in the registry with credentials. Cooling is checked separately. */
  isAvailable(target: Target): boolean;
  store: RoutingStore;
  selectedThinking: ModelThinkingLevel;
  /** Role name, used only to make the "no usable target" error actionable. */
  role: string;
}

export interface RoutingDecision {
  /** The chain entry the decision came from (or the failed model on a non-failover retry). */
  raw: string;
  provider: string;
  model: string;
  thinking: ModelThinkingLevel;
}

/** Stable cooldown key for a target; the thinking level never changes which provider is cooling. */
export function targetKey(target: Pick<Target, "provider" | "model">): string {
  return `${target.provider}/${target.model}`;
}

function parseChain(chain: readonly string[]): Target[] {
  const targets: Target[] = [];
  for (const raw of chain) {
    const target = parseTarget(raw);
    if (target !== undefined) targets.push(target);
  }
  return targets;
}

function decide(target: Target, thinking: ModelThinkingLevel): RoutingDecision {
  return {
    raw: target.raw,
    provider: target.provider,
    model: target.model,
    thinking,
  };
}

function explicitOrSelected(target: Target, selectedThinking: ModelThinkingLevel): ModelThinkingLevel {
  return (target.thinking as ModelThinkingLevel | undefined) ?? selectedThinking;
}

/**
 * Choose the physical target for one virtual-model request.
 *
 * A target is usable when it exists in the registry with credentials and is not cooling:
 * - `user` / `direct`: first usable target in chain order.
 * - `continuation`: stay on `previous` while it is in the chain, available, and not cooling so the
 *   prompt cache survives; otherwise the first usable target.
 * - `retry`: classify `failed`. A transient or hard-quota failure cools the failed target and moves
 *   to the next usable target after it (wrapping to earlier targets). A non-failover classification
 *   (for example a context overflow) stays on the failed model.
 *
 * When every credentialed target is cooling, the one whose cooldown ends first wins so the run can
 * still make progress. Budget-paused targets are never that last resort, so spend stays paced.
 * When nothing has credentials, or every credentialed target is budget-paused, this throws an error
 * naming the role.
 */
export function chooseTarget(params: ChooseTargetParams): RoutingDecision {
  const { chain, reason, previous, failed, isAvailable, store, selectedThinking, role } = params;
  const targets = parseChain(chain);
  const isUsable = (target: Target): boolean =>
    isAvailable(target) && !store.isCooling(targetKey(target));

  const soonestToExpire = (): RoutingDecision => {
    const credentialed = targets.filter(isAvailable);
    if (credentialed.length === 0) {
      throw new Error(`No usable model available for role "${role}": no chain target has credentials`);
    }
    const unpaused = credentialed.filter((target) => store.isBudgetPaused?.(targetKey(target)) !== true);
    if (unpaused.length === 0) {
      throw new Error(
        `No usable model available for role "${role}": every credentialed target is paused by the credit budget`,
      );
    }
    let best = unpaused[0]!;
    let bestUntil = store.cooldownUntil(targetKey(best)) ?? 0;
    for (const target of unpaused.slice(1)) {
      const until = store.cooldownUntil(targetKey(target)) ?? 0;
      if (until < bestUntil) {
        best = target;
        bestUntil = until;
      }
    }
    return decide(best, explicitOrSelected(best, selectedThinking));
  };

  if (reason === "retry" && failed !== undefined) {
    const kind = classifyFailure(failed.errorMessage, failed.stopReason);
    const failedKey = `${failed.provider}/${failed.model}`;

    if (kind === "none") {
      return {
        raw: failedKey,
        provider: failed.provider,
        model: failed.model,
        thinking: failed.thinkingLevel ?? selectedThinking,
      };
    }

    const failedTarget = targets.find((target) => targetKey(target) === failedKey);

    store.markFailed(failedKey, kind, failed.errorMessage ?? "");

    const startIndex = failedTarget === undefined ? -1 : targets.indexOf(failedTarget);
    const ordered =
      startIndex < 0
        ? targets
        : [...targets.slice(startIndex + 1), ...targets.slice(0, startIndex)];

    const next = ordered.find(isUsable);
    if (next !== undefined) return decide(next, explicitOrSelected(next, selectedThinking));
    return soonestToExpire();
  }

  if (reason === "continuation" && previous !== undefined) {
    const previousKey = `${previous.provider}/${previous.model}`;
    const previousTarget = targets.find((target) => targetKey(target) === previousKey);
    if (
      previousTarget !== undefined &&
      isAvailable(previousTarget) &&
      !store.isCooling(previousKey)
    ) {
      return decide(previousTarget, previous.thinkingLevel ?? explicitOrSelected(previousTarget, selectedThinking));
    }
  }

  const first = targets.find(isUsable);
  if (first !== undefined) return decide(first, explicitOrSelected(first, selectedThinking));
  return soonestToExpire();
}

export interface RegisterFailoverOptions {
  /**
   * Registry used to read context limits for the first available chain target at registration
   * time. Limits are only known when a session registry is available.
   */
  modelRegistry?: {
    find(provider: string, modelId: string): Model<Api> | undefined;
    hasConfiguredAuth(model: Model<Api>): boolean;
  };
}

function firstChainLimits(
  chain: readonly string[],
  registry: RegisterFailoverOptions["modelRegistry"],
): { contextWindow?: number; maxTokens?: number } {
  if (registry === undefined) return {};
  for (const raw of chain) {
    const target = parseTarget(raw);
    if (target === undefined) continue;
    const model = registry.find(target.provider, target.model);
    if (model === undefined || !registry.hasConfiguredAuth(model)) continue;
    const limits: { contextWindow?: number; maxTokens?: number } = {};
    if (model.contextWindow > 0) limits.contextWindow = model.contextWindow;
    if (model.maxTokens > 0) limits.maxTokens = model.maxTokens;
    return limits;
  }
  return {};
}

/**
 * Register one `failover/<role>` virtual model per configured role. Re-registering is safe and
 * replaces the previous definition, so callers can register once at extension init and again on
 * `session_start` when a model registry is available to read context limits.
 */
export function registerFailoverModels(
  pi: ExtensionAPI,
  config: FailoverConfig,
  store: CooldownStore,
  options: RegisterFailoverOptions = {},
): void {
  for (const [role, chain] of Object.entries(config.roles)) {
    const limits = firstChainLimits(chain, options.modelRegistry);

    pi.registerVirtualModel({
      provider: FAILOVER_PROVIDER,
      id: role,
      name: `Failover ${role}`,
      thinkingLevels: FAILOVER_THINKING_LEVELS,
      ...(limits.contextWindow !== undefined ? { contextWindow: limits.contextWindow } : {}),
      ...(limits.maxTokens !== undefined ? { maxTokens: limits.maxTokens } : {}),
      route(request, ctx: ExtensionContext): ModelRoute {
        const decision = chooseTarget({
          chain,
          reason: request.reason,
          ...(request.previous !== undefined
            ? {
                previous: {
                  provider: request.previous.model.provider,
                  model: request.previous.model.id,
                  ...(request.previous.thinkingLevel !== undefined
                    ? { thinkingLevel: request.previous.thinkingLevel }
                    : {}),
                },
              }
            : {}),
          ...(request.failed !== undefined
            ? {
                failed: {
                  provider: request.failed.model.provider,
                  model: request.failed.model.id,
                  ...(request.failed.thinkingLevel !== undefined
                    ? { thinkingLevel: request.failed.thinkingLevel }
                    : {}),
                  ...(request.failed.message.errorMessage !== undefined
                    ? { errorMessage: request.failed.message.errorMessage }
                    : {}),
                  stopReason: request.failed.message.stopReason,
                },
              }
            : {}),
          isAvailable: (target) => {
            const model = ctx.modelRegistry.find(target.provider, target.model);
            return model !== undefined && ctx.modelRegistry.hasConfiguredAuth(model);
          },
          store,
          selectedThinking: request.thinkingLevel,
          role,
        });

        const model = ctx.modelRegistry.find(decision.provider, decision.model);
        if (model === undefined) {
          throw new Error(
            `failover/${role} resolved to ${decision.provider}/${decision.model}, which is not in the catalog`,
          );
        }
        return { model, thinkingLevel: decision.thinking };
      },
    });
  }
}

/** Format the cooling state of every role for the `/failover-status` command. */
export function formatFailoverStatus(
  config: FailoverConfig,
  store: CooldownStore,
  guard?: BudgetGuard,
): string {
  const lines: string[] = [];
  const roles = Object.entries(config.roles);
  if (roles.length === 0) return "role-failover: no roles configured";
  if (guard !== undefined) lines.push(formatBudgetLine(guard));
  const snapshot = store.snapshot();
  for (const [role, chain] of roles) {
    lines.push(`failover/${role}`);
    for (const raw of chain) {
      const target = parseTarget(raw);
      const key = target !== undefined ? targetKey(target) : raw;
      const budgetPause = guard === undefined ? undefined : formatBudgetPause(guard, key);
      if (budgetPause !== undefined) {
        lines.push(`  - ${raw} [${budgetPause}]`);
      } else if (store.isCooling(key)) {
        const until = store.cooldownUntil(key);
        const entry = snapshot.targets[key];
        lines.push(
          `  - ${raw} [cooling until ${until ?? "?"} (${entry?.kind ?? "?"}, ${entry?.failures ?? 0} failures)]`,
        );
      } else {
        lines.push(`  - ${raw} [ready]`);
      }
    }
  }
  return lines.join("\n");
}
