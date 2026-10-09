import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  type AgentSession,
  createAgentSession,
  DefaultResourceLoader,
  type ExtensionFactory,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
  type FauxProviderHandle,
  type FauxResponseStep,
  fauxProvider,
} from "@earendil-works/pi-ai";

import roleFailover from "../../src/index.ts";
import { createCooldownStore, type CooldownStore } from "../../src/cooldown.ts";
import { parseTarget, type FailoverConfig } from "../../src/config.ts";

export interface FailoverHarnessOptions {
  /** Ordered chain, for example `["faux-a/m1", "faux-b/m2"]`. */
  chain: string[];
  /** Role name; defaults to `"worker"`. */
  role?: string;
  /** Scripted provider responses. Each stream call consumes one entry. */
  responses?: {
    a?: FauxResponseStep[];
    b?: FauxResponseStep[];
  };
  /** Extra extension factories loaded after the failover extension. */
  extraFactories?: ExtensionFactory[];
  /** Extra extension factories loaded before the failover extension. */
  extraFactoriesBefore?: ExtensionFactory[];
  cooldown?: { baseMs: number; capMs: number };
  /**
   * Select a physical model directly instead of the `failover/<role>` virtual model.
   * Accepts `provider/model[:thinking]`. When `directFallbacks` is omitted, the harness
   * derives the mapping `{ [selectPhysical]: role }` so the physical failure can fail over.
   */
  selectPhysical?: string;
  /** Explicit `directFallbacks` mapping written to the config file. */
  directFallbacks?: Record<string, string>;
  /** Built-in tool names to enable; when omitted the session runs without tools. */
  tools?: string[];
}

export interface FailoverHarness {
  session: AgentSession;
  modelRuntime: ModelRuntime;
  providerA: FauxProviderHandle;
  providerB: FauxProviderHandle;
  /** Second store on the same state file, for assertions. */
  readStore: CooldownStore;
  config: FailoverConfig;
  dir: string;
  dispose(): void;
}

const DEFAULT_COOLDOWN = { baseMs: 60_000, capMs: 3_600_000 };

/**
 * Boot a real AgentSession whose only models are two faux providers and whose selected model is
 * the `failover/<role>` virtual model registered by the extension entry point.
 *
 * `PI_ROLE_FAILOVER_CONFIG` and `PI_ROLE_FAILOVER_STATE_DIR` point at a temp directory so the
 * extension loads a real config and writes cooldown state there.
 */
export async function createFailoverHarness(
  options: FailoverHarnessOptions,
): Promise<FailoverHarness> {
  const role = options.role ?? "worker";
  const dir = mkdtempSync(join(tmpdir(), "role-failover-it-"));
  const configPath = join(dir, "role-failover.json");
  const stateDir = join(dir, "state");
  const cooldown = options.cooldown ?? DEFAULT_COOLDOWN;
  const directFallbacks =
    options.directFallbacks ??
    (options.selectPhysical !== undefined ? { [options.selectPhysical]: role } : undefined);

  const rawConfig: Record<string, unknown> = { cooldown, roles: { [role]: options.chain } };
  if (directFallbacks !== undefined) rawConfig.directFallbacks = directFallbacks;
  writeFileSync(configPath, `${JSON.stringify(rawConfig, null, 2)}\n`, "utf8");

  const previousConfig = process.env.PI_ROLE_FAILOVER_CONFIG;
  const previousStateDir = process.env.PI_ROLE_FAILOVER_STATE_DIR;
  process.env.PI_ROLE_FAILOVER_CONFIG = configPath;
  process.env.PI_ROLE_FAILOVER_STATE_DIR = stateDir;

  const providerA = fauxProvider({
    provider: "faux-a",
    models: [{ id: "m1", name: "Faux A1", contextWindow: 100_000, maxTokens: 4096 }],
  });
  const providerB = fauxProvider({
    provider: "faux-b",
    models: [{ id: "m2", name: "Faux B2", contextWindow: 100_000, maxTokens: 4096 }],
  });
  if (options.responses?.a) providerA.setResponses(options.responses.a);
  if (options.responses?.b) providerB.setResponses(options.responses.b);

  const modelRuntime = await ModelRuntime.create({
    refreshOnCreate: false,
    modelsPath: null,
    authPath: join(dir, "auth.json"),
  });
  modelRuntime.registerNativeProvider(providerA.provider);
  modelRuntime.registerNativeProvider(providerB.provider);
  await modelRuntime.setRuntimeApiKey("faux-a", "faux-key");
  await modelRuntime.setRuntimeApiKey("faux-b", "faux-key");
  // `registerNativeProvider` triggers an async availability pass that can race with credential
  // writes. A synchronous catalog refresh settles both faux providers before the first route.
  await modelRuntime.refresh({ allowNetwork: false });

  const settingsManager = SettingsManager.inMemory({
    retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 },
    compaction: { enabled: false },
  });

  const resourceLoader = new DefaultResourceLoader({
    cwd: dir,
    agentDir: dir,
    settingsManager,
    extensionFactories: [
      ...(options.extraFactoriesBefore ?? []),
      roleFailover,
      ...(options.extraFactories ?? []),
    ],
  });
  await resourceLoader.reload();

  const { session } = await createAgentSession({
    cwd: dir,
    agentDir: dir,
    modelRuntime,
    resourceLoader,
    settingsManager,
    sessionManager: SessionManager.inMemory(dir),
    ...(options.tools !== undefined ? { tools: options.tools } : { noTools: "all" as const }),
  });

  try {
    await session.bindExtensions({});
    let selectedModel;
    if (options.selectPhysical !== undefined) {
      const physical = parseTarget(options.selectPhysical);
      if (physical === undefined) throw new Error(`invalid selectPhysical "${options.selectPhysical}"`);
      selectedModel = modelRuntime.getModel(physical.provider, physical.model);
      if (!selectedModel) {
        throw new Error(`physical model ${options.selectPhysical} was not registered`);
      }
    } else {
      selectedModel = modelRuntime.getModel("failover", role);
      if (!selectedModel) throw new Error(`failover/${role} was not registered`);
    }
    await session.setModel(selectedModel);
  } catch (error) {
    session.dispose();
    rmSync(dir, { recursive: true, force: true });
    restoreEnv(previousConfig, previousStateDir);
    throw error;
  }

  const readStore = createCooldownStore({ dir: stateDir });
  const config: FailoverConfig = {
    cooldown,
    roles: { [role]: options.chain },
    directFallbacks: directFallbacks ?? {},
  };

  return {
    session,
    modelRuntime,
    providerA,
    providerB,
    readStore,
    config,
    dir,
    dispose(): void {
      session.dispose();
      restoreEnv(previousConfig, previousStateDir);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function restoreEnv(previousConfig: string | undefined, previousStateDir: string | undefined): void {
  if (previousConfig === undefined) delete process.env.PI_ROLE_FAILOVER_CONFIG;
  else process.env.PI_ROLE_FAILOVER_CONFIG = previousConfig;
  if (previousStateDir === undefined) delete process.env.PI_ROLE_FAILOVER_STATE_DIR;
  else process.env.PI_ROLE_FAILOVER_STATE_DIR = previousStateDir;
}
