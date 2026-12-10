# Testing

```powershell
pnpm install
pnpm verify   # typecheck, tests, build
```

The 22 acceptance scenarios run with `modelFailover` off, so each subscription is one quota pool as the scenarios describe; `tests/auto.test.ts` covers model-level failover. Tests use Node's built-in runner with native TypeScript type stripping (Node ≥ 24.11). They never contact a provider. Quota, authentication and outage failures are simulated with the error codes the installed Paperclip adapters emit. A controllable clock covers cooldowns and resets.

## Suites

| File | Scope |
| --- | --- |
| `tests/acceptance.test.ts` | The 22 acceptance scenarios against the routing service |
| `tests/classify.test.ts` | Real adapter error codes (`codex_local`, `claude_local`, `gemini_local`); reset handling |
| `tests/plugin.test.ts` | Worker with the official `@paperclipai/plugin-sdk/testing` harness: capabilities, events → recommendation, activity and audit row, board-only actions, configuration validation, agent ledger tools with cross-agent protection, handler fault isolation, automatic switch end to end against a mocked Paperclip API (PATCH body, bearer header, exact failed-run retry, no key in any output), auto mode without a key |
| `tests/cli.test.ts` | CLI detection: adapter list parsing, which login signals are trusted, environment test summary, login-based blocking and its release |
| `tests/setup-script.test.ts` | Cross-platform setup script: options, local-only API address, key never on a command line or in output, company selection, missing CLI login |
| `tests/form.test.ts` | Settings form helpers: field and provider edits stay valid, minute conversion, list toggles |
| `tests/priority.test.ts` | Priority editor helpers: reordering, CLI order, agent overrides that keep other policy keys, task rules that keep capability-only rules |
| `tests/models.test.ts` | Model detection helpers: listing formats, invalid ids, ordering, providers excluded from detection, configuration still valid after edits |
| `tests/auto.test.ts` | Model-level limits and model-then-CLI order, provider-reported versus unknown resets, home target and exact restore after a chain of failovers, proactive switching of idle agents on a shared limit, active-run protection, hourly cap, manual-edit protection, configuration validation, loopback-only API client |

## Acceptance matrix

| # | Scenario | Test |
| --- | --- | --- |
| 1 | Preferred provider available and selected | acceptance 1 |
| 2 | Codex quota exhausted → Claude | acceptance 2 |
| 3 | Claude quota exhausted → Gemini | acceptance 3 |
| 4 | All subscription providers unavailable | acceptance 4 |
| 5 | Paid fallback disabled | acceptance 5 |
| 6 | Paid fallback enabled within budget | acceptance 6 |
| 7 | Paid budget exhausted | acceptance 7 |
| 8 | Provider available after cooldown | acceptance 8 |
| 9 | Authentication expires | acceptance 9 |
| 10 | Temporary rate limit | acceptance 10 |
| 11 | Unknown error | acceptance 11 |
| 12 | Provider unavailable during execution | acceptance 12 |
| 13 | Interrupted task resumes with another provider | acceptance 13 (plan, switch record, failed run kept for the manual resume) |
| 14 | Completed external actions not repeated | acceptance 14, plugin ledger test |
| 15 | 14 concurrent agents share quota state | acceptance 15 |
| 16 | Restart preserves routing and cooldown state | acceptance 16 |
| 17 | Credentials never exposed in logs | acceptance 17, plugin isolation test |
| 18 | Switching preserves permissions | acceptance 18, plugin switch test |
| 19 | Incompatible fallback model rejected | acceptance 19 |
| 20 | Paperclip continues when the router is disabled or broken | acceptance 20, plugin isolation test, live uninstall/disable check in [operations](operations.md) |
| 21 | Concurrent paid requests cannot exceed budget | acceptance 21 (50 parallel reservations, limit 10) |
| 22 | Ambiguous external action triggers reconciliation | acceptance 22 |

## Results (2026-12-10, Windows, Node 26.13)

`pnpm verify`: typecheck clean; 73 tests, 73 passed, 0 failed; build produced `dist/manifest.js`, `dist/worker.js`, `dist/ui/index.js`.

## Not covered by automated tests

- The switch flow against a live Paperclip API (revision PATCH, rollback, failed-run retry). The worker test uses a mocked API; the live check is the controlled smoke test in [operations](operations.md).
- Real provider quota exhaustion. Intentionally not tested: no subscription is exhausted on purpose.

The suite also passes on Linux (Node 24 container: install, typecheck, tests and build).
