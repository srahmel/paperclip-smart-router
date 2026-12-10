# Proposal: plugin capability to switch an agent's model or adapter

Status: draft for `paperclipai/paperclip`, not yet filed. Tracked as SR-08 in the [roadmap](roadmap.md).

## Problem

Plugins can observe agent runs (`agent.run.*` events, `heartbeat_runs` reads) but cannot change which model or adapter an agent uses. A plugin that keeps agents working when a subscription or model hits its usage limit therefore needs either an operator click for every switch or a stored board API key. Board keys cannot be scoped, so the second option gives an automated component far more rights than it needs.

## Proposed capability: `agents.adapter.update`

A new manifest capability, approved by an instance admin at install or upgrade like every other capability.

```ts
interface PluginAgentsClient {
  /** Requires `agents.adapter.update`. */
  updateAdapter(agentId: string, companyId: string, input: {
    adapterType: string;
    /** Only host-allow-listed keys; see below. */
    adapterConfig: Record<string, string | number | boolean>;
    expectedConfigurationRevision: string;
    reason: string;
  }): Promise<{ configurationRevision: string; revisionId: string }>;

  /** Requires `agents.adapter.update`. Restores a revision the plugin itself created or recorded. */
  rollbackAdapter(agentId: string, companyId: string, input: {
    revisionId: string;
    expectedConfigurationRevision: string;
    reason: string;
  }): Promise<{ configurationRevision: string; revisionId: string }>;

  /** Requires `agents.invoke`. Same semantics as POST /agents/:id/wakeup with failedRunId. */
  retryFailedRun(agentId: string, companyId: string, failedRunId: string): Promise<{ runId: string | null }>;
}
```

### Host-side rules

- Same code path as `PATCH /api/agents/:id`, including adapter-type transitions, instruction-bundle preservation and validation.
- The host, not the plugin, owns the allow-list of `adapterConfig` keys a plugin may set: model and effort-style keys, search, fast mode and timeouts. Commands, arguments, environment, working directories, sandbox, approval and permission keys are rejected.
- `permissions`, `runtimeConfig`, budgets, instructions and grants can never be changed through this capability.
- `expectedConfigurationRevision` is required, so a concurrent edit by a person always wins.
- The revision is recorded with `source: "plugin"` and the plugin id, and appears in agent activity.
- Rollback is limited to adapter fields of the chosen revision, so a rollback cannot revert unrelated manual changes.

## Related small change: scope the provider-limit wait

Paperclip defers an agent's runs after `provider_quota` until the provider's reset (`provider_limit_wait`), keyed per agent. After a switch to another model or adapter, that wait should no longer apply. Proposal: key the wait by agent and adapter type plus model, or clear it when the agent's adapter configuration changes.

## Why not existing extension points

- `agents.managed` reconciles only agents declared by the plugin itself.
- `agents.lifecycle.manage` drives lifecycle phases, not configuration.
- `ai.connections.route` is experimental, limited to `paperclip_runner` and not available on every platform.
- `ctx.http` blocks loopback and private addresses by design, so even a stored key needs a workaround.

## Reference implementation

[paperclip-smart-router](https://github.com/srahmel/paperclip-smart-router) implements the plugin side today with a stored board key (`src/host-api.ts`). With this capability, `HostApi` would be replaced by the SDK calls above and the key would be removed.
