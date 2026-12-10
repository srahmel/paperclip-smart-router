# ADR 001: Routing architecture

- Status: Accepted for MVP (2026-12-10)
- Scope: Paperclip v2026.1202.0 with plugin SDK 2026.1202.0

## Context

Autonomous Paperclip agents run on local CLI adapters (`codex_local`, `claude_local`, `gemini_local`, and Codex with a local Ollama provider). When a subscription runs out, Paperclip core already classifies the error. It then waits for the reset and retries the **same** provider (`server/src/services/heartbeat/provider-limit-wait.ts`). It never moves work to another provider. The goal is to use existing subscriptions fully and keep agents working, without forking Paperclip and without breaching provider terms.

## Facts established in discovery

1. Plugins receive `agent.run.started|finished|failed|cancelled` events with `errorCode` and `error`. With `database.coreReadTables: ["heartbeat_runs"]` they can read the typed `providerFailure`, `errorFamily` and `retryNotBefore` that the adapters recorded.
2. **No plugin capability can change an agent's `adapterType`, `adapterConfig` or model.** `ctx.agents` has `get/list/pause/resume/invoke` but no update method (`packages/plugins/sdk/src/types.ts`, `server/src/services/plugin-host-services.ts`).
3. The only per-run routing hook (`onRouteAiConnection`, capability `ai.connections.route`) is experimental and off by default. It only applies to agents whose runtime uses a pooled AI connection. It can only switch providers for `paperclip_runner`, and that runner's verified process execution is unsupported on the Windows host.
4. External adapter packages (`createServerAdapter`) could wrap other adapters. However, core grants the managed MCP gateway only to `codex_local` (`run-preparation.ts`, `MANAGED_MCP_LOCAL_ADAPTERS`) and connector tools only to `codex_local`, `claude_local` and `kimi_local` (`connector-runtime.ts`). A wrapper adapter type would silently drop an agent's connector tools and skill sync, and it runs inside the server process.
5. Core keeps task sessions per `(agent, adapterType, taskKey)`. Native CLI sessions are therefore not portable between providers.
6. Core's provider-limit wait is keyed per **agent**, not per provider (`native-startup-retry.ts`). After a switch, scheduled runs of that agent still wait for the old provider's reset. A manual wake, or a later successful run, clears it.
7. `PATCH /api/agents/:id` supports optimistic concurrency (`expectedConfigurationRevision`) and records an agent config revision. `POST …/config-revisions/:id/rollback` restores a revision exactly. These routes enforce `agent_config:update` for the calling user.
8. Open-source gateways (CLIProxyAPI, CliRelay, ccs) pass third-party traffic off as the official clients and reuse their OAuth client IDs. This breaks Anthropic's and Google's terms ([evaluation](../open-source-evaluation.md)).

## Options

| Criterion | A: Native routing plugin | B: OSS gateway (CLIProxyAPI) | C: Hybrid (A + optional API-key gateway) | D: Wrapper adapter | E: AI connection router hook |
| --- | --- | --- | --- | --- | --- |
| Security | Good: plugin worker sandbox, no credentials touched | Poor: plaintext OAuth tokens, self-updating UI code | Good (gateway only with API keys, loopback) | Medium: code in server process | Good |
| Provider compliance | Compliant: official CLIs, own login | **Non-compliant** (impersonation) | Compliant if gateway uses API keys only | Compliant | Compliant |
| Maintainability | Good: public SDK only | Poor: tracks provider changes daily | Good | Poor: depends on adapter internals | Good, once stable |
| Implementation complexity | Medium | Low to integrate, high to secure | Medium | High | Low, but needs `paperclip_runner` |
| Operational complexity | Low: no new service | High: extra service and credentials | Medium (later phase) | Medium | Low |
| Upgrade compatibility | High | Low | High | Low | Unknown (experimental) |
| Subscription utilization | High (all CLIs) | High, but at the cost of ToS violations | High + optional paid overflow | High | Limited to supported pool members |
| Agent continuity | Same agent record, grants and tools | Separate identity layer | Same | Loses connector tools | Same |
| Automation | Operator-confirmed; automatic with a stored board key (see amendment) | Automatic | Operator-confirmed | Automatic | Automatic |
| Vendor/project dependency | Paperclip only | Single-maintainer project | Paperclip, optional LiteLLM | Paperclip internals | Paperclip experimental API |

## Decision

Adopt **A as the MVP and C as the target architecture**:

- A Paperclip plugin (`srahmel.smart-router`) is the control plane. It classifies provider failures from Paperclip's own run records and keeps shared per-subscription quota, cooldown and circuit-breaker state. It makes deterministic, capability-aware routing decisions, keeps a budget ledger and an external-action ledger, and provides an audit log and dashboard.
- Execution stays with Paperclip's native CLI adapters and the provider's own login. The router never touches credentials and never calls a provider.
- Applying a switch is an **operator-confirmed action in the plugin page**. The browser calls Paperclip's own revisioned `PATCH /api/agents/:id` with the board user's session. Only `adapterType` and an allow-listed `adapterConfig` overlay change. Restores use the recorded config revision.
- CLIProxyAPI, CliRelay and ccs are rejected. LiteLLM may later serve as an isolated, API-key-only paid backend.
- Options D and E are rejected for now. E should be revisited when the hook is stable and supported on Windows.

## Blocker: unattended automatic switching

Requirement P0 "automatically switch providers" cannot be met without either (a) a new plugin capability or (b) giving the plugin worker a board credential. Alternatives:

1. **Upstream extension point (recommended).** Propose `agents.adapter.update` (or `agents.config.update`) for plugins in `paperclipai/paperclip`. It would be limited to `adapterType` plus `adapterConfig`, routed through `PATCH /agents/:id` semantics, recorded as a revision with `source: "plugin"`, and require board approval of the capability. Also propose scoping the provider-limit wait evidence to the agent's current adapter or provider (fact 6).
2. **Dedicated service credential.** Store a scoped board API key as a Paperclip secret reference and let the worker call the REST API. Needs Sebastian's explicit approval because it gives an automated component agent-configuration rights. Not implemented.
3. **Pre-provisioned fallback agents.** Reassign the issue to a twin agent on another provider. Rejected: it changes agent identity, grants and audit trail.

Until 1 or 2 is decided, failover is detect → recommend → one-click apply.

## Amendment (2026-12-10): automatic switching via a stored board key

The owner decided to require fully automatic switching, between models of the same CLI as well as between CLIs, and chose alternative 2 as an interim measure while alternative 1 is proposed upstream.

- New mode `auto`. The worker applies failover and restore itself. `assist` and `observe` keep their meaning.
- The key is a dedicated, expiring board API key, stored as a Paperclip-managed secret and bound to the plugin through a `secret-ref` setting (`secrets.read-ref`). It is resolved per operation and never cached, logged or shown.
- The worker calls only `GET /api/agents/:id/configuration`, `GET /api/agents/:id/config-revisions`, `PATCH /api/agents/:id` (only `adapterType` plus the allow-listed overlay, with `expectedConfigurationRevision`), `POST …/config-revisions/:id/rollback` and `POST /api/agents/:id/wakeup` (exact failed-run retry). Only loopback addresses are accepted.
- Paperclip board keys cannot be scoped, so the key carries the creating user's rights. This is the main residual risk; see [security](../security.md).
- Limits are tracked per model where `modelFailover` is on. A quota error is charged to the model that reported it; the agent moves to the next model of the same CLI, then to the next CLI. If the provider's limit was in fact account-wide, the next model fails the same way and is charged too. No quota scope is assumed.
- Restore returns to where the first failover started (the "home" target), by exact rollback to the recorded revision, but only when the agent's configuration was not changed since the router's own switch. Otherwise automatic restore stops for that agent and an event explains why.
- The key is removed again once the upstream capability ships ([proposal](../upstream-agents-adapter-capability.md)).

## Consequences

- No Paperclip core change, no fork, no new service, no new database or Redis.
- Plugin state lives in Paperclip's PostgreSQL. A single worker process with an in-process mutex makes read-modify-write cycles atomic, including budget reservations.
- The router keeps working when providers are missing, and Paperclip keeps working when the router is disabled or uninstalled.
- Provider switching loses the native CLI session. The next run continues from the issue, comments, documents and workspace, which Paperclip persists.
