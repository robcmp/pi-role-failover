# Direct model fallback

User authorized supporting physical models selected directly, with Sonnet as the general gpt-6.1-sol backup.

## Contract

- Keep the selected physical model until an eligible error; do not proactively wrap manual selections.
- Explicit optional config `directFallbacks`: physical `provider/model` -> existing role name. No ambiguous inference from roles.
- On a mapped physical failure at settlement, switch this session to `failover/<role>` and continue using the existing router/cooldowns.
- Only operate when the current selected physical model still matches the failed response; user changes take precedence.
- Do not replay the original prompt or executed tools. Omit only the failed assistant entry via the supported boundary context edit.
- Continue only with an available non-cooling alternative and a bounded total hop budget. Cancellation/noneligible errors stop normally.
- Notify the change, retain physical thinking until routing applies target override. Unmapped models behave unchanged.
- Defaults remain opt-in: local mapping openai/gpt-6.1-sol -> std-oa after checks.
- Native review previously blocked by /mnt/c POSIX permissions; do not migrate storage or toggle RDD.

## Tasks

- [x] Implement config mapping, bounded physical-to-virtual recovery and deterministic regression tests (RED/GREEN).
- [x] Independently verify tests/typecheck/smoke and parent spot-check; inspect native review availability.
- [x] Enable the explicit local OpenAI mapping with backup and document evidence.

## Evidence

- Work-unit commit `601c815`: optional directFallbacks mapping and physical-to-virtual boundary recovery, README and deterministic tests.
- Observed RED: config mapping tests and physical recovery integration failed before implementation. GREEN: 134/134 tests; typecheck exit 0. Independent verifier repeated suite/typecheck/smoke successfully against Pi 1.1.0; no blockers.
- Parent inspected config validation and full boundary handler; spot-check confirmed valid mapping retained and source absent from chain rejected; git diff --check clean.
- Native inspect READY; START failed candidate-owner-parent-chmod-ineffective on /mnt/c. No lineage created; no native approval claimed.
- Local ~/.pi/agent/role-failover.json maps openai/gpt-6.1-sol to std-oa; parser returned no warnings. Backup role-failover.json.bak-before-direct-fallback retained.
- Existing live sessions require /reload (or restart) to load new code/config. No deliberate real-provider failures/quota exhaustion this change; behavior proven with real Pi SDK and simulated providers.
- This change has not been pushed or merged.
