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
- S11. Account-wide spend estimate: the guard reads `GET https://api.nan.builders/v1/usage?start_date=<period start, UTC date>&end_date=<today UTC>` with the NaN member key Pi already resolves for provider `nan` (never logged, never written to disk, sent only to that origin). It uses `totals.by_model[]` (`model`, `prompt_tokens`, `completion_tokens`), which covers both PCs and the Hermes agents. Results are cached in a shared state file and refreshed at most every `budget.remote.refreshMinutes` (default 5; the API allows 30 requests/minute). Config: optional `budget.remote` block `{ "provider": "nan", "url": "https://api.nan.builders/v1/usage", "refreshMinutes": 5 }`; absent block keeps the S4 local-ledger behavior unchanged.
- S12. Credits per model are estimated as `prompt_tokens * (r * cached + (1 - r) * input) + completion_tokens * output` per 1M, where `r` is the cached share of prompt tokens observed in this machine's own Pi responses for that model (`cacheRead / (input + cacheRead + cacheWrite)` from the ledger), else the share across all observed models, else `budget.remote.cachedRatio` (0-1, default 0, which overestimates and so stays safe). Models without a price cost 0 (`gemma4`, `qwen3.6`). The ledger lines record the token counts needed for `r`.
- S13. Spent this period = remote estimate at the last successful fetch + this machine's local ledger spend after that fetch. When the fetch fails or no key is available, the last good value is kept and marked stale; with no good value ever, the S4 local ledger alone is used and marked `local only`.
- S14. `/failover-credits sync <remaining>` records the dashboard's real remaining credits with the current remote estimate; afterwards spent = `(credits - remaining) + (estimate now - estimate at sync)`. A sync from an earlier period is ignored. Invalid input (not a non-negative number) changes nothing and shows `usage: /failover-credits sync <remaining credits>`.
- S15. `/failover-credits` shows remaining credits, for example `credits: ~4812 of 7000 left (estimated; synced 2026-11-10 14:03; usage read 3 min ago) · day 10/28 · today's allowance 2500 · on pace`; it notes `stale` or `local only` when S13 applies. `/failover-status` budget line uses the same spent value. Pausing (S5/S6) uses the same spent value.
- S16. README documents S11-S15, including that the estimate covers every device and Hermes, that the sync is per machine, and that `/api/usage/credits` needs a signed-in session so it is not used.

## Tasks

- T1. S2-S8: budget config, ledger, pacing, router/status integration with RED/GREEN tests. Route: inline. Commits: `6c3c193` (S2-S5 core, ledger), `ba20438` (S5-S8 routing, status, index). Done.
- T2. S9: README. Route: inline. Commit: `ba20438`. Done.
- T5. S11-S16: account-wide estimate, sync, /failover-credits, README, with RED/GREEN tests. Route: inline (user chose after worker failure). Commits: `01fdf37` (S11-S14 core: remote-usage.ts, config, guard), `42f6ad7` (S15-S16: /failover-credits, background refresh, README). Done.
- T6. Independent verification of T5 (Risk items 2 credential use, 4 shared state). Route: gentle-ai-verify. Pending.
- T4. Independent verification (Risk item 4: cross-process ledger). Route: gentle-ai-verify. Done: S2-S9 pass, no defects.
- T3. S10: local config backup and update, parser check. Route: inline. Commit: none (outside repo). Done: backups `role-failover.json.bak-2026-11-10-budget`, `settings.json.bak-2026-11-10-budget`; parser 0 warnings, 8 roles, 9 prices; orchestrator openai/gpt-6.1-sol. `renewDay` set to 1 per L5. Machine TZ is America/Santiago, so the period starts ~4h after the Madrid renewal (conservative: never early).

## Log

- L1 (user, verbatim): "i want taht those 7k be used well and last me all the month or at least 28days"
- L2 (user choice): "Config + budget guard (Recommended)" - apply the new chains to role-failover.json/settings.json with backups and build a 250 credits/day pacing guard in pi-role-failover, tracked with tests.
- L4 (evidence): RED: budget.test.ts failed (module missing), index spend test failed. GREEN: 152/152 at `6c3c193`, 157/157 at `ba20438`; `tsc --noEmit` exit 0 at both. Slice boundary: 2 commits, 861 changed lines; split at the routing seam so each commit is green. One combined `node --test budget+index` run reported the index file failed without a failing assertion; not reproduced alone or in the full suite.
- L5 (user, verbatim): "renewal day are first day of month spain time"
- L6 (evidence): gentle-ai-verify: S2-S9 pass; 4 processes x 200 appends = 800 lines, 800 credits; combined budget+index run 20/20; tsc exit 0; its 2 failures were ERR_MODULE_NOT_FOUND in a clone without node_modules (real repo 157/157). Parent spot-check: pi-ai openai-completions.js:1178 input = promptTokens - cacheRead - cacheWrite, so cached tokens are not double-billed.
- L7 (user, verbatim): "the 7k will be used in both devices and not just that i use the nan models in my hermes agents so i need to know how many credits are remaining each time"
- L8 (user, verbatim): "for credits usage take as reference this api endpoint https://nan.builders/docs/api#tag/usage/GET/usage but the endpoint to use is this https://cloud-api.nan.builders/api/usage/credits"
- L9 (evidence): public OpenAPI (https://nan.builders/openapi.json) documents GET https://api.nan.builders/v1/usage (bearer member key) returning tokens only (prompt/completion per date+model, totals, all_time); no credits, no cached split. /api/usage/credits is undocumented; its payload is unknown. The NaN key is not readable from this shell (not in auth.json or env here); Pi resolves it via modelRegistry.getApiKeyForProvider("nan") (gentle-pi gentle-shell.ts:2177, nan-provider.ts:190-200, env NAN_API_KEY fallback). Requirement change pending the payload: pace on the provider-reported balance (covers both devices and Hermes) instead of the local ledger alone.
- L10 (evidence): `cloud-api.../api/usage/credits` with the sk- key returned `{"error":"session_required", ...}`: API keys only work for inference, /v1/runs, GET /api/workspaces, GET /api/usage/quota and video refs. User: /api/usage/quota is "not showing credits". cloud-api answers 401 for any unknown /api path without auth.
- L11 (user choice): "Estimate from /v1/usage (Recommended)" - normal sk- key on documented /v1/usage (account-wide tokens: both PCs + Hermes) x model prices, using Pi's own cached-input ratio to split cached tokens, plus `/failover-credits sync <n>` to correct it from the dashboard.
- L12 (security): the user pasted a live NaN key into chat; advised rotation. Never echo, store or log keys.
- L13 (evidence): worker mwbi4lno-3-6krx failed ("assistant returned no final report"); git status shows no source or test changes, so nothing partial to recover.
- L14 (user choice): "Build it myself in this session (Recommended)".
- L15 (evidence): RED: remote-usage.test.ts failed (no `creditsCommand` export); index /failover-credits test failed (command not registered). Config parsing for `budget.remote` was written before its test (no RED observed for that part). One test expectation was corrected from `on pace` to `premium paused` (2188 spent > 80% of the 2500 day-10 allowance). GREEN: 167/167 at `01fdf37`, 168/168 at `42f6ad7`; `tsc --noEmit` exit 0 at both; `git diff --check` clean. Slice boundary: core vs command/README.
- L3 (context): gemma4 and qwen3.6 are unlimited (free); gemma4 is not good for code; qwen3.6 codes only small atomic tasks. Credits renew monthly (7000).
