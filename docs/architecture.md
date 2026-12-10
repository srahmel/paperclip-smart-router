# Architecture

```
            Paperclip host (unchanged core)
 ┌──────────────────────────────────────────────────────────────┐
 │ heartbeat → native CLI adapters (codex_local, claude_local,  │
 │             gemini_local, codex_local+Ollama)                │
 │      │ agent.run.* events        ▲ PATCH /agents/:id         │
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
| `src/core/classify.ts` | Maps Paperclip run facts (`errorCode`, `errorFamily`, `providerFailure`, `retryNotBefore`) to failure kinds. It separates provider faults from task failures and never invents reset times. |
| `src/core/state.ts` | Provider state machine. Quota and authentication belong to the **subscription profile** (shared by all agents and providers on it). Health, circuit breaker and model availability belong to the provider. |
| `src/core/select.ts` | Deterministic, capability-aware selection for seven strategies with per-candidate rejection reasons |
| `src/core/budget.ts` | Paid-API reservations with daily, monthly, per-agent and per-task limits. It refuses requests when limits are not configured. |
| `src/core/ledger.ts` | Idempotency ledger for external side effects. Ambiguous results go to reconciliation. |
| `src/core/switch-plan.ts` | Builds and checks switch patches (only `adapterType` plus allow-listed overlay keys) |
| `src/core/service.ts` | Orchestrates the above. Serializes read-modify-write cycles with a mutex and emits redacted routing events. |
| `src/worker.ts` | Paperclip integration: event handlers, maintenance job, UI data and actions, agent tools |
| `src/ui/` | Page, sidebar link and dashboard widget. Switches go through Paperclip's own REST API. |
| `migrations/001_routing_events.sql` | Append-only audit table in the plugin namespace |

## Failure handling flow

1. `agent.run.failed` arrives. The worker loads the agent (adapter type and model) and the run's recorded provider facts.
2. The classifier decides between provider fault and task failure. Timeouts, failed commands, wrong results and unknown errors are task failures and never cause a switch.
3. State updates:
   - quota or rate limit sets a profile cooldown, until the provider's reset if reported, otherwise a configured cooldown with the reset shown as unknown;
   - an expired login blocks the profile until an operator marks it fixed;
   - outages and repeated faults open the provider's circuit.
4. If the failure is failover-eligible, `decide()` ranks candidates. It applies the policy strategy and skips disabled providers, providers missing a required capability or a model, providers in cooldown or with an open circuit, and paid providers that are disabled or over budget.
5. The decision is stored as a routing event, mirrored to the agent's Paperclip activity, and shown as a recommendation.
6. Pending action-ledger entries of the failed run become ambiguous, and their task is blocked for reconciliation.

## Switching and recovery

- **Failover**: an operator confirms the recommendation. The browser records the current config revision, sends a revisioned `PATCH` with the plan, logs the switch in the plugin, and can wake the agent manually so the interrupted task continues on the new provider.
- **Recovery**: the maintenance job (every 5 minutes) expires cooldowns and circuits. Quota becomes `unknown` until a run succeeds. A successful run marks the profile available.
- **Restore**: when the preferred provider is eligible again and the agent has no active run, a restore is recommended. It rolls back to the recorded pre-failover revision. Running tasks are never interrupted.
- **Anti-flapping**: there is a minimum interval between switches, a maximum number of switches per hour, a circuit breaker for repeated faults and cooldowns for every limit.

## Determinism and concurrency

Selection is a pure function of configuration, state, budget and time, with stable tie-breaks. Paperclip runs one worker per plugin. Every state mutation runs under one FIFO mutex, so 14+ agents failing at the same time update shared quota state consistently. Budget reservations are check-and-reserve under the same lock.

## Persistence

| Key / table | Content | Bound |
| --- | --- | --- |
| state `config` | Versioned `RouterConfig` (schemaVersion 1) | – |
| state `state` | Profile, provider and agent routing state | 50 switches per agent |
| state `budget` | Paid reservations | 400 days |
| state `ledger` | External actions | closed entries 90 days |
| state `events` | Recent routing events for the UI | 500 |
| table `routing_events` | Durable audit log | unbounded (operator retention) |

All of it survives restarts because plugin state and the namespace live in Paperclip's PostgreSQL.
