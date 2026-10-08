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
    "std": ["claude-bridge/claude-sonnet-5-5:medium", "openai/gpt-6-sol:medium"]
  }
}
```

| Field | Meaning |
| --- | --- |
| `roles.<role>` | Ordered chain of targets. The role name becomes `failover/<role>`. |
| target | `provider/model[:thinking]`, where `thinking` is `off`…`max`. The model keeps extra slashes (e.g. `openrouter/anthropic/...`). |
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

## Behavior

| Situation | What happens |
| --- | --- |
| Transient error | Pi retries; the router cools the failed target and moves to the next target. |
| Hard quota | Pi does not retry, so `agent_before_settle` cools the target, removes the failed error entry with a `context_edit`, and requests one continuation. |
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

## Limits

- No switch after output has started streaming within a turn.
- The prompt cache is lost when the router switches targets.
- `failover/<role>` relies on Pi virtual models, which are experimental.

## Maintenance

After every `pi update`, run:

```bash
npm run smoke
```

The unit and integration tests pin their own Pi devDependency, so they cannot prove the
*installed* Pi still works. The smoke test compares `pi --version` with the pinned version,
tests the installed versions when they differ, and drives the real binary with a generated
role chain — without spending model quota.
