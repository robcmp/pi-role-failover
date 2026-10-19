import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

import { withoutLocalBins } from "../scripts/smoke.mjs";

/** Writes an executable `pi` that prints `version`, as `pi --version` does. */
function fakePiBinary(dir: string, version: string): void {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "pi");
  writeFileSync(file, `#!/bin/sh\necho "${version}"\n`, "utf8");
  chmodSync(file, 0o755);
}

test("smoke: withoutLocalBins drops every node_modules/.bin entry npm run prepends", () => {
  const path = [
    "/repo/node_modules/.bin",
    "/node_modules/.bin",
    "/usr/lib/node_modules/npm/node_modules/@npmcli/run-script/lib/node-gyp-bin",
    "/home/u/.nvm/bin",
    "/usr/bin",
  ].join(delimiter);
  const env = withoutLocalBins({ PATH: path, OTHER: "kept" });
  assert.equal(
    env.PATH,
    [
      "/usr/lib/node_modules/npm/node_modules/@npmcli/run-script/lib/node-gyp-bin",
      "/home/u/.nvm/bin",
      "/usr/bin",
    ].join(delimiter),
  );
  assert.equal(env.OTHER, "kept");
});

test("smoke: withoutLocalBins leaves a PATH without local bins unchanged", () => {
  const path = ["/home/u/.nvm/bin", "/usr/bin"].join(delimiter);
  assert.equal(withoutLocalBins({ PATH: path }).PATH, path);
});

test("smoke: the stripped PATH resolves the global pi, not the project-local one", () => {
  const dir = mkdtempSync(join(tmpdir(), "role-failover-smoke-path-"));
  try {
    const local = join(dir, "repo", "node_modules", ".bin");
    const global = join(dir, "global", "bin");
    fakePiBinary(local, "1.1.0");
    fakePiBinary(global, "1.3.0");
    const env = { ...process.env, PATH: [local, global, process.env.PATH ?? ""].join(delimiter) };

    const before = spawnSync("pi", ["--version"], { env, encoding: "utf8" });
    assert.equal(before.stdout.trim(), "1.1.0");

    const after = spawnSync("pi", ["--version"], { env: withoutLocalBins(env), encoding: "utf8" });
    assert.equal(after.status, 0);
    assert.equal(after.stdout.trim(), "1.3.0");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
