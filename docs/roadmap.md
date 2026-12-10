# Roadmap and backlog

Priorities: P0 must-have, P1 important, P2 later. Status as of 0.2.0.

| ID | Item | Prio | Depends on | Acceptance criteria | Status |
| --- | --- | --- | --- | --- | --- |
| SR-01 | Failure classification from run records | P0 | – | Adapter codes, typed provider failures and resets mapped; task failures never eligible | Done |
| SR-02 | Shared per-subscription quota, cooldown, circuit breaker | P0 | SR-01 | Shared across agents; restart-safe; unknown resets stay unknown | Done |
| SR-03 | Deterministic capability-aware selection, 7 strategies | P0/P1 | SR-02 | Same input → same decision; rejection reasons recorded | Done |
| SR-04 | Operator-confirmed failover and restore via revisioned API | P0 | SR-03 | Optimistic revision check; only adapter and overlay change; rollback restore | Done (live smoke test pending approval) |
| SR-05 | Action ledger tools and reconciliation | P0 | – | Completed actions not repeated; ambiguous results block the task | Done; agents must be instructed to use the tools |
| SR-06 | Dashboard (providers, agents, activity, ledger, settings) | P1 | SR-02 | Board-only mutations; host theme variables | Done |
| SR-07 | Budget reservations for paid API | P1 | – | Atomic; refuses when unenforceable; threshold events | Done (no paid executor yet) |
| SR-08 | **Upstream: plugin capability to update agent adapter configuration** | P0 | – | Issue/PR in paperclipai/paperclip; revision with source `plugin`; board-approved capability | Drafted ([proposal](upstream-agents-adapter-capability.md)), not yet filed |
| SR-09 | Automatic unattended switching | P0 | Approved service credential | Switch without operator click, still under anti-flap and permission checks | Done in 0.2.0 via a stored board key |
| SR-19 | Model-level failover within one CLI | P0 | SR-02 | Next model of the same CLI before the next CLI; per-model cooldowns | Done in 0.2.0 |
| SR-20 | Replace the board key with the SR-08 capability | P0 | SR-08 released | No board key stored; same behaviour | Waiting for upstream |
| SR-10 | Upstream: scope provider-limit wait evidence to the current adapter | P1 | – | After a switch, scheduled runs are not held for the old provider's reset | Proposed |
| SR-11 | Upstream: Gemini quota classification in `gemini_local` | P1 | – | `provider_quota` with reset for Gemini usage limits | Proposed |
| SR-12 | Agent instructions for the action ledger | P1 | SR-05 | Agents with external side effects call begin/complete | Needs approval (production agent instructions) |
| SR-13 | Live smoke test on one approved agent | P0 | Install | Switch, manual wake, restore through the UI | Pending approval |
| SR-14 | Gemini as a switch target where connector tools are not required | P2 | SR-11 | Per-agent policy relaxes `connector_tools` | Configurable today |
| SR-15 | Optional LiteLLM paid backend (API keys only, pinned, loopback) | P2 | SR-07, budget approval | Hash-pinned install; OAuth passthrough disabled | Not started |
| SR-16 | Revisit `ai.connections.route` hook when stable on Windows | P2 | Upstream | Per-run routing without config changes | Watching |
| SR-17 | Alerting (toast or notification on recommendation) | P2 | SR-06 | Operator notified within one maintenance cycle | Not started |
| SR-18 | Extended concurrency and recovery tests against a disposable Paperclip instance | P2 | – | Plugin restart mid-run, event bursts | Not started |

## Phases

- **Phase 0, discovery and evaluation**: done ([current state](current-state.md), [evaluation](open-source-evaluation.md), [ADR 001](adr/001-routing-architecture.md)).
- **Phase 1, MVP**: done except the live smoke test (SR-13). Automatic and model-level switching (SR-09, SR-19) followed in 0.2.0.
- **Phase 2**: SR-08 to SR-12, SR-14, SR-15. Estimated 3–5 days plus upstream review time.
- **Phase 3, hardening**: SR-17, SR-18, operational runbooks under load. Estimated 2–3 days.
