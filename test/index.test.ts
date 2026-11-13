import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import roleFailover from "../src/index.ts";

type Handler = (event: unknown, ctx: unknown) => unknown;

/** Minimal stand-in for the Pi extension API; `omit` drops methods an older or newer Pi may lack. */
function fakePi(omit: string[] = []) {
  const handlers = new Map<string, Handler[]>();
  const calls: string[] = [];
  const commands = new Map<string, (args: string, ctx: unknown) => Promise<void>>();
  const api: Record<string, unknown> = {
    on(event: string, handler: Handler) {
      calls.push(`on:${event}`);
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
    registerVirtualModel(model: { provider: string; id: string }) {
      calls.push(`registerVirtualModel:${model.provider}/${model.id}`);
    },
    registerCommand(name: string, options: { handler: (args: string, ctx: unknown) => Promise<void> }) {
      calls.push(`registerCommand:${name}`);
      commands.set(name, options.handler);
    },
    async setModel() {
      return true;
    },
  };
  for (const name of omit) delete api[name];
  return { api: api as unknown as ExtensionAPI, handlers, calls, commands };
}

function fakeCtx() {
  const notifications: Array<{ message: string; type: string }> = [];
  return {
    notifications,
    ctx: {
      hasUI: true,
      ui: {
        notify(message: string, type: string) {
          notifications.push({ message, type });
        },
      },
    },
  };
}

function withConfig(
  roles: Record<string, string[]>,
  run: (dir: string) => void,
  extra: Record<string, unknown> = {},
): void {
  const dir = mkdtempSync(join(tmpdir(), "role-failover-index-"));
  const saved = {
    config: process.env.PI_ROLE_FAILOVER_CONFIG,
    state: process.env.PI_ROLE_FAILOVER_STATE_DIR,
  };
  const configPath = join(dir, "role-failover.json");
  writeFileSync(configPath, JSON.stringify({ roles, ...extra }), "utf8");
  process.env.PI_ROLE_FAILOVER_CONFIG = configPath;
  process.env.PI_ROLE_FAILOVER_STATE_DIR = dir;
  try {
    run(dir);
  } finally {
    if (saved.config === undefined) delete process.env.PI_ROLE_FAILOVER_CONFIG;
    else process.env.PI_ROLE_FAILOVER_CONFIG = saved.config;
    if (saved.state === undefined) delete process.env.PI_ROLE_FAILOVER_STATE_DIR;
    else process.env.PI_ROLE_FAILOVER_STATE_DIR = saved.state;
    rmSync(dir, { recursive: true, force: true });
  }
}

test("index: a Pi without registerVirtualModel disables the extension with a clear warning", () => {
  withConfig({ coder: ["a/one", "b/two"] }, () => {
    const pi = fakePi(["registerVirtualModel"]);
    assert.doesNotThrow(() => roleFailover(pi.api));

    assert.deepEqual(pi.calls, ["on:session_start"]);
    const { ctx, notifications } = fakeCtx();
    for (const handler of pi.handlers.get("session_start") ?? []) handler({}, ctx);
    assert.deepEqual(notifications, [
      {
        message:
          "role-failover disabled: this Pi does not expose pi.registerVirtualModel " +
          "(requires @earendil-works/pi-coding-agent >=1.1.0 <2)",
        type: "warning",
      },
    ]);
  });
});

test("index: the warning names every missing API method", () => {
  withConfig({ coder: ["a/one", "b/two"] }, () => {
    const pi = fakePi(["registerVirtualModel", "setModel"]);
    roleFailover(pi.api);
    const { ctx, notifications } = fakeCtx();
    for (const handler of pi.handlers.get("session_start") ?? []) handler({}, ctx);
    assert.equal(
      notifications[0]?.message,
      "role-failover disabled: this Pi does not expose pi.registerVirtualModel, pi.setModel " +
        "(requires @earendil-works/pi-coding-agent >=1.1.0 <2)",
    );
  });
});

test("index: a Pi without pi.on still loads without throwing", () => {
  withConfig({ coder: ["a/one", "b/two"] }, () => {
    const pi = fakePi(["on"]);
    const original = console.error;
    const errors: string[] = [];
    console.error = (message: string) => {
      errors.push(message);
    };
    try {
      assert.doesNotThrow(() => roleFailover(pi.api));
    } finally {
      console.error = original;
    }
    assert.deepEqual(pi.calls, []);
    assert.deepEqual(errors, [
      "role-failover disabled: this Pi does not expose pi.on " +
        "(requires @earendil-works/pi-coding-agent >=1.1.0 <2)",
    ]);
  });
});

test("index: a complete Pi API registers the role model, handlers, and commands", () => {
  withConfig({ coder: ["a/one", "b/two"] }, () => {
    const pi = fakePi();
    roleFailover(pi.api);
    assert.ok(pi.calls.includes("registerVirtualModel:failover/coder"));
    assert.ok(pi.calls.includes("on:agent_before_settle"));
    assert.ok(pi.calls.includes("registerCommand:failover-status"));
    assert.ok(pi.calls.includes("registerCommand:failover-reset"));
  });
});

test("index: message_end records spend for a priced model selected directly", () => {
  withConfig(
    { coder: ["nan/flash", "b/two"] },
    (dir) => {
      const pi = fakePi();
      roleFailover(pi.api);
      const event = {
        message: {
          role: "assistant",
          provider: "nan",
          model: "flash",
          stopReason: "stop",
          usage: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 },
        },
      };
      // A direct physical selection: the session model is not a failover role.
      for (const handler of pi.handlers.get("message_end") ?? []) {
        handler(event, { model: { provider: "nan", id: "flash" } });
      }
      const files = readdirSync(dir).filter((name) => name.startsWith("budget-"));
      assert.equal(files.length, 1);
      const lines = readFileSync(join(dir, files[0]!), "utf8").trim().split("\n");
      assert.equal(lines.length, 1);
      assert.deepEqual(
        { key: JSON.parse(lines[0]!).key, credits: JSON.parse(lines[0]!).credits },
        { key: "nan/flash", credits: 10.5 },
      );
    },
    { budget: { credits: 7000, prices: { "nan/flash": { input: 10.5, cached: 0.21, output: 42 } } } },
  );
});

async function withConfigAsync(config: Record<string, unknown>, run: (dir: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "role-failover-index-"));
  const saved = {
    config: process.env.PI_ROLE_FAILOVER_CONFIG,
    state: process.env.PI_ROLE_FAILOVER_STATE_DIR,
  };
  const configPath = join(dir, "role-failover.json");
  writeFileSync(configPath, JSON.stringify(config), "utf8");
  process.env.PI_ROLE_FAILOVER_CONFIG = configPath;
  process.env.PI_ROLE_FAILOVER_STATE_DIR = dir;
  try {
    await run(dir);
  } finally {
    if (saved.config === undefined) delete process.env.PI_ROLE_FAILOVER_CONFIG;
    else process.env.PI_ROLE_FAILOVER_CONFIG = saved.config;
    if (saved.state === undefined) delete process.env.PI_ROLE_FAILOVER_STATE_DIR;
    else process.env.PI_ROLE_FAILOVER_STATE_DIR = saved.state;
    rmSync(dir, { recursive: true, force: true });
  }
}

test("index: /failover-credits shows this PC's remaining credits and rejects bad input", async () => {
  await withConfigAsync(
    {
      roles: { coder: ["nan/flash", "b/two"] },
      budget: { credits: 7000, prices: { "nan/flash": { input: 10.5, cached: 0.21, output: 42 } } },
    },
    async () => {
      const pi = fakePi();
      roleFailover(pi.api);
      for (const handler of pi.handlers.get("message_end") ?? []) {
        handler(
          {
            message: {
              role: "assistant",
              provider: "nan",
              model: "flash",
              stopReason: "stop",
              usage: { input: 0, output: 1_000_000, cacheRead: 0, cacheWrite: 0 },
            },
          },
          { model: { provider: "nan", id: "flash" } },
        );
      }
      const command = pi.commands.get("failover-credits");
      assert.ok(command !== undefined, "failover-credits is registered");
      const { ctx, notifications } = fakeCtx();
      await command("", ctx);
      await command("sync nope", ctx);
      assert.match(notifications[0]!.message, /^credits: ~6958 of 7000 left \(local only\) · day \d+\/28 · /);
      assert.equal(notifications[1]!.message, "usage: /failover-credits sync <remaining credits>");
    },
  );
});
