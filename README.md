# pi-role-failover

Role-based model failover for Pi subagents. Each role gets an ordered chain of
`provider/model[:thinking]` targets and keeps running when one target hits a rate limit,
quota exhaustion, or an outage.

## Why

gentle-pi routes each subagent role to exactly one model. When that model is rate-limited or
out of budget, the subagent dies. Pi itself retries *transient* errors (429, overloaded,
5xx), but not hard-quota errors (`insufficient_quota`, billing limits, …). This extension
registers a `failover/<role>` virtual model that Pi can retry and redirect across providers.

## Install

```bash
pi install /absolute/path/to/pi-role-failover
```

Then run `/reload` in Pi. The extension registers one `failover/<role>` virtual model per
configured role.

## Quick start

1. Copy `example/role-failover.json` to `~/.pi/agent/role-failover.json` and edit the chains.
2. Point a role at the virtual model instead of a physical one, for example in a model
   profile or `subagents.json`:

   ```json
   { "model": "failover/std" }
   ```

3. Optionally check the routing with `/failover-status`.

## Config reference

Config file: `~/.pi/agent/role-failover.json` (see [`example/role-failover.json`](example/role-failover.json)).

```json
{
  "cooldown": { "baseMs": 300000, "capMs": 3600000 },
  "roles": {
    "std": ["claude-bridge/claude-sonnet-5-5:medium", "openai/gpt-6-sol:medium"],
    "std-oa": [
      "claude-bridge/claude-sonnet-5-5:medium",
      "openai/gpt-6.1-sol:medium",
      "antigravity/gemini-3.8-flash:medium"
    ]
  },
  "directFallbacks": { "openai/gpt-6.1-sol": "std-oa" }
}
```

| Field | Meaning |
| --- | --- |
| `roles.<role>` | Ordered chain of targets. The role name becomes `failover/<role>`. |
| target | `provider/model[:thinking]`, where `thinking` is `off`…`max`. The model keeps extra slashes (e.g. `openrouter/anthropic/...`). |
| `directFallbacks.<physical>` | Optional. A physical `provider/model` (no thinking suffix) the user selects directly, mapped to an existing role. Only valid when that role's chain contains the same physical model. |
| `cooldown.baseMs` | First backoff step after a transient failure. Default `300000` (5 min). |
| `cooldown.capMs` | Maximum backoff. Default `3600000` (1 h). Hard quota jumps straight to the cap. |

Environment overrides:

| Variable | Effect |
| --- | --- |
| `PI_ROLE_FAILOVER_CONFIG` | Path to the config file. |
| `PI_ROLE_FAILOVER_STATE_DIR` | Directory for the shared `cooldown.json` state. |

Missing or malformed files and entries are dropped with a warning; the extension never throws
on config errors.

## How it works with gentle-pi

Set a role's model to `failover/<role>` in a model profile or `subagents.json`. The chain's
explicit thinking level wins; otherwise the profile's thinking level is used. The role still
reports as one logical model, so nothing else in gentle-pi changes.

## Direct model fallback

`directFallbacks` covers the case where a task selects a physical model directly instead of a
`failover/<role>` virtual model. It is opt-in and off by default:

```json
{ "directFallbacks": { "openai/gpt-6.1-sol": "std-oa" } }
```

- The physical model keeps running normally while it succeeds; nothing wraps manual selection.
- On a mapped transient or hard-quota failure at settlement, the extension cools the source and
  switches the session to `failover/<role>`, then requests one continuation. The router skips the
  cooled source and takes the next available chain target. A transient error may first exhaust
  Pi's built-in retry budget (three retries by default), so the switch can happen after those
  attempts; a hard-quota error switches on the first settlement.
- The mapping only applies while the current selection still matches the failed response. A manual
  model change wins and is never overridden, even if it arrives during settlement.
- After the switch the session stays on `failover/<role>` (and its routed targets) until the user
  selects another model. The extension never returns to the failed primary mid-turn; a later turn
  can route back to it once its cooldown clears.
- Only the failed assistant entry is omitted from the continuation; the user prompt and any tool
  results are preserved, and no tool is replayed.
- A mapping is dropped with a warning unless the referenced role exists and its chain contains the
  same physical model.

## Credit budget

An optional `budget` block paces spend on credit-billed models so a monthly credit pack lasts the
month. Without it nothing changes.

```json
{
  "budget": {
    "credits": 7000,
    "renewDay": 10,
    "paceDays": 28,
    "softPercent": 80,
    "prices": {
      "nan/deepseek-v4-flash": { "input": 10.5, "cached": 0.21, "output": 42 },
      "nan/deepseek-v4-pro": { "input": 66, "cached": 2.2, "output": 198, "premium": true }
    }
  }
}
```

| Field | Meaning |
| --- | --- |
| `credits` | Credits per period. Required; an invalid value disables the budget with a warning. |
| `renewDay` | Local day of the month (1-28) the credits renew. Default `1`. |
| `paceDays` | Days the credits must last. Default `28`. |
| `softPercent` | Share of today's allowance (1-99) at which `premium` targets pause. Default `80`. |
| `prices.<provider/model>` | Credits per 1M tokens: `input`, `cached`, `output`, optional `cacheWrite` (defaults to `input`), optional `premium: true`. |

A target without a price is free (an unlimited model or a subscription) and is never paused.

How pacing works:

- **Allowance.** On day `d` of the period (0 on the renew day) you may have spent
  `credits * min(1, (d + 1) / paceDays)`. With 7000 credits over 28 days that is 250 more per
  day, and credits you do not use carry over to later days.
- **Spend.** Every assistant response from a priced model adds its cost to a per-period ledger
  (`budget-<period start>.jsonl` in the state directory), shared by sibling subagent processes. It
  counts whatever selected the model, including direct selections and failed responses that
  report usage.
- **Soft limit.** At `softPercent` of today's allowance, `premium` targets pause, so chains fall
  through to cheaper ones.
- **Allowance reached.** Every priced target pauses, so chains use free models or subscriptions.
  Pauses lift at the next local midnight, when the allowance grows, or when the period renews once
  the full credits are spent.
- **Nothing left.** If every credentialed target in a chain is paused by the budget, the run fails
  with `every credentialed target is paused by the credit budget` instead of spending more. End
  chains with a free model to avoid that.
- **Manual choice wins.** A model you select directly is never blocked; its spend still counts.

`/failover-status` starts with a budget line, for example
`budget: day 3/28 since 2026-11-10 · spent 630.00 / today's allowance 750.00 / 7000 credits · premium paused`,
and marks paused targets as `[budget paused (premium) until 2026-11-13 00:00]`.
`/failover-reset` clears cooldowns only; it never erases recorded spend.

### Account-wide credits (several devices and other agents)

The ledger only sees this machine's Pi. When the same credits are also spent on another computer
or by other agents (Hermes, scripts), add a `remote` block so the guard reads the account's usage:

```json
{
  "budget": {
    "credits": 7000,
    "renewDay": 1,
    "remote": { "provider": "nan", "url": "https://api.nan.builders/v1/usage", "refreshMinutes": 5 }
  }
}
```

| Field | Meaning |
| --- | --- |
| `remote.provider` | Pi provider whose API key reads the usage (resolved by Pi; never stored or shown), and the prefix used to find each remote model in `prices`. Default `nan`. |
| `remote.url` | HTTPS usage endpoint returning `totals.by_model[]`. Default `https://api.nan.builders/v1/usage`. |
| `remote.refreshMinutes` | Minimum minutes between reads, shared through the state directory. Default `5`. |
| `remote.cachedRatio` | Cached share of prompt tokens (0-1) used until this machine has seen its own. Default `0`. |

- **Exact balance (preferred).** The usage response includes a `credits` object for the current
  billing period (`period_start`, `period_end`, `allowance`, `used`, `remaining`,
  `pack_credits`, `frozen`). When it is present, spend is `allowance - remaining`, and the
  provider's period and allowance drive the pace instead of `credits` and `renewDay` (which stay
  as the fallback). Pack credits are shown but not paced. `/failover-credits sync` is not needed
  and changes nothing in this mode.
- **Between reads**, local spend recorded after the last read is added on top.
- **Fallbacks** when `credits` is missing or malformed: the credits billed per model
  (`totals.by_model[].credits`), then an estimate from prices that uses each model's
  `cached_tokens` for the cached split. Only when `cached_tokens` is absent does the cached share
  come from this machine's own Pi responses (then all models, then `cachedRatio`; the default
  `0` prices every prompt token as fresh input, so that estimate errs high). In these estimated
  modes `/failover-credits sync <remaining>` anchors spend to the dashboard balance: spend
  becomes `(credits - remaining)` plus only the usage estimated after that moment, for the
  current period on this machine only.
- **Stale or offline.** A failed read keeps the last good value and marks it `stale`; with no
  read yet this period the guard uses the local ledger and says `local only`.
- **UTC days.** The usage API counts UTC days, so an estimated period start can shift by your
  timezone offset. The local ledger stays keyed by the configured `renewDay`.

`/failover-credits` reads the usage (when due) and shows, for example:

```
credits: 4812 of 7000 left (+1200 pack) (exact; usage read 3 min ago) · day 12/28 · today's allowance 3000 · on pace
```

`frozen` is added inside the parentheses while the provider has frozen credit billing, and
`(+N pack)` is omitted when no pack credits are left. In estimated modes the number starts with
`~`, for example
`credits: ~4812 of 7000 left (estimated; synced 2026-11-10 14:03; usage read 3 min ago) · …`.

Invalid input such as `/failover-credits sync abc` changes nothing and prints
`usage: /failover-credits sync <remaining credits>`. With an exact balance,
`/failover-credits sync <n>` prints `credits come from the provider; sync is not needed`.

## Behavior

| Situation | What happens |
| --- | --- |
| Transient error | Pi retries; the router cools the failed target and moves to the next target. |
| Hard quota | Pi does not retry, so `agent_before_settle` cools the target, removes the failed error entry with a `context_edit`, and requests one continuation. |
| Direct physical failure | When `directFallbacks` maps the selected physical model to a role, the source is cooled, the session switches to `failover/<role>`, and one continuation runs with the failed entry removed. Unmapped models are unchanged. |
| Context overflow | Treated as a non-failover error: the run stays on the same target. |
| Cooldown | Exponential backoff per target (`baseMs * 2^(failures-1)`), capped at `capMs`. A successful response clears the target. |
| Shared state | Cooldowns live in `…/state/role-failover/cooldown.json` with atomic writes, so sibling subagent processes see the same state. |
| All targets cooling | The target whose cooldown expires soonest is used so the run can still make progress. |
| `continuation` | Stays on the previous target while it is healthy, to keep the prompt cache. |

## Commands

| Command | Effect |
| --- | --- |
| `/failover-status` | Show each role chain and its cooling state. |
| `/failover-reset` | Clear all cooldowns. |
| `/failover-credits` | Show remaining credits; `sync <remaining>` sets them from the provider dashboard. |

## Limits

- No switch after output has started streaming within a turn.
- The prompt cache is lost when the router switches targets.
- `failover/<role>` relies on Pi virtual models, which are experimental.
- A direct physical switch needs at least one other credentialed, non-cooling target in the mapped
  role chain; otherwise the run ends on the original error. The shared per-run continuation budget
  is `chain length - 1`, so a chain that keeps failing terminates instead of looping.

## Maintenance

After every `pi update`, run:

```bash
npm run smoke
```

The unit and integration tests pin their own Pi devDependency, so they cannot prove the
*installed* Pi still works. The smoke test compares `pi --version` with the pinned version,
tests the installed versions when they differ, and drives the real binary with a generated
role chain — without spending model quota. It ignores `node_modules/.bin` when resolving `pi`, so
`npm run smoke` checks the installed Pi, not the pinned devDependency.

The extension is not tied to one Pi version: it supports any Pi in the `peerDependencies` range
(`>=1.1.0 <2`) that exposes the extension API it uses (`pi.on`, `pi.registerVirtualModel`,
`pi.registerCommand`, `pi.setModel`). If an installed Pi lacks any of them, the extension stays
disabled and warns at session start, for example:

```text
role-failover disabled: this Pi does not expose pi.registerVirtualModel (requires @earendil-works/pi-coding-agent >=1.1.0 <2)
```
