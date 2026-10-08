import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { agentDir } from "./config.ts";

export type CooldownKind = "transient" | "hard-quota";

export interface CooldownEntry {
  until: number;
  failures: number;
  kind: CooldownKind;
  lastError: string;
}

export interface CooldownState {
  version: 1;
  targets: Record<string, CooldownEntry>;
}

export interface CooldownStoreOptions {
  /** First backoff step in ms. Defaults to 5 minutes. */
  baseMs?: number;
  /** Maximum backoff in ms. Defaults to 1 hour. */
  capMs?: number;
  /** Injectable clock; defaults to `Date.now`. */
  now?: () => number;
  /** Directory holding `cooldown.json`. */
  dir?: string;
  /** Explicit state file path; wins over `dir` and the environment. */
  path?: string;
}

export interface CooldownStore {
  readonly path: string;
  markFailed(target: string, kind: CooldownKind, error: string): void;
  markSucceeded(target: string): void;
  isCooling(target: string): boolean;
  cooldownUntil(target: string): number | undefined;
  snapshot(): CooldownState;
  reset(): void;
}

const DEFAULT_BASE_MS = 300_000;
const DEFAULT_CAP_MS = 3_600_000;
const MAX_ERROR_CHARS = 200;
const STATE_FILE = "cooldown.json";

/** Shared state directory under the Pi agent dir. */
export function defaultStateDir(): string {
  return join(agentDir(), "state", "role-failover");
}

function resolveStateFile(options: CooldownStoreOptions): string {
  if (options.path !== undefined && options.path.length > 0) return options.path;
  if (options.dir !== undefined && options.dir.length > 0) {
    return join(options.dir, STATE_FILE);
  }
  const envDir = process.env.PI_ROLE_FAILOVER_STATE_DIR;
  if (envDir !== undefined && envDir.length > 0) {
    return join(envDir, STATE_FILE);
  }
  return join(defaultStateDir(), STATE_FILE);
}

function emptyState(): CooldownState {
  return { version: 1, targets: {} };
}

function sanitizeEntry(value: unknown): CooldownEntry | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const entry = value as Record<string, unknown>;
  if (typeof entry.until !== "number" || typeof entry.failures !== "number") return undefined;

  let kind: CooldownKind;
  if (entry.kind === "hard-quota") kind = "hard-quota";
  else if (entry.kind === "transient") kind = "transient";
  else return undefined;

  return {
    until: entry.until,
    failures: entry.failures,
    kind,
    lastError: typeof entry.lastError === "string" ? entry.lastError : "",
  };
}

/**
 * Read the shared state file. Missing, unreadable, or corrupt files are treated
 * as empty and never throw.
 */
function readState(file: string): CooldownState {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return emptyState();
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return emptyState();
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return emptyState();
  }

  const targetsRaw = (parsed as Record<string, unknown>).targets;
  if (targetsRaw === null || typeof targetsRaw !== "object" || Array.isArray(targetsRaw)) {
    return emptyState();
  }

  const targets: Record<string, CooldownEntry> = {};
  for (const [key, value] of Object.entries(targetsRaw as Record<string, unknown>)) {
    const entry = sanitizeEntry(value);
    if (entry !== undefined) targets[key] = entry;
  }

  return { version: 1, targets };
}

/** Atomically replace the state file so concurrent readers never see a partial write. */
function writeState(file: string, state: CooldownState): void {
  try {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    renameSync(tmp, file);
  } catch {
    // Cooldown is best-effort; a read-only or full disk must not break the agent.
  }
}

/** Backoff for the next failure: min(capMs, baseMs * 2^(failures-1)). */
function backoffMs(failures: number, baseMs: number, capMs: number): number {
  const exponent = Math.max(0, failures - 1);
  const delay = baseMs * 2 ** exponent;
  return Math.min(capMs, Number.isSafeInteger(delay) ? delay : capMs);
}

export function createCooldownStore(options: CooldownStoreOptions = {}): CooldownStore {
  const file = resolveStateFile(options);
  const baseMs = options.baseMs ?? DEFAULT_BASE_MS;
  const capMs = options.capMs ?? DEFAULT_CAP_MS;
  const now = options.now ?? Date.now;

  return {
    path: file,

    markFailed(target: string, kind: CooldownKind, error: string): void {
      const state = readState(file);
      const previous = state.targets[target];
      const failures = (previous?.failures ?? 0) + 1;
      const delay = kind === "hard-quota" ? capMs : backoffMs(failures, baseMs, capMs);

      state.targets[target] = {
        until: now() + delay,
        failures,
        kind,
        lastError: error.slice(0, MAX_ERROR_CHARS),
      };
      writeState(file, state);
    },

    markSucceeded(target: string): void {
      const state = readState(file);
      if (state.targets[target] === undefined) return;
      delete state.targets[target];
      writeState(file, state);
    },

    isCooling(target: string): boolean {
      const entry = readState(file).targets[target];
      return entry !== undefined && entry.until > now();
    },

    cooldownUntil(target: string): number | undefined {
      return readState(file).targets[target]?.until;
    },

    snapshot(): CooldownState {
      return readState(file);
    },

    reset(): void {
      writeState(file, emptyState());
    },
  };
}
