# Failover maintenance

Authorized: user requested remaining checks and selected a private GitHub backup.
Target repository: https://github.com/robcmp/pi-role-failover (verified PRIVATE).

- [x] Cover actual Claude Bridge quota strings with test-first changes.
- [x] Independently verify tests, typecheck and installed-Pi smoke check.
- [x] Install the verified package-local Gentle AI binary and inspect review availability.
- [x] Commit reviewed changes and create/push a private GitHub backup after checking tracked files for secrets.

Do not deliberately exhaust subscriptions, publish publicly, merge, or enable/disable RDD.
## Evidence

- Fix commit `692b526`: narrow `/out of extra usage/i` detection; observed RED then GREEN, negative cases retained.
- Independent verifier: 122/122 tests pass, typecheck exit 0, smoke PASS against installed Pi 1.1.0. Parent inspected diff and spot-checked quota and generic-error classification.
- Publication audit: no credentials found in tracked/intended source, tests or docs; local paths are metadata. No auth files, runtime state or node_modules are included.
- Installed signed/pinned package-local Gentle AI v4.0.0 and ran its provider-issued sync continuation (12 managed global files updated); local failover package remains registered.
- Native inspect READY after sync, but START failed with `candidate-owner-parent-chmod-ineffective`: filesystem under /mnt/c does not honor required POSIX permissions. No lineage created. Native review unavailable; moving Git storage or enabling metadata requires a separate decision.
- Backup created and branch `feat/role-failover` pushed to origin. GitHub API verified visibility PRIVATE. No deliberate subscription exhaustion or merge performed.
