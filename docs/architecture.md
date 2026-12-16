# Architecture

```
            Paperclip host (unchanged core)
 ┌──────────────────────────────────────────────────────────────┐
 │ heartbeat → native CLI adapters (codex_local, claude_local,  │
 │             gemini_local, codex_local+Ollama)                │
 │      │ heartbeat_runs            ▲ PATCH /agents/:id         │
 │      ▼                           │ (revisioned, board user)  │
 │ ┌──────────────────────────┐   ┌─┴──────────────────────────┐│
 │ │ Smart Router worker      │◀──│ Smart Router page (browser)││
 │ │  classify → state →      │   │  providers · agents ·      ││
 │ │  decide → audit          │──▶│  activity · ledger · config││
 │ │  plugin state + DB ns    │   └────────────────────────────┘│
 │ └──────────────────────────┘                                 │
 └──────────────────────────────────────────────────────────────┘
```

## Components

| Module | Responsibility |
| --- | --- |
| `src/core/classify.ts` | Maps Paperclip run facts (`errorCode`, `errorFamily`, `providerFailure`, `retryNotBefore`, error text) to failure kinds. It separates provider faults from task failures, tells account-wide limits from model limits, and takes reset times only from Paperclip or the provider's own message; it never invents one. |
| `src/core/state.ts` | Provider state machine. Quota and authentication belong to the **subscription profile** (shared by all agents and providers on it). Health, circuit breaker and model availability belong to the provider. |
| `src/core/select.ts` | Deterministic, capability-aware selection for seven strategies with per-candidate rejection reasons |
| `src/core/budget.ts` | Paid-API reservations with daily, monthly, per-agent and per-task limits. It refuses requests when limits are not configured. |
| `src/core/ledger.ts` | Idempotency ledger for external side effects. Ambiguous results go to reconciliation. |
| `src/core/switch-plan.ts` | Builds and checks switch patches (only `adapterType` plus allow-listed overlay keys) |
| `src/core/service.ts` | Orchestrates the above. Serializes read-modify-write cycles with a mutex and emits redacted routing events. |
| `src/run-feed.ts` | Ordered, company-scoped heartbeat reads and bounded retries of rejected host calls |
| `src/worker.ts` | Paperclip maintenance job, automatic switch executor, UI data and actions, agent tools |
| `src/host-api.ts` | Loopback-only client for the five agent endpoints used in auto mode |
| `src/ui/` | Page, sidebar link and dashboard widget. Switches go through Paperclip's own REST API. |
| `migrations/001_routing_events.sql` | Append-only audit table in the plugin namespace |

## Failure handling flow

1. The [scheduled run feed](maintenance.md) reads terminal heartbeat rows and matches them to agent snapshots.
2. The classifier decides between provider fault and task failure. Timeouts, failed commands, wrong results and unknown errors are task failures and never cause a switch.
3. State updates:
   - quota or rate limit sets a cooldown, until the provider's reset if reported, otherwise a configured cooldown with the reset shown as unknown. With `modelFailover` on and another model configured, the cooldown applies to the reporting model only; otherwise to the whole subscription profile;
   - an expired login blocks the profile until an operator marks it fixed;
   - outages and repeated faults open the provider's circuit.
4. If the failure is failover-eligible, `decideTarget()` first looks for another unlimited model of the same CLI. If there is none, `decide()` ranks the other CLIs. It applies the policy strategy and skips disabled providers, providers missing a required capability or a model, providers in cooldown or with an open circuit, and paid providers that are disabled or over budget.
5. The decision is stored as a routing event, mirrored to the agent's Paperclip activity, and shown as a recommendation.
6. Pending action-ledger entries of the failed run become ambiguous. The router withholds retries and attempts to block the task for reconciliation when the same agent still owns it and is idle.

## Switching and recovery

- In automatic mode the worker checks `autoActions()` after processing completions. Agents sharing a limited subscription may also need to switch. The worker rechecks the agent and live work, saves the restore point, verifies the revisioned switch and passes interrupted tasks to the guarded recovery path.
- In assist mode an operator confirms the switch. The browser uses the board user's session and leaves the decision to retry the task to the operator.
- **Recovery**: the maintenance job (every minute) expires cooldowns and circuits, per model and per subscription. Quota becomes `unknown` until a run succeeds. A successful run clears the limits of the model that succeeded.
- **Restore**: the first failover of an excursion records the agent's "home" (CLI, model and configuration revision). When home is eligible again and the agent has no active run, the router rolls back to that revision, but only if the agent's latest revision is still the one its own switch created. Otherwise automatic restore stops for that agent and an event explains why. Running tasks are never interrupted.
- **Anti-flapping**: a maximum number of switches per agent per hour (default 4) applies to every switch; a restore also waits for the minimum interval since the last switch (default 15 minutes). A circuit breaker handles repeated provider faults, and every limit has a cooldown.

## Determinism and concurrency

Selection is a pure function of configuration, state, budget and time, with stable tie-breaks. Paperclip runs one worker per plugin. Every state mutation runs under one FIFO mutex, so 14+ agents failing at the same time update shared quota state consistently. Budget reservations are check-and-reserve under the same lock.

## Persistence

| Key / table | Content | Bound |
| --- | --- | --- |
| state `config` | Versioned `RouterConfig` (schemaVersion 1) | – |
| state `state` | Routing state, company checkpoints, recent run IDs and pending audit writes | 50 switches per agent, two-minute overlap after a complete batch |
| state `maintenance` | Latest successful check, processed count and latest error | One record |
| state `budget` | Paid reservations | 400 days |
| state `ledger` | External actions | closed entries 90 days |
| state `events` | Recent routing events for the UI | 500 |
| table `routing_events` | Durable audit log | unbounded (operator retention) |

All of it survives restarts because plugin state and the namespace live in Paperclip's PostgreSQL.
