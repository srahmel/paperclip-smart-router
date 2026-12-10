# Paperclip Smart Router

A self-hosted [Paperclip](https://github.com/paperclipai/paperclip) plugin that keeps autonomous agents working when a subscription runs out. It detects provider quota, rate-limit, login and availability failures from Paperclip's own run records. It keeps shared cooldown state for each subscription and recommends a fallback provider that offers the capabilities the agent needs. A board user applies the switch with one confirmed click, as a normal, revisioned agent configuration change.

No gateway, no extra service, no credentials: agents keep running on the official Codex, Claude Code and Gemini CLIs, each signed in with the owner's own login.

## What it does

- **Failure classification**: quota exhausted, rate limited, login expired, provider or model unavailable. These are kept apart from task failures (failed commands, timeouts, wrong results), which never cause a switch.
- **Shared quota state**: one exhausted subscription cools down for every agent that uses it. Reset times come only from what the provider reported; otherwise they are shown as unknown.
- **Fallback chains and routing strategies**: subscription-first, fixed priority, lowest cost, best available, task-based, local-first and manual. Set globally or per agent, with capability checks (tools, connector tools, managed MCP, images, long context, web search).
- **Recovery**: cooldowns expire automatically, and idle agents get a one-click restore to their preferred provider. Running work is never interrupted. Minimum intervals, hourly limits and a circuit breaker prevent flapping.
- **Safe execution**: an action ledger gives agents idempotency keys for emails, record changes, payments, deployments and other side effects. Completed actions are not repeated. Unverified ones block the task for reconciliation.
- **Cost control**: paid-API fallback is off by default. When it is enabled, reservations are atomic and enforce daily, monthly, per-agent and per-task limits.
- **Dashboard**: providers, agents, recommendations, activity, ledger and a versioned configuration editor inside Paperclip.

## Why switches need a click

Paperclip's plugin API cannot change an agent's adapter. The router does not fork Paperclip or store a board credential. Instead, the operator's browser applies the switch through Paperclip's own `PATCH /api/agents/:id`, with optimistic revision checks and full audit. Unattended switching is planned via an upstream plugin capability; see [ADR 001](docs/adr/001-routing-architecture.md).

## Quick start

```powershell
pnpm install
pnpm verify
pnpm --dir <paperclip-checkout> paperclipai plugin install --local "<absolute path to this checkout>"
```

See [operations](docs/operations.md) for authentication, post-install checks, upgrades and rollback.

## Documentation

- [Architecture](docs/architecture.md)
- [Current state and gap analysis](docs/current-state.md)
- [Open-source gateway evaluation](docs/open-source-evaluation.md): why CLIProxyAPI and similar proxies were rejected
- [ADR 001: Routing architecture](docs/adr/001-routing-architecture.md)
- [Security](docs/security.md)
- [Provider configuration](docs/provider-configuration.md)
- [Testing](docs/testing.md)
- [Operations](docs/operations.md)
- [Roadmap and backlog](docs/roadmap.md)
- [Changelog](CHANGELOG.md)

## Compatibility

Paperclip v2026.1202.0 (plugin API 1, SDK 2026.1202.0) on Windows and Linux. The router never calls providers itself and keeps working when any of them is not installed.

## License

MIT
