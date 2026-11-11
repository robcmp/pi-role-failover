import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type ThinkingLevel =
  | "off"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max";

const THINKING_LEVELS: readonly string[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

/** Role names are lowercase alphanumeric with interior dashes. */
const ROLE_NAME_RE = /^[a-z0-9][a-z0-9-]*$/;

/** Provider id of the virtual failover models. */
export const FAILOVER_PROVIDER = "failover";

export const COOLDOWN_DEFAULTS = {
  baseMs: 300_000,
  capMs: 3_600_000,
} as const;

export interface CooldownConfig {
  baseMs: number;
  capMs: number;
}

/** Credits per 1M tokens of each type for one physical model. */
export interface ModelPrice {
  input: number;
  cached: number;
  output: number;
  /** Defaults to `input` when omitted. */
  cacheWrite?: number;
  /** Paused first, once spending reaches `softPercent` of the allowance. */
  premium?: boolean;
}

export interface BudgetConfig {
  /** Credits available per period. */
  credits: number;
  /** Local day of the month the credits renew (1-28). */
  renewDay: number;
  /** Days the credits must last; the allowance grows by `credits / paceDays` per day. */
  paceDays: number;
  /** Percentage of the allowance at which premium targets pause. */
  softPercent: number;
  /** Physical `provider/model` -> price. Unpriced targets are free and never paced. */
  prices: Record<string, ModelPrice>;
  /** Optional account-wide usage source; absent means only this machine's ledger counts. */
  remote?: RemoteUsageConfig;
}

export interface RemoteUsageConfig {
  /** Pi provider whose API key reads the usage, and the prefix of remote model ids in `prices`. */
  provider: string;
  /** HTTPS usage endpoint returning `totals.by_model[]`. */
  url: string;
  refreshMinutes: number;
  /** Cached share of prompt tokens used when no local response shows one (0-1). */
  cachedRatio: number;
}

export const REMOTE_DEFAULTS = {
  provider: "nan",
  url: "https://api.nan.builders/v1/usage",
  refreshMinutes: 5,
  cachedRatio: 0,
} as const;

export const BUDGET_DEFAULTS = {
  renewDay: 1,
  paceDays: 28,
  softPercent: 80,
} as const;

export interface FailoverConfig {
  cooldown: CooldownConfig;
  roles: Record<string, string[]>;
  /** Physical `provider/model` -> existing role name, for direct selections. */
  directFallbacks: Record<string, string>;
  /** Optional credit pacing; absent means no target is ever paused for spend. */
  budget?: BudgetConfig;
}

export interface ParsedConfig {
  config: FailoverConfig;
  warnings: string[];
}

export interface Target {
  provider: string;
  model: string;
  thinking: ThinkingLevel | undefined;
  raw: string;
}

/** Pi agent directory: `PI_CODING_AGENT_DIR` or `~/.pi/agent`. */
export function agentDir(): string {
  const override = process.env.PI_CODING_AGENT_DIR;
  return override !== undefined && override.length > 0
    ? override
    : join(homedir(), ".pi", "agent");
}

/** Default config path, overridable with `PI_ROLE_FAILOVER_CONFIG`. */
export function defaultConfigPath(): string {
  const override = process.env.PI_ROLE_FAILOVER_CONFIG;
  if (override !== undefined && override.length > 0) return override;
  return join(agentDir(), "role-failover.json");
}

/**
 * Parse `provider/model[:thinking]`.
 *
 * The provider is everything before the first `/`; the model keeps any further
 * slashes (for example `openrouter/anthropic/claude-sonnet-4.5`). A trailing
 * `:level` is only treated as a thinking level when `level` is a known level,
 * so model ids that legitimately contain a colon survive.
 */
export function parseTarget(raw: string): Target | undefined {
  const slash = raw.indexOf("/");
  if (slash <= 0) return undefined;

  const provider = raw.slice(0, slash);
  const rest = raw.slice(slash + 1);
  if (rest.length === 0) return undefined;

  let model = rest;
  let thinking: ThinkingLevel | undefined;

  const colon = rest.lastIndexOf(":");
  if (colon > 0) {
    const suffix = rest.slice(colon + 1);
    if (THINKING_LEVELS.includes(suffix)) {
      model = rest.slice(0, colon);
      thinking = suffix as ThinkingLevel;
    }
  }

  if (model.length === 0) return undefined;
  return { provider, model, thinking, raw };
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function resolveCooldown(raw: unknown, warnings: string[]): CooldownConfig {
  const cooldown: CooldownConfig = { ...COOLDOWN_DEFAULTS };
  if (raw === undefined || raw === null) return cooldown;

  if (typeof raw !== "object" || Array.isArray(raw)) {
    warnings.push("cooldown must be an object; using defaults");
    return cooldown;
  }

  const value = raw as Record<string, unknown>;

  if (value.baseMs !== undefined) {
    if (isPositiveInteger(value.baseMs)) cooldown.baseMs = value.baseMs;
    else
      warnings.push(
        `cooldown.baseMs must be a positive integer; using default ${COOLDOWN_DEFAULTS.baseMs}`,
      );
  }

  if (value.capMs !== undefined) {
    if (isPositiveInteger(value.capMs)) cooldown.capMs = value.capMs;
    else
      warnings.push(
        `cooldown.capMs must be a positive integer; using default ${COOLDOWN_DEFAULTS.capMs}`,
      );
  }

  return cooldown;
}

function resolveRoles(raw: unknown, warnings: string[]): Record<string, string[]> {
  const roles: Record<string, string[]> = {};
  if (raw === undefined) return roles;

  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    warnings.push("roles must be an object mapping role names to chains; ignoring");
    return roles;
  }

  for (const [role, chain] of Object.entries(raw as Record<string, unknown>)) {
    if (!ROLE_NAME_RE.test(role)) {
      warnings.push(`invalid role name "${role}"; dropping`);
      continue;
    }

    if (!Array.isArray(chain)) {
      warnings.push(`role "${role}" must be an array of targets; dropping`);
      continue;
    }

    const targets: string[] = [];
    const seen = new Set<string>();

    for (const entry of chain) {
      if (typeof entry !== "string") {
        warnings.push(`role "${role}": non-string target dropped`);
        continue;
      }

      const target = entry.trim();
      if (target.length === 0 || parseTarget(target) === undefined) {
        warnings.push(`role "${role}": malformed target "${entry}" dropped`);
        continue;
      }

      if (seen.has(target)) {
        warnings.push(`role "${role}": duplicate target "${target}" dropped`);
        continue;
      }

      seen.add(target);
      targets.push(target);
    }

    if (targets.length === 0) {
      warnings.push(`role "${role}" has an empty chain; dropping`);
      continue;
    }

    roles[role] = targets;
  }

  return roles;
}

function resolveDirectFallbacks(
  raw: unknown,
  roles: Record<string, string[]>,
  warnings: string[],
): Record<string, string> {
  const directFallbacks: Record<string, string> = {};
  if (raw === undefined) return directFallbacks;

  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    warnings.push("directFallbacks must be an object mapping provider/model to a role; ignoring");
    return directFallbacks;
  }

  for (const [key, role] of Object.entries(raw as Record<string, unknown>)) {
    const source = parseTarget(key);
    if (source === undefined) {
      warnings.push(`directFallbacks: invalid physical model key "${key}"; dropping`);
      continue;
    }
    if (source.thinking !== undefined) {
      warnings.push(`directFallbacks: key "${key}" must not include a thinking suffix; dropping`);
      continue;
    }
    if (source.provider === FAILOVER_PROVIDER) {
      warnings.push(`directFallbacks: key "${key}" must not use the failover provider; dropping`);
      continue;
    }
    if (typeof role !== "string" || !ROLE_NAME_RE.test(role)) {
      warnings.push(`directFallbacks: key "${key}" must map to a role name; dropping`);
      continue;
    }
    const chain = roles[role];
    if (chain === undefined) {
      warnings.push(`directFallbacks: key "${key}" references unknown role "${role}"; dropping`);
      continue;
    }
    const chainIncludesSource = chain.some((entry) => {
      const target = parseTarget(entry);
      return (
        target !== undefined &&
        target.provider === source.provider &&
        target.model === source.model
      );
    });
    if (!chainIncludesSource) {
      warnings.push(
        `directFallbacks: role "${role}" chain does not include "${key}"; dropping`,
      );
      continue;
    }
    directFallbacks[key] = role;
  }

  return directFallbacks;
}

function isNonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function boundedInteger(
  value: unknown,
  name: string,
  min: number,
  max: number,
  fallback: number,
  warnings: string[],
): number {
  if (value === undefined) return fallback;
  if (typeof value === "number" && Number.isInteger(value) && value >= min && value <= max) {
    return value;
  }
  warnings.push(`budget.${name} must be an integer from ${min} to ${max}; using default ${fallback}`);
  return fallback;
}

function resolvePrices(raw: unknown, warnings: string[]): Record<string, ModelPrice> {
  const prices: Record<string, ModelPrice> = {};
  if (raw === undefined) return prices;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    warnings.push("budget.prices must be an object mapping provider/model to prices; ignoring");
    return prices;
  }

  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const target = parseTarget(key);
    if (target === undefined || target.thinking !== undefined || target.provider === FAILOVER_PROVIDER) {
      warnings.push(
        `budget.prices: key "${key}" must be a physical provider/model without thinking; dropping`,
      );
      continue;
    }
    const price = value as Record<string, unknown> | null;
    if (
      price === null ||
      typeof price !== "object" ||
      !isNonNegative(price.input) ||
      !isNonNegative(price.cached) ||
      !isNonNegative(price.output) ||
      (price.cacheWrite !== undefined && !isNonNegative(price.cacheWrite))
    ) {
      warnings.push(`budget.prices: "${key}" needs non-negative input, cached and output credits; dropping`);
      continue;
    }
    const entry: ModelPrice = { input: price.input, cached: price.cached, output: price.output };
    if (price.cacheWrite !== undefined) entry.cacheWrite = price.cacheWrite as number;
    if (price.premium === true) entry.premium = true;
    prices[key] = entry;
  }
  return prices;
}

function resolveRemote(raw: unknown, warnings: string[]): RemoteUsageConfig | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    warnings.push("budget.remote must be an object; remote usage disabled");
    return undefined;
  }
  const value = raw as Record<string, unknown>;
  const remote: RemoteUsageConfig = { ...REMOTE_DEFAULTS };

  if (value.url !== undefined) {
    let valid = false;
    if (typeof value.url === "string") {
      try {
        valid = new URL(value.url).protocol === "https:";
      } catch {
        valid = false;
      }
    }
    if (!valid) {
      warnings.push("budget.remote.url must be an https URL; remote usage disabled");
      return undefined;
    }
    remote.url = value.url as string;
  }

  if (value.provider !== undefined) {
    if (typeof value.provider === "string" && /^[A-Za-z0-9._-]+$/.test(value.provider)) {
      remote.provider = value.provider;
    } else {
      warnings.push(`budget.remote.provider must be a provider id; using default ${REMOTE_DEFAULTS.provider}`);
    }
  }

  if (value.refreshMinutes !== undefined) {
    if (isPositiveInteger(value.refreshMinutes)) remote.refreshMinutes = value.refreshMinutes;
    else
      warnings.push(
        `budget.remote.refreshMinutes must be a positive integer; using default ${REMOTE_DEFAULTS.refreshMinutes}`,
      );
  }

  if (value.cachedRatio !== undefined) {
    if (isNonNegative(value.cachedRatio) && value.cachedRatio <= 1) remote.cachedRatio = value.cachedRatio;
    else
      warnings.push(
        `budget.remote.cachedRatio must be a number from 0 to 1; using default ${REMOTE_DEFAULTS.cachedRatio}`,
      );
  }

  return remote;
}

function resolveBudget(raw: unknown, warnings: string[]): BudgetConfig | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    warnings.push("budget must be an object; budget disabled");
    return undefined;
  }
  const value = raw as Record<string, unknown>;
  if (typeof value.credits !== "number" || !Number.isFinite(value.credits) || value.credits <= 0) {
    warnings.push("budget.credits must be a positive number; budget disabled");
    return undefined;
  }
  const budget: BudgetConfig = {
    credits: value.credits,
    renewDay: boundedInteger(value.renewDay, "renewDay", 1, 28, BUDGET_DEFAULTS.renewDay, warnings),
    paceDays: boundedInteger(value.paceDays, "paceDays", 1, 31, BUDGET_DEFAULTS.paceDays, warnings),
    softPercent: boundedInteger(
      value.softPercent,
      "softPercent",
      1,
      99,
      BUDGET_DEFAULTS.softPercent,
      warnings,
    ),
    prices: resolvePrices(value.prices, warnings),
  };
  const remote = resolveRemote(value.remote, warnings);
  if (remote !== undefined) budget.remote = remote;
  return budget;
}

/**
 * Pure config parser. Never throws; malformed entries are dropped and reported
 * through `warnings`.
 */
export function parseConfig(raw: unknown): ParsedConfig {
  const warnings: string[] = [];

  if (raw === null || raw === undefined || typeof raw !== "object" || Array.isArray(raw)) {
    warnings.push("config must be a JSON object; using defaults");
    return { config: { cooldown: { ...COOLDOWN_DEFAULTS }, roles: {}, directFallbacks: {} }, warnings };
  }

  const root = raw as Record<string, unknown>;
  const roles = resolveRoles(root.roles, warnings);
  const config: FailoverConfig = {
    cooldown: resolveCooldown(root.cooldown, warnings),
    roles,
    directFallbacks: resolveDirectFallbacks(root.directFallbacks, roles, warnings),
  };
  const budget = resolveBudget(root.budget, warnings);
  if (budget !== undefined) config.budget = budget;
  return { config, warnings };
}

/**
 * Read and parse the config file. Missing or unreadable files and invalid JSON
 * yield empty roles plus a warning instead of throwing.
 */
export function loadConfig(path: string = defaultConfigPath()): ParsedConfig {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return {
      config: { cooldown: { ...COOLDOWN_DEFAULTS }, roles: {}, directFallbacks: {} },
      warnings: [`config file missing or unreadable: ${path}`],
    };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return {
      config: { cooldown: { ...COOLDOWN_DEFAULTS }, roles: {}, directFallbacks: {} },
      warnings: [`invalid JSON in config file: ${path}`],
    };
  }

  return parseConfig(raw);
}
