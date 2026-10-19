#!/usr/bin/env node
/**
 * Post-`pi update` smoke test.
 *
 * The unit and integration tests run against the devDependency-pinned Pi, so they
 * cannot prove the Pi binary the user actually runs still works with this
 * extension. This script:
 *
 *   1. compares the installed `pi --version` with the pinned devDependency;
 *   2. when they differ (or SMOKE_FORCE_VERSION forces a check), installs the
 *      installed versions without saving, runs the test suite and typecheck
 *      against them, then always restores the pinned tree with `npm ci`;
 *   3. drives the real binary once with a generated two-model role chain and
 *      asserts `pi -e ./src/index.ts --list-models failover` shows the role.
 *
 * Every `pi` call runs with project-local `node_modules/.bin` entries removed from PATH, so
 * `npm run smoke` checks the user's installed Pi rather than the pinned devDependency.
 *
 * No new dependencies. Every failure is reported per step and exits non-zero.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const CODING_AGENT = "@earendil-works/pi-coding-agent";
const PI_AI = "@earendil-works/pi-ai";

/** Timeout for a single `pi` invocation. */
const PI_TIMEOUT_MS = 60_000;
/** Timeout for npm commands (install/ci/test/typecheck can exceed 60 s). */
const NPM_TIMEOUT_MS = 300_000;

const results = [];

function record(step, ok, detail, skipped = false) {
  results.push({ step, ok, detail, skipped });
  console.log(`[${step}] ${skipped ? "SKIP" : ok ? "PASS" : "FAIL"} — ${detail}`);
}

function fail(step, detail) {
  record(step, false, detail);
}

/** True for a PATH entry that is a `node_modules/.bin` directory, as `npm run` prepends. */
function isLocalBin(entry) {
  return /(^|[\\/])node_modules[\\/]\.bin[\\/]?$/.test(entry);
}

/** Copy of `env` whose PATH omits `node_modules/.bin` entries, so `pi` resolves to the installed one. */
export function withoutLocalBins(env) {
  const path = env.PATH;
  if (path === undefined) return { ...env };
  return {
    ...env,
    PATH: path
      .split(delimiter)
      .filter((entry) => !isLocalBin(entry))
      .join(delimiter),
  };
}

function run(command, args, options = {}) {
  const env = options.env ?? process.env;
  return spawnSync(command, args, {
    cwd: options.cwd ?? REPO_ROOT,
    env: command === "pi" ? withoutLocalBins(env) : env,
    encoding: "utf8",
    timeout: options.timeout ?? PI_TIMEOUT_MS,
  });
}

function spawnFailed(result) {
  return result.error !== undefined || result.status !== 0;
}

function output(result) {
  return `${result.stdout ?? ""}${result.stderr ?? ""}`;
}

function readPinnedVersion() {
  let pkg;
  try {
    pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
  } catch (error) {
    throw new Error(`package.json is unreadable or invalid JSON: ${error.message}`);
  }
  return pkg.devDependencies?.[CODING_AGENT];
}

/** `pi --version` prints the version on its last line. */
function detectInstalledVersion() {
  const result = run("pi", ["--version"]);
  if (spawnFailed(result)) return undefined;
  const lines = result.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return undefined;
  return lines[lines.length - 1].replace(/^v/, "");
}

function npmViewExists(spec) {
  const result = run("npm", ["view", spec, "version", "--json"], { timeout: NPM_TIMEOUT_MS });
  if (spawnFailed(result)) return false;
  const trimmed = (result.stdout ?? "").trim();
  return trimmed.length > 0 && trimmed !== "undefined";
}

/** pi-ai released in lockstep with the coding agent when that version exists. */
function resolvePiAiVersion(codingAgentVersion) {
  if (npmViewExists(`${PI_AI}@${codingAgentVersion}`)) return codingAgentVersion;
  const rootResult = run("npm", ["root", "-g"]);
  if (!spawnFailed(rootResult)) {
    const globalRoot = rootResult.stdout.trim();
    if (globalRoot.length > 0) {
      const candidate = join(
        globalRoot,
        ...CODING_AGENT.split("/"),
        "node_modules",
        ...PI_AI.split("/"),
        "package.json",
      );
      if (existsSync(candidate)) {
        try {
          const version = JSON.parse(readFileSync(candidate, "utf8")).version;
          if (typeof version === "string" && version.length > 0) return version;
        } catch {
          // fall through to the coding-agent version
        }
      }
    }
  }
  return codingAgentVersion;
}

function runVersionMatrix(step, targetVersion) {
  if (!/^\d+\.\d+\.\d+/.test(targetVersion)) {
    fail(step, `refusing to install "${targetVersion}"; not a version number`);
    return;
  }

  const piAiVersion = resolvePiAiVersion(targetVersion);
  console.log(
    `[${step}] target Pi ${targetVersion} (pi-ai ${piAiVersion}); installing without saving…`,
  );
  console.log(`[${step}] restoring the pinned tree with \`npm ci\` when done.`);

  try {
    const install = run(
      "npm",
      ["install", "--no-save", "--save-exact", `${CODING_AGENT}@${targetVersion}`, `${PI_AI}@${piAiVersion}`],
      { timeout: NPM_TIMEOUT_MS },
    );
    if (spawnFailed(install)) {
      fail(step, `npm install for ${targetVersion} failed:\n${output(install).trim()}`);
      return;
    }

    const test = run("npm", ["test"], { timeout: NPM_TIMEOUT_MS });
    const testOk = !spawnFailed(test);
    if (!testOk) {
      console.log(output(test).trim());
    }

    const typecheck = run("npm", ["run", "typecheck"], { timeout: NPM_TIMEOUT_MS });
    const typecheckOk = !spawnFailed(typecheck);
    if (!typecheckOk) {
      console.log(output(typecheck).trim());
    }

    record(
      step,
      testOk && typecheckOk,
      `against installed ${targetVersion}: npm test ${testOk ? "ok" : "failed"}, typecheck ${
        typecheckOk ? "ok" : "failed"
      }`,
    );
  } finally {
    const restore = run("npm", ["ci"], { timeout: NPM_TIMEOUT_MS });
    const restored = !spawnFailed(restore);
    console.log(
      `[${step}] ${restored ? "restored" : "FAILED to restore"} the pinned tree with \`npm ci\`.`,
    );
    if (!restored) {
      fail(step, `npm ci could not restore the pinned tree:\n${output(restore).trim()}`);
    }
  }
}

/** Rows of `pi --list-models`: provider, model, then metrics. */
function parseModels(stdout) {
  const models = [];
  for (const line of stdout.split("\n")) {
    const columns = line.trim().split(/\s+/);
    if (columns.length < 2) continue;
    const [provider, model] = columns;
    if (provider === "provider" && model === "model") continue;
    models.push({ provider, model });
  }
  return models;
}

const authCache = new Map();

function providerHasCredentials(provider) {
  if (authCache.has(provider)) return authCache.get(provider);
  const result = run("pi", ["auth", "check", "--provider", provider, "--no-refresh"]);
  const ready =
    !spawnFailed(result) &&
    result.stdout
      .split("\n")
      .map((line) => line.trim())
      .some((line) => line === "ready");
  authCache.set(provider, ready);
  return ready;
}

function pickCredentialedTargets(models, count) {
  const picked = [];
  for (const { provider, model } of models) {
    if (!providerHasCredentials(provider)) continue;
    picked.push(`${provider}/${model}`);
    if (picked.length >= count) break;
  }
  return picked;
}

function runRealBinaryCheck(step) {
  const listed = run("pi", ["--list-models"]);
  if (spawnFailed(listed)) {
    fail(step, `pi --list-models failed:\n${output(listed).trim()}`);
    return;
  }

  const targets = pickCredentialedTargets(parseModels(listed.stdout), 2);
  if (targets.length < 2) {
    fail(step, `found ${targets.length} model(s) on credentialed providers; need 2`);
    return;
  }

  const dir = mkdtempSync(join(tmpdir(), "role-failover-smoke-"));
  const configPath = join(dir, "role-failover.json");
  try {
    writeFileSync(
      configPath,
      `${JSON.stringify(
        {
          cooldown: { baseMs: 300_000, capMs: 3_600_000 },
          roles: { smoke: targets },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    console.log(`[${step}] chain: ${targets.join(" -> ")}`);
    const env = {
      ...process.env,
      PI_ROLE_FAILOVER_CONFIG: configPath,
      PI_ROLE_FAILOVER_STATE_DIR: dir,
    };
    const probe = run("pi", ["-e", "./src/index.ts", "--list-models", "failover"], { env });
    if (spawnFailed(probe)) {
      fail(step, `pi -e ./src/index.ts --list-models failover failed:\n${output(probe).trim()}`);
      return;
    }

    const text = output(probe);
    const missing = ["failover", "smoke"].filter((token) => !text.includes(token));
    if (missing.length > 0) {
      fail(step, `output is missing ${missing.join(", ")}:\n${text.trim()}`);
      return;
    }
    record(step, true, `real binary listed failover/smoke (${targets.join(" -> ")})`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function main() {
  console.log("pi-role-failover smoke test — verifies the installed Pi still works\n");

  const step1 = "1/3 versions";
  let pinned;
  try {
    pinned = readPinnedVersion();
  } catch (error) {
    fail(step1, `cannot read package.json: ${error.message}`);
    summary();
    process.exit(1);
  }

  const installed = detectInstalledVersion();
  if (installed === undefined) {
    fail(step1, "could not detect the installed Pi version (`pi --version` failed)");
    summary();
    process.exit(1);
  }
  record(step1, true, `installed Pi ${installed} | pinned devDependency ${pinned}`);

  const step2 = "2/3 version matrix";
  const forced = process.env.SMOKE_FORCE_VERSION;
  if (installed !== pinned) {
    runVersionMatrix(step2, installed);
  } else if (forced !== undefined && forced.length > 0) {
    console.log(`[${step2}] SMOKE_FORCE_VERSION=${forced} forces the install path.`);
    runVersionMatrix(step2, forced);
  } else {
    record(step2, true, `installed and pinned versions match (${installed})`, true);
  }

  const step3 = "3/3 real binary";
  runRealBinaryCheck(step3);

  summary();
  process.exit(results.some((entry) => !entry.ok) ? 1 : 0);
}

function summary() {
  console.log("\n── summary ──");
  if (results.length === 0) {
    console.log("no steps completed");
    return;
  }
  for (const { step, ok, detail, skipped } of results) {
    const label = skipped ? "SKIP" : ok ? "PASS" : "FAIL";
    console.log(`${label}  ${step}: ${detail.split("\n")[0]}`);
  }
  const failed = results.filter((entry) => !entry.ok).length;
  console.log(failed === 0 ? "\nSMOKE PASSED" : `\nSMOKE FAILED (${failed} step(s))`);
}

/** Run only when executed directly, so tests can import `withoutLocalBins`. */
function isEntryPoint() {
  if (process.argv[1] === undefined) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) main();
