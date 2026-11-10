# Credit budget guard

Pace paid credit models so a monthly credit pack lasts the month, then route the user's chains to it.
Branch `feat/credit-budget-guard`. Local config changes are backed up before editing.

## Specs

- S1. Goal, verbatim: "i want taht those 7k be used well and last me all the month or at least 28days".
- S2. Optional `budget` config block: `credits` (positive number, 7000), `renewDay` (1-28, local day of month the credits renew, default 1), `paceDays` (1-31, default 28), `softPercent` (1-99, default 80), and `prices` keyed by physical `provider/model` with credits per 1M tokens: `input`, `cached`, `output`, optional `cacheWrite` (defaults to `input`), optional `premium: true`. A target without a price is free (unlimited model or subscription) and is never paced. Malformed entries are dropped with a warning, like the rest of the config.
- S3. Allowance for the current period: `credits * min(1, (day + 1) / paceDays)`, where `day` is the number of local days since the latest `renewDay`. Unused allowance carries over to later days of the same period.
- S4. Every assistant message from a priced model adds `(input*inputRate + cacheRead*cached + cacheWrite*cacheWriteRate + output*outputRate) / 1e6` credits to a ledger shared by sibling processes, whatever selected the model (failover role, direct selection, aborted or errored responses with usage).
- S5. Routing: when spent >= `softPercent`% of the allowance, `premium` priced targets are skipped; when spent >= the allowance, every priced target is skipped. Skipped targets act like cooling targets until the allowance grows (next local day) or the period renews.
- S6. When every credentialed target in a chain is budget-paused, the run fails with an error naming the role and the budget instead of spending credits. Error cooldowns keep their current "soonest to expire" behavior among targets that are not budget-paused.
- S7. A physical model selected directly by the user is never blocked; its spend is still counted.
- S8. `/failover-status` shows the period, spent / allowance / credits, the pace state, and marks budget-paused targets.
- S9. README documents the `budget` block, pacing, and status output.
- S10. Local setup: back up and update `~/.pi/agent/role-failover.json` with the agreed chains and the 7000-credit budget; move the orchestrator default in `~/.pi/agent/settings.json` off `nan/qwen3.6` to `openai/gpt-6.1-sol`.

## Tasks

- T1. S2-S8: budget config, ledger, pacing, router/status integration with RED/GREEN tests. Route: inline. Commits: `6c3c193` (S2-S5 core, ledger), `ba20438` (S5-S8 routing, status, index). Done.
- T2. S9: README. Route: inline. Commit: `ba20438`. Done.
- T4. Independent verification (Risk item 4: cross-process ledger). Route: gentle-ai-verify. Done: S2-S9 pass, no defects.
- T3. S10: local config backup and update, parser check. Route: inline. Commit: none (outside repo). Done: backups `role-failover.json.bak-2026-11-10-budget`, `settings.json.bak-2026-11-10-budget`; parser 0 warnings, 8 roles, 9 prices; orchestrator openai/gpt-6.1-sol. `renewDay` set to 1 per L5. Machine TZ is America/Santiago, so the period starts ~4h after the Madrid renewal (conservative: never early).

## Log

- L1 (user, verbatim): "i want taht those 7k be used well and last me all the month or at least 28days"
- L2 (user choice): "Config + budget guard (Recommended)" - apply the new chains to role-failover.json/settings.json with backups and build a 250 credits/day pacing guard in pi-role-failover, tracked with tests.
- L4 (evidence): RED: budget.test.ts failed (module missing), index spend test failed. GREEN: 152/152 at `6c3c193`, 157/157 at `ba20438`; `tsc --noEmit` exit 0 at both. Slice boundary: 2 commits, 861 changed lines; split at the routing seam so each commit is green. One combined `node --test budget+index` run reported the index file failed without a failing assertion; not reproduced alone or in the full suite.
- L5 (user, verbatim): "renewal day are first day of month spain time"
- L6 (evidence): gentle-ai-verify: S2-S9 pass; 4 processes x 200 appends = 800 lines, 800 credits; combined budget+index run 20/20; tsc exit 0; its 2 failures were ERR_MODULE_NOT_FOUND in a clone without node_modules (real repo 157/157). Parent spot-check: pi-ai openai-completions.js:1178 input = promptTokens - cacheRead - cacheWrite, so cached tokens are not double-billed.
- L3 (context): gemma4 and qwen3.6 are unlimited (free); gemma4 is not good for code; qwen3.6 codes only small atomic tasks. Credits renew monthly (7000).
