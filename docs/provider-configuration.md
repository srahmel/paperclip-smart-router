# Provider configuration

The configuration is edited on the Smart Router page (**Settings** tab) and stored in plugin state. It is validated on every save. Unknown keys in overlays, unknown capabilities, unknown provider references and unsupported schema versions are rejected.

## Schema (version 1)

```jsonc
{
  "schemaVersion": 1,
  "mode": "assist",                  // "observe": recommendations only; "assist": operator confirms switches; "auto": switches automatically; REQUIRES the API key (see operations), without it nothing is switched
  "defaultStrategy": "subscription_first",
  "defaultChain": ["codex", "claude", "gemini", "ollama", "paid_api"],
  "defaultRequires": ["tools", "connector_tools"],
  "providers": [ /* see below */ ],
  "agentPolicies": {
    "<agent-uuid>": {
      "strategy": "fixed_priority",   // any strategy below
      "chain": ["claude", "codex"],
      "requires": ["tools", "images"],
      "preferredProvider": "claude",  // overrides the automatic return target
      "preferredModel": "claude-opus-5-5", // optional; defaults to the provider's first model
      "manualProvider": "codex"       // required when strategy = manual
    }
  },
  "taskRules": [
    { "match": "screenshot", "requires": ["images"], "preferProviders": ["claude"] }
  ],
  "failover": {
    "rateLimitCooldownSec": 300,
    "unknownResetCooldownSec": 3600,
    "unavailableCooldownSec": 600,
    "modelUnavailableCooldownSec": 3600,
    "circuitBreakerFailures": 3,
    "circuitBreakerWindowSec": 900,
    "minSwitchIntervalSec": 900,
    "restoreAfterUnknownResetSec": 14400,
    "maxSwitchesPerAgentPerHour": 4
  },
  "paidApi": {
    "enabled": false,
    "dailyLimitUsd": 0, "monthlyLimitUsd": 0, "perAgentDailyLimitUsd": 0, "perTaskLimitUsd": 0,
    "warnPercent": 80
  }
}
```

## Provider entries

| Field | Meaning |
| --- | --- |
| `id` | Stable identifier (`[a-z0-9][a-z0-9_-]*`) |
| `displayName` | Shown in the dashboard |
| `authType` | `cli_subscription`, `local` or `api_key` (`api_key` implies `paid`) |
| `adapterType` | Paperclip adapter that runs the provider |
| `configIncludes` | Optional marker to tell providers on the same adapter apart, matched against the agent's adapter configuration (e.g. the name of a custom Codex model provider) |
| `adapterConfig` | Overlay applied on switch. Allowed keys: `model`, `effort`, `modelReasoningEffort`, `reasoningEffort`, `search`, `fastMode`, `engine`, `timeoutSec`, `graceSec`, `maxTurnsPerRun` |
| `models` | Models in fallback order. The first one is used when switching to this provider. Use **Detect models** on the Settings tab to pick from the models Paperclip reports for the adapter. That list shows what the CLI supports, not what a subscription includes. |
| `modelFailover` | Default `true`. A quota, rate-limit or model error is charged to the reporting model, and the agent moves to the next listed model of the same CLI before moving to another CLI. Set `false` when the provider's limit always covers all models. |
| `subscriptionProfile` | Quota scope. Providers with the same profile share exhaustion and cooldown. |
| `priority`, `costTier`, `qualityRank` | Ordering inputs for strategies |
| `enabled` | Disabled providers are never selected |
| `paid`, `estimatedCostPerRunUsd` | Paid providers need a cost estimate and an enforceable budget |
| `capabilities` | `tools`, `images`, `managed_mcp`, `connector_tools`, `long_context`, `web_search` |

### Defaults

| Provider | Adapter | Profile | Enabled | Capabilities |
| --- | --- | --- | --- | --- |
| codex (`gpt-6.2-sol`, `gpt-5.6-sol`) | `codex_local` | chatgpt | yes | tools, images, managed_mcp, connector_tools, long_context, web_search |
| claude (`claude-sonnet-5-5`, `claude-opus-5-5`) | `claude_local` | claude | yes | tools, images, connector_tools, long_context, web_search |
| gemini | `gemini_local` | google | yes | tools, images, long_context, web_search |
| ollama | `codex_local` + marker `ollama` | local-ollama | **no** | tools, managed_mcp, connector_tools |
| paid_api | `http` | paid-api | **no** | tools |

The default requirement `tools + connector_tools` keeps agents that rely on Paperclip connector tools away from providers that would lose them. Relax it per agent when a fallback without connectors is acceptable.

**Gemini execution contract (0.7.20).** Paperclip defaults `gemini_local` to ACP, where the shared engine forwards the assigned, agent-bound runtime MCP gateway. Its explicit CLI engine does not consume `runtimeMcp`. Neither path implements Paperclip's Codex-only managed-MCP configuration. These are separate capabilities: ordinary `tools` does not prove `connector_tools`, and connector delivery does not prove `managed_mcp`.

No agent-specific Gemini connector verification is enabled in this release. The real ACP probe failed during authentication before discovery or a tool call. Adding either capability to Gemini's global list does **not** make it eligible: selection, same-provider model failover, explicit switching and recovery all reject the unverified/unsupported contract. Do not remove connector requirements from agents whose work needs connectors. A future release needs a successful authorized allow/deny probe and a narrowly bound, invalidatable verification mechanism before enabling it. See [the execution-path investigation and evidence](gemini-connector-verification.md).

**Ollama.** A local Ollama route needs a host-specific Codex model-provider configuration with command-line overrides, and overlays are not allowed to set those. The route is therefore observed (failures are classified and cooldowns applied) but not offered as a switch target unless the operator enables it and the agent configuration already carries the provider settings.

## Strategies

| Strategy | Order |
| --- | --- |
| `subscription_first` | Chain order, unpaid before paid |
| `fixed_priority` | Chain order exactly |
| `lowest_cost` | `costTier` ascending, then chain |
| `best_available` | `qualityRank` descending, unpaid first |
| `task_based` | Providers preferred by matching task rules first |
| `local_first` | `authType: local` first |
| `manual` | Only `manualProvider` |

After ordering, every candidate is checked for exclusion (the failed provider), capabilities, models, cooldown, circuit, authentication and paid-budget eligibility. The first eligible candidate wins. Every rejection reason is recorded.

## Paid API

Disabled by default. When enabled, the daily, monthly, per-agent and per-task limits must all be greater than zero. Otherwise every paid request is refused (`not_enforceable`). Reservations are atomic, and notifications are emitted at `warnPercent`. Switching never targets a paid provider in this version. The reservation API is in place for the Phase 2 paid backend.

## Priorities editor

The **Priorities** section on the Settings tab edits the same settings without writing JSON:

- **CLI order for all agents** sets `defaultChain`. Unticked providers are left out of the fallback order.
- **Agent overrides** set `agentPolicies.<agent id>.chain`, `preferredProvider` and `preferredModel`. The agent is picked by name. Removing an override keeps other policy keys such as `requires`.
- **Task rules** set `taskRules[].match` and `preferProviders`. Rules that only set `requires` are kept but not shown.

Changes apply only after **Save configuration**.

