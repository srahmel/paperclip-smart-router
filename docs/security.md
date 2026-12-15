# Security

## Threat model

The router can see agent configuration, run errors (which may quote provider output) and task titles. It can recommend configuration changes that affect which provider receives agent context. It must not become a path to credentials, wider permissions or data exfiltration.

## Controls

| Requirement | Implementation |
| --- | --- |
| Least privilege | Manifest requests only `companies.read`, `agents.read`, `issues.read/update`, `issue.comments.create`, event, job, state, own-namespace database, activity, `secrets.read-ref`, agent-tool and three UI slots. There is no `http.outbound`, no agent management capability and no core table writes. Core reads are limited to `heartbeat_runs`. |
| Provider credentials | Never read, copied, stored or passed. Providers keep their own supported login stores. Switch overlays cannot set `env`, commands, arguments or paths. |
| Automatic-switching key | Optional. A dedicated, expiring board API key, created and stored by the operator with `scripts/enable-auto-switch.mjs` as a Paperclip-managed secret, bound through a `secret-ref` plugin setting. The worker resolves it once per switch through `ctx.secrets.resolve`, keeps it only in memory for that operation and sends it only as a bearer header to a loopback address. It never appears in state, events, logs, activity, UI data or errors (tested). |
| Secret redaction | `redactText`/`redactValue` remove bearer tokens, API-key shapes (OpenAI, Anthropic, Google, GitHub, Slack), JWTs, `key=value` secrets and URL credentials. Values under secret-like keys are replaced whole. This applies to every event, log line, stored failure and UI error. |
| No public exposure | No listener, no webhook, no outbound HTTP. The UI is served by Paperclip behind its own authentication. |
| Admin authentication and authorization | UI data and actions go through Paperclip's plugin bridge. Mutating actions require `actor.type === "user"`. Switches call Paperclip's REST API with the board user's session, so `agent_config:update` and the same-origin mutation guard apply. |
| Permission neutrality | The provider overlay accepts only `adapterType` and allow-listed model settings. At apply time the router carries forward the same agent's current `access.*` secret references using the revision from that read. It checks the saved references before recording success or retrying the run. Secret values, user-supplied grants, and environment variables are excluded from the patch. |
| Optimistic concurrency | The patch carries `expectedConfigurationRevision`, so a concurrent edit makes the switch fail instead of overwriting it. |
| Audit | Every failure, decision, switch, restore, configuration change, budget event and reconciliation is recorded in `routing_events` and mirrored to Paperclip activity where an agent is affected. Paperclip itself records each config revision with the acting user. |
| Input validation | Strict parsing of configuration (versioned), identifiers (UUID / provider id patterns), models, ledger keys and tool parameters |
| Command injection | The worker spawns no processes. Overlay keys exclude command and argument fields. |
| SSRF | The worker's only HTTP client (`src/host-api.ts`) accepts `http(s)` on `127.0.0.1`, `::1` or `localhost` without credentials, builds fixed paths from validated UUIDs and refuses redirects. UI requests are fixed same-origin `/api` paths with encoded identifiers. |
| Filesystem | No filesystem access in worker or UI |
| Cross-agent leakage | Ledger entries are scoped by company and issue. Agent tools verify that the issue belongs to the calling agent's company and is assigned to that agent. UI data is company-scoped by the host. |
| Subprocess environment | Not applicable: no subprocesses. Provider CLIs keep their existing environment handling in Paperclip. |
| Fault isolation | Event handlers catch and redact all errors. An invalid stored configuration degrades to observe mode. |

## Provider compliance

Only official, unmodified CLIs run with the owner's own login, executed by Paperclip's adapters. The router does not:

- extract or reuse OAuth tokens,
- impersonate clients,
- pool accounts or share one person's subscription with others,
- probe quotas.

Quota data comes only from what the CLIs reported. See [open-source evaluation](open-source-evaluation.md) for why gateway projects that do this were rejected.

## Verification performed

- `pnpm audit`: no known vulnerabilities after upgrading the dev-only `esbuild` (GHSA-g7r4-m6w7-qqqr, low) to 0.28.2.
- Source review of `src/`: no `child_process`, filesystem or `eval` use. The only `fetch` in the worker is the loopback client in `src/host-api.ts`.
- Bundle review: the URLs in `dist/worker.js` are static catalog constants bundled from `@paperclipai/shared`; the router never calls them.
- Tests 17 and 18 and the plugin tests check redaction, patch safety and handler isolation.

## Residual risks

- **Board key scope (automatic mode).** Paperclip board API keys cannot be limited in scope, so the stored key has the rights of the board user who created it. The plugin code uses it only for the five agent endpoints above, but anyone who can read that secret or change the plugin's code gets those rights. Mitigations: a dedicated key name, an expiry (default 90 days), Paperclip's secret access log, configuration revisions that show each change, and revocation with `paperclipai token board revoke <keyId>`. The key is removed once the proposed plugin capability exists.
- **Host HTTP policy.** Plugin workers are not sandboxed, and the host's own `ctx.http` blocks private addresses by design. The worker therefore uses Node's `fetch` for its loopback calls instead of the `http.outbound` capability. The manifest makes this visible only through `secrets.read-ref` and the settings schema; reviewers should read `src/host-api.ts`.

- Error text classification for Gemini relies on wording because the adapter has no quota code. A false positive would only create a recommendation, never a change.
- A board user can still configure an overlay `model` that the target CLI does not support. The run then fails with `model_not_found` and the router marks the model unavailable.
- The plugin worker's shared catalog constants make the bundle large (about 2 MB). That affects reviewability, not behaviour.
