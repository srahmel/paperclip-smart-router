# Paperclip Smart Router

A self-hosted [Paperclip](https://github.com/paperclipai/paperclip) plugin that keeps autonomous agents working when a subscription runs out. It detects provider quota, rate-limit, login and availability failures from Paperclip's own run records. It keeps shared cooldown state for each subscription and model. When a limit is reached, it moves the agent to the next model of the same CLI, then to the next CLI that offers the capabilities the agent needs, and moves it back once the limit resets. Every switch is a normal, revisioned agent configuration change.

No gateway and no extra service: agents keep running on the official Codex, Claude Code and Gemini CLIs, each signed in with the owner's own login.

> [!IMPORTANT]
> **Automatic switching requires a Paperclip API key.** Paperclip does not let plugins change an agent's CLI or model, so the router makes that change through Paperclip's API with a dedicated board API key. Without the key, the router only detects limits and recommends the next CLI or model; agents wait for the reset unless a board user clicks **Switch**. Set the key up once with [`scripts/enable-auto-switch.mjs`](scripts/enable-auto-switch.mjs) (Linux, macOS and Windows; `scripts/enable-auto-switch.ps1` is a Windows wrapper), then set `"mode": "auto"`. See [Enable automatic switching](docs/operations.md#enable-automatic-switching).

## What it does

- **Failure classification**: quota exhausted, rate limited, login expired, provider or model unavailable. These are kept apart from task failures (failed commands, timeouts, wrong results), which never cause a switch.
- **Shared quota state**: one exhausted subscription cools down for every agent that uses it. Reset times come only from what the provider reported; otherwise they are shown as unknown.
- **Fallback chains and routing strategies**: subscription-first, fixed priority, lowest cost, best available, task-based, local-first and manual. Set globally or per agent, with capability checks (tools, connector tools, managed MCP, images, long context, web search).
- **Model and CLI failover**: limits are tracked per model where the provider allows it, so an agent first moves to another model of the same CLI (for example from `gpt-6.2-sol` to `gpt-5.6-sol`) before it moves to another CLI.
- **Automatic or confirmed switching**: in `auto` mode (requires the API key) the worker switches idle agents itself and retries the interrupted run on the new model. In `assist` mode a board user confirms each switch with one click.
- **Recovery**: cooldowns expire automatically, and agents return to the model they started on once it is available. Running work is never interrupted. Hourly limits, a minimum interval before a restore and a circuit breaker prevent flapping.
- **Safe execution**: an action ledger gives agents idempotency keys for emails, record changes, payments, deployments and other side effects. Completed actions are not repeated. Unverified ones block the task for reconciliation.
- **Cost control**: paid-API fallback is off by default. When it is enabled, reservations are atomic and enforce daily, monthly, per-agent and per-task limits.
- **Dashboard**: providers, agents, recommendations, activity, ledger and a versioned configuration editor inside Paperclip.

## How automatic switching works

Every minute the worker reads newly completed Paperclip runs from the existing read-only heartbeat table. It processes each run once and checks for active work before switching. The dashboard warns when a check fails or no check has succeeded for three minutes. See [scheduled maintenance and upstream scope handling](docs/maintenance.md).

Paperclip's plugin API cannot change an agent's adapter or model. Until it can, automatic mode uses a dedicated, expiring Paperclip board API key that the operator stores in Paperclip's own secret store with [`scripts/enable-auto-switch.mjs`](scripts/enable-auto-switch.mjs) (Linux, macOS and Windows; `scripts/enable-auto-switch.ps1` is a Windows wrapper). The worker uses it on `127.0.0.1` for revision-checked agent switches, retries and internal routing incidents. **Without a key there is no automatic switching**: the router recommends the switch and waits for a click. See [ADR 001](docs/adr/001-routing-architecture.md) and [the upstream proposal](docs/upstream-agents-adapter-capability.md).

## Quick start

The plugin runs on Linux, macOS and Windows (Node.js ≥ 24.11).

```sh
pnpm install
pnpm verify
pnpm --dir <paperclip-checkout> paperclipai plugin install --local "<absolute path to this checkout>"
```

The router lives on its plugin page: **Settings → Plugins → Smart Router**. There is no workspace page or sidebar link.

For automatic switching, add the API key next: see [Enable automatic switching](docs/operations.md#enable-automatic-switching).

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
- [Upstream proposal: plugin capability to switch an agent's model](docs/upstream-agents-adapter-capability.md)
- [Changelog](CHANGELOG.md)

## Compatibility

Paperclip v2026.1202.0 (plugin API 1, SDK 2026.1202.0) on Windows and Linux. The router never calls providers itself and keeps working when any of them is not installed.

## License

MIT
