# pi-role-failover

Own Pi extension that gives each subagent role an ordered model chain and fails over
across providers when a model hits rate limits, quota exhaustion, or outages.

## Context

- Pi 1.1.0 (`@earendil-works/pi-coding-agent`), Node 22.23.1.
- gentle-pi routes each subagent role to one `provider/model[:thinking]`; no fallback field.
- Pi auto-retries transient errors (429, rate limit, overloaded, 5xx). It does NOT retry hard
  quota errors (`insufficient_quota`, `quota exceeded`, `billing`, `out of budget`,
  `subscription_sharing_usage_limit_exceeded`, ...); see `pi-ai/src/utils/retry.ts`.
- Mechanism: `pi.registerVirtualModel()` (docs/virtual-models.md). `route()` receives
  `reason: "retry"` with `failed.message.errorMessage` for retried failures.
- Hard-quota path: `agent_before_settle` can request one continuation (`continue: true`).
- Testing: pi-ai ships a `faux` provider; `createAgentSession({ sessionManager: SessionManager.inMemory() })`.
- `openai-codex` is legacy since Pi 0.99; use `openai/*` (Sign in with ChatGPT).

## Design

- Config: `~/.pi/agent/role-failover.json` (override with `PI_ROLE_FAILOVER_CONFIG`).
  `{ "cooldown": { "baseMs", "capMs" }, "roles": { "<role>": ["provider/model:thinking", ...] } }`.
- Registers `failover/<role>` virtual models.
- Routing:
  - `user`: first chain target that has credentials and is not cooling down.
  - `continuation`: stay on `previous` unless it is cooling down.
  - `retry`: cool down `failed.model`, move to the next available target.
  - Entry thinking level wins; otherwise the selected virtual level.
- Cooldown state shared across Pi processes (subagents): JSON file under
  `~/.pi/agent/state/role-failover/`, atomic writes, exponential backoff.
- Hard quota: on `agent_before_settle` with outcome `error` and a hard-quota message on a
  `failover/*` selection, cool down the failed target and request one continuation, bounded by
  chain length.
- When every target is cooling down, use the one whose cooldown expires first.

## Tasks

- [x] 1. Scaffold package (manifest `pi.extensions`, TypeScript, `node:test`, typecheck).
- [x] 2. Config loader and chain parsing with validation (unit tests).
- [x] 3. Error classifier: transient / hard-quota / non-failover (unit tests).
- [x] 4. Shared cooldown store with atomic writes and backoff (unit tests).
- [x] 5. Virtual model router for `user` / `continuation` / `retry` (faux-provider integration test).
- [x] 6. Hard-quota failover via `agent_before_settle` with loop guard (integration test).
- [x] 7. Smoke test for `pi update` regressions and README.
- [x] 8. Install locally, write config, point the `balanced` profile at `failover/*`, migrate `openai-codex` to `openai`, live subagent check.

## Evidence

- T1 `d19eed3` scaffold; typecheck ok.
- T2 `ac78085` config parser; 18 tests.
- T3 `31c109e` classifier; RED observed for bare-number status codes and Pi transport phrases, fixed by parent review (status codes need HTTP context).
- T4 `1746b10` shared cooldown store; 11 tests.
- After T1-T4: `npm test` 97/97 pass, `npm run typecheck` exit 0.
- T5+T6 `269133d` (single work unit: index.ts wires both). RED: missing router module; then hard-quota run did not continue (`canContinue=false`). Finding: Pi keeps the failed assistant error in `llmMessages`, so the settle handler appends a `context_edit` omitting it before `continue: true`. Parent review fixed aborted responses clearing cooldowns and pinned `@earendil-works/pi-ai` 1.1.0. `npm test` 113/113, typecheck ok.
- T7 `ef8c7af` smoke check (`npm run smoke`): versions PASS, matrix SKIP (same version; forced path verified by worker), real binary PASS listing `failover/smoke`. Parent re-ran smoke: PASS.
- T8 (verified): installed via `pi install <repo path>` (settings.json backup `settings.json.bak-2026-10-08-failover`); `~/.pi/agent/role-failover.json` with 8 chains (deep, deep-oa, std, std-oa, fast, explore, verify, cheap), all 12 targets verified in `pi --list-models`. Live real-binary checks: `failover/cheap` answered via nan/gemma4; pre-cooled gemma4 routed to nan/qwen3.6; `openai/gpt-4` rejected with 400 "model not supported" -> fix `210a76f` -> rerun failed over to nan/gemma4 with `openai/gpt-4` cooled as hard-quota. gentle-pi `balanced` profile now maps all 27 roles to `failover/*` (backup `profiles.json.bak-2026-10-08-failover`). User applied `balanced`; profiles.json active=balanced and subagents.json routes explore/verify/worker through failover/*. Live subagent `mv05l1n9-4-mwex` completed using failover/explore; its session transcript confirms physical nan/glm5.3-flash with thinkingLevel=high and final stopReason=stop, no errors. Environment inspection was unavailable because explore has no shell tool; transcript evidence used instead.
