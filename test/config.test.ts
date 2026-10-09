import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  defaultConfigPath,
  loadConfig,
  parseConfig,
  parseTarget,
} from "../src/config.ts";

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "role-failover-config-"));
}

test("parseConfig applies default cooldown and keeps valid chains", () => {
  const { config, warnings } = parseConfig({
    roles: {
      balanced: ["openai/gpt-5.1-codex:high", "anthropic/claude-sonnet-4-5"],
      fast: ["zai/glm-4.6:minimal"],
    },
  });

  assert.deepEqual(config.cooldown, { baseMs: 300000, capMs: 3600000 });
  assert.deepEqual(config.roles, {
    balanced: ["openai/gpt-5.1-codex:high", "anthropic/claude-sonnet-4-5"],
    fast: ["zai/glm-4.6:minimal"],
  });
  assert.deepEqual(config.directFallbacks, {});
  assert.deepEqual(warnings, []);
});

test("parseConfig keeps directFallbacks whose role chain includes the source model", () => {
  const { config, warnings } = parseConfig({
    roles: {
      "std-oa": ["claude-bridge/claude-sonnet-5-5:medium", "openai/gpt-6.1-sol:medium"],
    },
    directFallbacks: { "openai/gpt-6.1-sol": "std-oa" },
  });

  assert.deepEqual(config.directFallbacks, { "openai/gpt-6.1-sol": "std-oa" });
  assert.deepEqual(warnings, []);
});

test("parseConfig allows two physical keys to share one role", () => {
  const { config, warnings } = parseConfig({
    roles: {
      shared: ["openai/gpt-6.1-sol", "anthropic/claude-4"],
    },
    directFallbacks: {
      "openai/gpt-6.1-sol": "shared",
      "anthropic/claude-4": "shared",
    },
  });

  assert.deepEqual(config.directFallbacks, {
    "openai/gpt-6.1-sol": "shared",
    "anthropic/claude-4": "shared",
  });
  assert.deepEqual(warnings, []);
});

test("parseConfig ignores a missing directFallbacks field", () => {
  const { config, warnings } = parseConfig({ roles: { r: ["openai/gpt-5"] } });

  assert.deepEqual(config.directFallbacks, {});
  assert.deepEqual(warnings, []);
});

test("parseConfig drops invalid directFallbacks entries with warnings", () => {
  const { config, warnings } = parseConfig({
    roles: { r: ["openai/gpt-5", "openai/gpt-6.1-sol"] },
    directFallbacks: {
      "openai/gpt-5": "r",
      "openai/gpt-6.1-sol:medium": "r",
      "failover/r": "r",
      "openai/unknown-model": "r",
      "openai/gpt-6.1-sol": "missing-role",
      "anthropic/claude-4": "Bad_Role",
      "no-slash": "r",
      "openai/gpt-5.2": 123,
    },
  });

  assert.deepEqual(config.directFallbacks, { "openai/gpt-5": "r" });
  assert.equal(warnings.length, 7);
});

test("parseConfig drops a whole non-object directFallbacks value", () => {
  const { config, warnings } = parseConfig({
    roles: { r: ["openai/gpt-5"] },
    directFallbacks: ["openai/gpt-5"],
  });

  assert.deepEqual(config.directFallbacks, {});
  assert.equal(warnings.length, 1);
});

test("parseConfig accepts custom cooldown values", () => {
  const { config, warnings } = parseConfig({ cooldown: { baseMs: 1000, capMs: 2000 } });

  assert.deepEqual(config.cooldown, { baseMs: 1000, capMs: 2000 });
  assert.deepEqual(warnings, []);
});

test("parseConfig falls back on non-positive or non-integer cooldown values", () => {
  const { config, warnings } = parseConfig({ cooldown: { baseMs: -5, capMs: 1.5 } });

  assert.deepEqual(config.cooldown, { baseMs: 300000, capMs: 3600000 });
  assert.equal(warnings.length, 2);
});

test("parseConfig falls back on non-numeric cooldown values", () => {
  const { config, warnings } = parseConfig({ cooldown: { baseMs: "3000", capMs: null } });

  assert.deepEqual(config.cooldown, { baseMs: 300000, capMs: 3600000 });
  assert.equal(warnings.length, 2);
});

test("parseConfig drops invalid role names with warnings", () => {
  const { config, warnings } = parseConfig({
    roles: {
      Balanced: ["openai/gpt-5"],
      bad_role: ["openai/gpt-5"],
      "-leading": ["openai/gpt-5"],
      ok: ["openai/gpt-5"],
    },
  });

  assert.deepEqual(Object.keys(config.roles), ["ok"]);
  assert.equal(warnings.length, 3);
});

test("parseConfig drops empty chains with warnings", () => {
  const { config, warnings } = parseConfig({ roles: { empty: [] } });

  assert.deepEqual(config.roles, {});
  assert.equal(warnings.length, 1);
});

test("parseConfig drops malformed targets with warnings", () => {
  const { config, warnings } = parseConfig({
    roles: { r: ["no-slash", "openai/gpt-5", "/model", "provider/", "", 123, "   "] },
  });

  assert.deepEqual(config.roles, { r: ["openai/gpt-5"] });
  assert.equal(warnings.length, 6);
});

test("parseConfig drops non-array chains with warnings", () => {
  const { config, warnings } = parseConfig({ roles: { r: "openai/gpt-5" } });

  assert.deepEqual(config.roles, {});
  assert.equal(warnings.length, 1);
});

test("parseConfig drops duplicate targets inside a chain", () => {
  const { config, warnings } = parseConfig({
    roles: { r: ["openai/gpt-5", "openai/gpt-5", "openai/gpt-5:high"] },
  });

  assert.deepEqual(config.roles, { r: ["openai/gpt-5", "openai/gpt-5:high"] });
  assert.equal(warnings.length, 1);
});

test("parseConfig tolerates non-object input", () => {
  for (const raw of [null, undefined, "nope", 42, []]) {
    const { config, warnings } = parseConfig(raw);
    assert.deepEqual(config.roles, {});
    assert.deepEqual(config.cooldown, { baseMs: 300000, capMs: 3600000 });
    assert.ok(warnings.length >= 1, `expected a warning for ${String(raw)}`);
  }
});

test("parseTarget splits the provider at the first slash", () => {
  const target = parseTarget("openrouter/anthropic/claude-sonnet-4.5:high");

  assert.ok(target);
  assert.equal(target.provider, "openrouter");
  assert.equal(target.model, "anthropic/claude-sonnet-4.5");
  assert.equal(target.thinking, "high");
});

test("parseTarget keeps a colon suffix that is not a thinking level", () => {
  const target = parseTarget("openai/gpt-5.1-codex:banana");

  assert.ok(target);
  assert.equal(target.provider, "openai");
  assert.equal(target.model, "gpt-5.1-codex:banana");
  assert.equal(target.thinking, undefined);
});

test("parseTarget accepts every thinking level", () => {
  for (const level of ["off", "minimal", "low", "medium", "high", "xhigh", "max"]) {
    const target = parseTarget(`openai/gpt-5.1-codex:${level}`);
    assert.equal(target?.thinking, level);
    assert.equal(target?.model, "gpt-5.1-codex");
  }
});

test("parseTarget rejects malformed targets", () => {
  for (const raw of ["no-slash", "/model", "provider/", "provider", ""]) {
    assert.equal(parseTarget(raw), undefined, `expected ${raw} to be rejected`);
  }
});

test("defaultConfigPath uses PI_ROLE_FAILOVER_CONFIG when set", () => {
  const prevConfig = process.env.PI_ROLE_FAILOVER_CONFIG;
  const prevDir = process.env.PI_CODING_AGENT_DIR;
  try {
    process.env.PI_ROLE_FAILOVER_CONFIG = "/tmp/custom-role-failover.json";
    assert.equal(defaultConfigPath(), "/tmp/custom-role-failover.json");

    delete process.env.PI_ROLE_FAILOVER_CONFIG;
    process.env.PI_CODING_AGENT_DIR = "/tmp/agent-dir";
    assert.equal(defaultConfigPath(), join("/tmp/agent-dir", "role-failover.json"));
  } finally {
    if (prevConfig === undefined) delete process.env.PI_ROLE_FAILOVER_CONFIG;
    else process.env.PI_ROLE_FAILOVER_CONFIG = prevConfig;
    if (prevDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevDir;
  }
});

test("loadConfig reads a valid file", (t) => {
  const dir = tempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "role-failover.json");
  writeFileSync(file, JSON.stringify({ roles: { balanced: ["openai/gpt-5:high"] } }));

  const { config, warnings } = loadConfig(file);

  assert.deepEqual(config.roles, { balanced: ["openai/gpt-5:high"] });
  assert.deepEqual(config.cooldown, { baseMs: 300000, capMs: 3600000 });
  assert.deepEqual(warnings, []);
});

test("loadConfig returns empty roles and a warning for a missing file", (t) => {
  const dir = tempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const { config, warnings } = loadConfig(join(dir, "missing.json"));

  assert.deepEqual(config.roles, {});
  assert.deepEqual(config.cooldown, { baseMs: 300000, capMs: 3600000 });
  assert.equal(warnings.length, 1);
});

test("loadConfig returns empty roles and a warning for invalid JSON", (t) => {
  const dir = tempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "role-failover.json");
  writeFileSync(file, "{ not json");

  const { config, warnings } = loadConfig(file);

  assert.deepEqual(config.roles, {});
  assert.equal(warnings.length, 1);
});
