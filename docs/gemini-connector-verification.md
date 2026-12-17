# Gemini connector verification — 2026-12-16

## Outcome and scope

**Blocked, not verified.** Do not enable Gemini connector fallback for connector-dependent agents. An existing real Paperclip `gemini_local` ACP run failed before tool discovery. This does not establish that ACP loses connector assignments; it also does not establish that it honors them at runtime. No connector operation succeeded, and no negative access test ran inside Gemini. Instance-local agent, issue and run identifiers remain outside this public repository.

Changes in this patch are confined to the Smart Router plugin. No Paperclip core changes, new accounts, added grants, API keys, paid providers, real quota-error experiments, customer reads or production operations were used. The existing technical run was inspected without repeating it or changing any agent configuration.

## Actual Paperclip execution path (source inspection)

Paths below are relative to the existing `paperclip` checkout; line locations describe the investigated source, not a released upstream guarantee.

1. `server/src/services/heartbeat/runtime-execution.ts:845-883` resolves runtime tool access and calls `buildPaperclipRuntimeMcpServers`, then attaches `createAdapterRuntimeMcpAccess(...)` to the adapter context as `runtimeMcp`. This assignment gateway is distinct from the optional generic runtime-tools server selected by `runtimeToolDelivery`.
2. `server/src/services/heartbeat/run-preparation.ts:913-1228` reads the run's responsible identity and effective assignments, filters installed and permitted connections, verifies the assignment digest, and constructs an agent-specific immutable gateway profile with `defaultAction: "deny"`. Gateway provenance includes the agent, profile and assignment digest. A digest mismatch returns no servers.
3. The same function creates a heartbeat-run-bound gateway token with only `tools/list` and `tools/call`, an agent actor and one-hour expiry; it exposes the `assigned` HTTP gateway through `runtimeMcp`. Run tokens are revoked after execution (`runtime-execution.ts:1343-1347`). Token/profile checks exist in `server/src/services/tool-gateway.ts`; this inspection alone is **not** an end-to-end negative permission test.
4. `packages/adapters/gemini-local/src/server/acp.ts:60-83` defaults to ACP. In this investigated revision an unavailable ACP setup produces an explicit unavailable reason, rather than silently changing the permission contract to CLI. `execute.ts:226-228` selects `executeGeminiAcp`, and `acp.ts:244-266` delegates to the shared ACPX executor.
5. `packages/adapter-utils/src/acpx-engine/execute.ts:2020-2031` reads `ctx.runtimeMcp.getServers()` and builds HTTP MCP server definitions with the run's authorization header for ACP session initialization. Token values must never be logged.
6. With explicit `engine: "cli"`, `gemini-local/src/server/execute.ts` uses the ordinary CLI execution branch. That branch exposes the separate runtime-tools environment, but never consumes `ctx.runtimeMcp`. Assigned native MCP connector servers are consequently not forwarded by that branch.

### `connector_tools` is not `managed_mcp`

The assigned gateway is the potential connector path for Gemini ACP. Gemini's registry entry uses `runtimeToolDelivery: "environment"` (`server/src/adapters/registry.ts:871-873`); that does not prevent the independent `runtimeMcp` assignment gateway from being prepared.

Paperclip's **managed MCP configuration** is a different mechanism: `adapterSupportsManagedMcpConfig` in `run-preparation.ts:1274-1278` contains only `codex_local`; `createManagedMcpRunConfig` returns no config for Gemini. Only Codex writes/consumes that managed block. A passing Gemini ACP connector check would still not justify a `managed_mcp` declaration or guarantee that user-configured MCP servers are excluded.

## Real probe evidence (not a simulation)

| Field | Observation |
| --- | --- |
| Target | Existing local Paperclip, `http://127.0.0.1:3100` |
| Authentication | Existing authenticated Paperclip CLI context; credential never printed |
| Agent | Existing review agent; identifiers retained only in the instance-local audit |
| Adapter / engine | Gemini ACP; the exact historical configuration must be checked against the instance's configuration history |
| Synthetic technical issue | Existing cancelled read-only connector isolation check; not recreated |
| Run | Existing failed run, 2026-12-16 14:32:09–14:32:40 UTC |
| Existing authorized connector | The review agent's effective assignment includes an existing read-only helper connector's `inspect-work` tool |
| Intended harmless read | `inspect-work` for this synthetic issue only; no other issue, mail or customer content |
| Intended negative check | A known unassigned read-only tool must be absent and inaccessible through the same gateway; no external call was attempted by this patch |
| Actual result | `failed`, `acpx_session_init_failed`: `Gemini API key is missing or not configured.` |
| Gateway decision audit | Empty for this run; no successful/denied connector call to claim |
| State when inspected | Agent is paused on `claude_local`; technical issue is cancelled and unassigned. This patch did not modify those states |

The recorded run error and empty decision audit were read back through the existing authenticated Paperclip API. This patch did not run another heartbeat or change the paused agent. It does not certify the historical probe's full setup or cleanup beyond the current state observed above. An existing subscription login being present elsewhere would not prove it is available to this ACP process. The result does **not** establish that a new API key is needed; no such key should be provisioned as a workaround.

## Router behavior and simulated checks

`capabilityReasons` in `src/core/select.ts` now supplies the same contract to candidate selection, same-provider model selection, explicit switches and recovery checks. For Gemini it reports the agent ID and missing ACP assigned-gateway allow/deny verification, or the independently unsupported Codex-only managed-MCP contract. A global capability checkbox cannot bypass either restriction. `claimRetry` rechecks capability requirements before persisting a claim, including requirements changed since a retry was offered.

The exact observed ACP code/message pair is classified as an authentication fault rather than a task fault. Arbitrary ACP failures, quoted task text and the same words under an unrelated adapter error code are not reclassified. This correction applies to newly processed run records; a deployment does not rewrite previously consumed audit events.

`tests/gemini-capabilities.test.ts` and `tests/gemini-safety.test.ts` use deterministic local state, not provider requests. They cover exhausted Codex and Claude profiles, tools-only Gemini fallback, exactly-once retry claims, restore after the reported reset, running-work protection, policy revalidation, and pending/ambiguous/succeeded action-ledger blocks. A verified failed action can be retried; an unconfirmed or successful action cannot be replayed automatically. These are router simulations, **not** connector evidence.

| Agent / workload | Gemini after this change |
| --- | --- |
| Coordinator with required connectors | Not eligible; no agent-bound positive/negative runtime evidence |
| Implementation agent with required connectors | Not eligible; no agent-bound positive/negative runtime evidence |
| Review agent with required connectors | Not eligible; real ACP initialization failed before discovery |
| Any workload requiring `managed_mcp` | Not eligible on `gemini_local`, independently of connector checks |
| Explicitly tools-only policy, no task-added connector requirement | Capability-eligible as before, subject to authentication, limits and all other safeguards; no live tools-only success claimed |

## Required follow-up, without local core modifications

1. Have the existing runtime/operator owner reconcile **the existing subscription authentication** seen by Gemini ACP. Preserve accounts, grants and provider cost policy. Investigate the ACP session initializer's authentication selection and the Gemini ACP process's existing login context; the current evidence does not isolate a Paperclip authentication bug from local configuration.
2. Repeat a single bounded real heartbeat only after that prerequisite changes. Use an existing assigned read-only connector against synthetic data. Capture discovery, the actual successful tool response status and the gateway's decision audit, without content or credentials. Verify a known unassigned tool is undiscoverable and denied through the same agent-bound gateway, without executing a real external action.
3. If delivery fails after authentication, propose an upstream change at `gemini-local/src/server/execute.ts` (CLI branch): either consume `ctx.runtimeMcp` through Gemini's supported MCP configuration or explicitly refuse connector-required runs. Do not silently drop assigned gateway servers. Add a Gemini-specific ACP integration test around `createGeminiAcpExecutor` and the shared engine's `mcpServers` session initialization, including discovery, allow, deny, digest changes and token revocation. Keep managed MCP unsupported unless its separate contract is implemented upstream.
4. Only after a passing probe, add narrowly scoped Router verification bound at least to company, agent, effective assignment digest, adapter/engine and deployed adapter contract. Invalidate it on changes. One agent's result must not grant Gemini to other agents. This release intentionally adds neither a verification override nor a global connector grant.

No upstream PR was opened because no Paperclip-core fix was commissioned or implemented and the observed authentication failure has not isolated a core defect.