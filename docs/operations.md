# Operations

## Requirements

- Paperclip v2026.1202.0 or a compatible later release (plugin API version 1, plugin database namespaces)
- Node.js ≥ 24.11 and pnpm for building
- An instance administrator to install and upgrade plugins

## Install (local path)

The plugin and its scripts run on Linux, macOS and Windows. Examples use POSIX shell syntax; on Windows use the same commands in PowerShell with Windows paths.

```sh
git clone https://github.com/srahmel/paperclip-smart-router.git
cd paperclip-smart-router
pnpm install
pnpm verify
```

Install the checkout's absolute path through the Paperclip plugin API. On an authenticated instance, sign the CLI in first: the command prints a challenge, which an instance admin approves in the browser.

```sh
pnpm paperclipai auth login --api-base http://127.0.0.1:3100
pnpm paperclipai plugin install --local "/path/to/paperclip-smart-router" --api-base http://127.0.0.1:3100
pnpm paperclipai plugin inspect srahmel.smart-router --api-base http://127.0.0.1:3100
```

Run the `paperclipai` commands from the Paperclip checkout. When the work is done, revoke the temporary CLI credential (`paperclipai auth logout`, then revoke the key under **Settings**).

The install runs `migrations/001_routing_events.sql` in the namespace `plugin_smart_router_2f4b9d9bf8`. The plugin then starts in **assist** mode with the default provider registry. Nothing changes until an operator clicks a switch or enables automatic mode.

### Post-install checks

1. `plugin inspect` reports status `ready` with no `lastError`.
2. **Smart Router** appears in the company sidebar, and the dashboard widget lists the providers.
3. The Agents tab lists the company's agents with their current provider.
4. Review the configuration, especially `defaultRequires` and per-agent policies, before using the Switch button.

## Enable automatic switching

> [!IMPORTANT]
> **The API key is required for automatic switching.** Paperclip's plugin interface has no permission to change an agent's CLI or model, so the router uses a dedicated board API key to make that change through Paperclip's own API. Without the key, `"mode": "auto"` does not switch anything: the Agents tab shows a red notice, the router only recommends the next target, and agents wait for the provider's reset unless a board user clicks **Switch**.
>
> The key carries the rights of the admin who creates it. It is stored only in Paperclip's secret store, expires (90 days by default) and is used for agent configuration, rollback, wakeup and internal routing incident creation on `127.0.0.1`.

1. Keep the Paperclip CLI signed in as an instance admin (see above).
2. From the Paperclip checkout, run the setup script. It creates a dedicated board API key (expiring after 90 days by default), stores it as a Paperclip secret and binds it to the plugin. The key is never printed.

   ```sh
   # Linux, macOS or Windows
   node /path/to/paperclip-smart-router/scripts/enable-auto-switch.mjs --ttl-days 90
   ```

   ```powershell
   # Windows wrapper with the same options
   & "C:\path\to\paperclip-smart-router\scripts\enable-auto-switch.ps1" -TtlDays 90
   ```

   With several companies, add `--company-id <id>` (`-CompanyId` on Windows). To use an existing secret instead, pick it under **Paperclip API key for automatic switching** on the Smart Router **Settings** tab.

3. Open **Settings → Plugins → Smart Router**. On its **Settings** tab, set `"mode": "auto"` and save. Check that each provider's `models` list is in the fallback order you want.
4. Within a minute the Agents tab shows "Automatic switching is on … API key works". The worker checks the key every ten minutes with one read-only call. If Paperclip rejects it, the notice turns red; the key must be a Paperclip board API key, not an OpenAI, Anthropic or other provider key. Switching waits until the key works.

Key rotation: run the script again before the key expires; it binds the new secret. Revoke the old key with `pnpm paperclipai token board revoke <keyId>` (`token board list` shows the ids). To stop automatic switching, set `"mode": "assist"` or remove the key from the plugin settings.

## Day-to-day use

- **Other providers** on the Agents tab shows eligibility under the agent's routing policy. Expand the list to see why an enabled alternative is unavailable. Individual tasks can require additional capabilities.

- **Auto mode**: nothing to do. Each automatic switch appears in the agent's Paperclip activity, in the Activity tab and as a new configuration revision. If an agent's configuration was edited after an automatic switch, the router does not restore it automatically; use **Restore** or edit the agent.
- Automatic recovery checks the saved revision before repairing a missing API-only binding. After verifying a switch, the router retries only an eligible failed run. A pending Paperclip retry takes precedence. If the host did not confirm a retry request, check the exact successor and the action ledger before resuming.
- **Routing needs help**: if a task cannot continue automatically, the router creates one high-priority follow-up per interrupted run for the agent's manager, when available. The original task keeps its status and assignment. If the board API cannot create the follow-up, the router posts the escalation on the original task through the plugin account.
- In assist mode, open the Agents tab, read the reason and warnings and click **Switch**. Check the task's latest run and external actions in Paperclip before retrying the exact failed run.
- **Provider back**: after the cooldown expires (checked every minute), idle agents get a **Restore** recommendation. When the current or historical configuration has API-only secret bindings, Restore applies the target model and provider with the agent's current grants. For other agents it rolls back to the configuration revision recorded before the failover.
- **Host CLI login expired**: in auto mode, the router retries the interrupted task when an eligible connection returns. It checks for a newer attempt, changes in task assignment or status, and unresolved external actions before requesting the retry. If the CLI really needs a new login and no fallback is available, sign it in on the host and use **Full test** or **Mark fixed**.
- **Action ledger**: when a task is blocked for reconciliation, check the target system and choose **It happened** or **Safe to retry**, then unblock the task in Paperclip.

### Switch models by hand

1. On the **Agents** tab, click **Change model…** for one agent or **Switch all agents…**.
2. Choose the new model. Unavailable models are disabled and show the reason, such as a limit or a missing capability.
3. Check **Running now**. It lists each running task of the affected agents. The list refreshes every few seconds. If another run appears after you chose to stop, the choice returns to **Let them finish**.
4. Choose what happens to them and confirm:
   - **Let them finish** (default): the run ends on the old model and the next run uses the new one. Paperclip loads the model when a run starts.
   - **Stop and continue on the new model**: the router cancels the runs, switches, then uses Paperclip's Retry on their tasks. Unsaved work can be lost, and a deployment or other external action can be cut off halfway. Chats and runs without an active task are stopped but not restarted. The option is unavailable while the action ledger shows an external action in progress; actions an agent did not record there are not detected, so check the listed tasks first.

The choice also holds in automatic mode. The router moves the agent away only when the new model hits a limit, and back once it is available. Editing the agent's preferred provider in Settings overrides an earlier manual choice. When a switch changes the CLI, the agent gets back the settings it last used with that CLI, such as its sandbox, tool limits and extra arguments. An explicit `dangerouslySkipPermissions: false` is kept on every switch. It takes effect only with `engine: "cli"`: Paperclip's default ACP engine ignores it and approves every tool call unless `permissionMode` is `approve-reads` or `deny-all`. An agent that was sandboxed on Codex therefore has no equivalent limit on Claude by default. Manual switching is disabled in observe mode.

## Upgrade

1. `git pull`, `pnpm install`, `pnpm verify` in the plugin checkout. Bump the version in `package.json` for every release push.
2. For a local-path install, Paperclip reloads the rebuilt files. Confirm with `plugin inspect` that the new version is `ready`.
3. If new capabilities were added, the host requires an instance-admin upgrade approval under **Settings → System plugins**.
4. Configuration is versioned (`schemaVersion`). An unsupported stored version makes the router fall back to observe mode instead of failing.

## Rollback

- **Plugin version**: check out the previous tag, `pnpm verify`, and let Paperclip reload, or reinstall the earlier build. Plugin state and the audit table are kept.
- **A single switch**: use **Restore**, or roll back the agent's configuration revision in Paperclip (agent → configuration history).
- **Disable the router**: `paperclipai plugin disable srahmel.smart-router`. Paperclip continues unchanged and its own quota wait remains active. Agents keep their last configuration.
- **Uninstall**: `paperclipai plugin uninstall srahmel.smart-router` keeps state for a later reinstall. `--force` purges state and should only be used deliberately.

## Monitoring

See [scheduled run processing](maintenance.md) for checkpoints, visible failures and upstream scope handling.

- Smart Router page → Activity: failures, decisions, recoveries, switches, budget and ledger events
- Paperclip agent activity: one entry per failover-eligible failure and per switch
- `routing_events` table in the plugin namespace: durable audit history
- Worker logs (Paperclip plugin logs): handler errors, all redacted

## Controlled live smoke test

Do this only after the security review and with approval for one non-critical agent:

1. Pick an idle agent with an approved fallback.
2. In Settings, add an `agentPolicies` entry for that agent with `"preferredProvider"` set to the approved fallback. No quota is consumed and no outage needs to be simulated. The agent row shows a **Restore** recommendation to that provider.
3. Click it. Verify the new configuration revision in Paperclip, then run one manual heartbeat.
4. Remove the policy entry and roll the agent back to its previous configuration revision in Paperclip. Confirm the configuration matches the revision from before the test.

Disabling a provider only removes it from fallback selection. Agents that already run on it keep running and are not offered a failover.

## Check which CLIs are available

Open the **Providers** tab. One table shows each CLI's live state:

- **Status** and **Limit**: what the router learned from Paperclip's runs, including cooldowns and reset times.
- **Login**: Paperclip's quick login check. It reads local state only. For Codex it sees the login that agent runs use, so a missing login stops the router from choosing Codex until a login is found again or a run succeeds.
- **Full test**: Paperclip's environment test. It checks the command and the login and sends one small request, so it runs only after you confirm. When Paperclip skips the request, the reason is shown.

Local agent runs use the **command-line login on the Paperclip host**, not a login in the Claude or ChatGPT desktop apps. Sign each CLI in once as the user who runs Paperclip, for example `claude auth login` for Claude Code, then run **Full test**. A passing Full test lifts a login block at once; a failing one blocks the CLI. Paperclip's quick check cannot see Claude's host login, so for Claude the Login column says "checked by agent runs" until a Full test or a real run decides.

To install another CLI such as Gemini, install and sign in to it on the Paperclip host, then run **Full test** and enable its provider in Settings.

