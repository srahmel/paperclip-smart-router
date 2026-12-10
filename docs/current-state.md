# Current state (Phase 0 discovery)

Discovery date: 2026-12-10. This public document describes the Paperclip platform and its extension points. Installation-specific inventories (agent names, routing table, host paths) are kept in the operator's private configuration repository.

## Platform

| Item | Finding |
| --- | --- |
| Paperclip version | v2026.1202.0 merged with local Windows compatibility commits; source checkout run as a user-scoped background task (`pnpm dev:server`) |
| Deployment | Single host, `authenticated/private` mode, embedded PostgreSQL with backups enabled, LAN-only binding |
| Plugin SDK | `@paperclipai/plugin-sdk` 2026.1202.0; plugins run as separate worker processes and talk to the host over JSON-RPC |
| Existing plugins | Several private plugins (mail, voice, image review, task outcomes, todo); none implements provider routing |
| CLI runtimes found | Codex CLI 0.159.1, Claude Code 2.1.287, Gemini CLI 0.65.0, Ollama 0.40.21; each signed in through its own supported login store (contents not inspected) |
| Go toolchain | Not installed (relevant for evaluating Go gateways) |

## Execution model

- Agents are database records with `adapterType`, `adapterConfig`, `runtimeConfig` and `permissions`. Each heartbeat run executes the agent's adapter. Adapters spawn the official CLI with the signed-in user's profile.
- Registered adapter types include `codex_local`, `claude_local`, `gemini_local`, `acpx_local`, `opencode_local`, `paperclip_runner`, `process` and `http`. Local Ollama models run through `codex_local` with a custom Codex model provider.
- Managed Paperclip MCP gateways are provided to `codex_local` runs. Connector tools are provided to `codex_local`, `claude_local` and `kimi_local`.
- Task sessions are stored per `(agent, adapterType, taskKey)`. Switching an adapter starts a fresh session; switching back can resume the old one.

## Existing functionality inventory

| Capability | Exists in core | Notes |
| --- | --- | --- |
| Quota error classification | Yes | `provider_quota` (Codex, Claude), auth codes, `model_not_found`, transient upstream codes; typed `providerFailure` with `retryAt`. Gemini has no quota classification. |
| Reset parsing | Yes | `retryNotBefore` from adapters; clock-style reset messages; 1 h default when unreported |
| Wait for reset | Yes | Pre-dispatch deferral (`provider_limit_wait`) and recovery monitor; same agent, same provider |
| Bounded transient retries | Yes | Two retries (30 s, 60 s) for transient upstream failures |
| Cross-provider failover | **No** | Not in core or installed plugins |
| Shared quota state per subscription | **No** | Core evidence is per agent |
| Per-agent fallback chain | **No** | |
| Orphaned run recovery | Yes | Reaper on restart; issue execution locks (`checkoutRunId`, `executionRunId`) |
| Config revisions and rollback | Yes | `agent_config_revisions`, optimistic `expectedConfigurationRevision` |
| Budgets | Yes | `budget_policies` with hard stop; `cost_events` per run |
| External action idempotency | Partial | Issue locks prevent concurrent runs. Nothing records whether an email or API mutation already happened. |
| Rate-limit snapshots | Yes | `agent_runtime_state`, display only |

## Supported extension points used

- Plugin events: `agent.run.*`, with core read access to `heartbeat_runs`
- Plugin state (instance scope) and plugin database namespace with migrations
- Plugin jobs, data and actions, agent tools, a `companySettingsPage` slot (Company Settings → Smart Router) and a `ui.dashboardWidget` slot
- Paperclip REST API called from the plugin UI with the board user's own session

## Gap analysis

| Requirement | Gap | Resolution |
| --- | --- | --- |
| Provider registry with health, quota and cooldown | Missing | Plugin state |
| Failover chains, strategies and capability matching | Missing | Plugin routing core |
| Automatic switching | No plugin write access to agent configuration | Auto mode with a stored board key; operator-confirmed otherwise; upstream proposal ([ADR 001](adr/001-routing-architecture.md)) |
| Shared quota across agents | Core is per agent | Per subscription profile in plugin state |
| Recovery and switch-back | Missing | Cooldown expiry job plus restore recommendation for idle agents |
| Duplicate side-effect protection | Missing | Action ledger tools with reconciliation |
| Paid API budget with atomic reservation | Core budgets are post-hoc | Plugin reservation ledger; paid fallback disabled by default |
| Gemini quota detection | Adapter does not classify it | Wording fallback only when no structured code exists; upstream improvement candidate |
| Provider-limit wait after a switch | Keyed per agent | Manual wake after switch; upstream proposal |

## Upstream comparison

The installed release is v2026.1202.0. The latest published plugin SDK is 2026.1207.0. No routing or plugin agent-update capability was found in the installed source. Before Phase 2, re-check upstream for `ai.connections.route` maturity and any agent-update capability.
