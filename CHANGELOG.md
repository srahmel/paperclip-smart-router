# Changelog

## 0.8.4 – 2026-12-22

- Correct the description of `dangerouslySkipPermissions`: it takes effect only with `engine: "cli"`. Paperclip's default ACP engine ignores it and approves everything unless `permissionMode` says otherwise. No change in behavior.

## 0.8.3 – 2026-12-22

- Keep an explicit `dangerouslySkipPermissions: false` when a switch changes the CLI. It was dropped on the way to Claude. The router now sends it with every CLI change and does not confirm a switch to Claude that lost it.

## 0.8.2 – 2026-12-22

- Wait up to five minutes for a stopped run to end. The dialog gave up after one minute, which left the stopped task without a restart when a CLI shut down slowly.

## 0.8.1 – 2026-12-22

- Keep the agent's own CLI settings when a switch changes the CLI. Paperclip drops them and turns the Codex sandbox bypass on when it is not given, so a manual switch back, or an automatic return for an agent with API-only access bindings, lost tool limits and could loosen the sandbox. The router now sends the settings from the agent's last use of that CLI and refuses to switch if the history cannot be read.
- Keep the list of running tasks in the switch dialog current. It was loaded only when the dialog opened, so a task that started afterwards was missing.
- Fall back to **Let them finish** when another run appears after **Stop and continue** was chosen, so nothing unseen is stopped.

## 0.8.0 – 2026-12-22

- Switch one, several or all agents by hand: choose provider and model from a dropdown, see the affected running tasks, then confirm. Models that cannot be used now are disabled with the reason.
- Running tasks finish on the old model by default. Optionally stop them and restart their tasks on the new model. This is refused while an external action is in progress.
- Keep a manual choice in automatic mode. The router leaves it only for a limit and returns to it afterwards; a later edit of the agent's preferred provider takes precedence.

## 0.7.21 – 2026-12-17

- Check the original task for progress after host and router retries, and ignore stale provider schedules once the retry starts.
- Reuse an existing open routing incident when the same task fails again.
- Include the Gemini capability checks from 0.7.20 in the combined release.

## 0.7.20 – 2026-12-16

- Explain Gemini's missing per-agent ACP connector verification separately from its unsupported managed-MCP contract. Global capability declarations cannot bypass these checks in selection, model failover, manual switching or recovery.
- Recognize the observed Gemini ACP session-initialization authentication failure without reclassifying arbitrary session failures or task text.
- Add simulated Gemini failover, exactly-once recovery, live-work and external-action safety coverage. Record the inconclusive real ACP connector probe; no connector grant is enabled.

## 0.7.19 – 2026-12-16

- Keep coordinator help issues out of automatic task retries, including renamed incidents and retries already queued before an upgrade.
- Preserve recovery of the original interrupted task across a restart and check that it resumes only once.

## 0.7.18 – 2026-12-16

- Match Claude model aliases against the adapter recorded by Paperclip. Detect the five-hour allowance after a switch.
- Follow task recovery through its actual process start and output. Show the next action for a host wait, setup failure, review or unresolved retry.
- Use Paperclip's exact retry for a terminal native retry on a different adapter when the task and execution gates allow it. Keep one attempt per verified chain and preserve existing host retries and recorded external actions.

## 0.7.17 – 2026-12-16

- Report recovery only after checking remaining provider limits. Keep an unstarted Paperclip wait from blocking a different adapter and link it to the original run.

## 0.7.16 – 2026-12-16

- Keep checking API access while blocked tasks are pending. Verify access before recording a retry attempt.
- Keep repeated model refusals from disabling other models on the same connection.

## 0.7.15 – 2026-12-16

- Check when a successful run started before clearing a newer limit. Overlapping work can finish after a failure without proving that new work is accepted.

## 0.7.14 – 2026-12-16

- Read terminal heartbeat runs in order during scheduled maintenance. Save company checkpoints and replay unconfirmed audit writes without counting a provider failure twice. Drop the event subscription permission.
- Recognize the adapter's exhausted HTTP 429 retries. Respect model-specific cooldowns and reported provider resets. Keep task and agent capability checks through failover and recovery.
- Use one guarded retry path. Check live work, task ownership, newer runs and the action ledger. Record the attempt before sending and require a matching successor. Manual switches leave retry selection to Paperclip.
- Show failed and overdue checks on the router page and dashboard. Report degraded worker health and the time of the last successful check.

## 0.7.13 – 2026-12-15

- Show which alternative providers are eligible for each agent and why enabled alternatives are excluded.
- Retry a scheduled check that overlaps another Paperclip invocation. Show persistent maintenance errors on the Agents tab.

## 0.7.12 – 2026-12-15

- Retry transient host errors and refresh a stale configuration before switching. Check the saved configuration when a write response is lost.
- Repair a missing API-only binding in the exact revision the router wrote and resume the interrupted run after verification. A concurrent configuration edit takes precedence.
- Escalate an interrupted run to an internal, high-priority Paperclip task when automatic recovery cannot continue. The follow-up leaves the original task assigned and open.
- Retry the interrupted run when a provider becomes eligible again after a period with no available fallback.

## 0.7.11 – 2026-12-15

- Keep an agent's existing API-only secret bindings during automatic and confirmed provider switches. Verify the saved bindings before recording success or retrying the interrupted run.
- Return agents with current or historical API-only bindings through the revision-checked provider update. The update carries the current grants and preserves explicit revocations.

## 0.7.10 – 2026-12-14

- In automatic mode, keep task runs blocked by host CLI authentication eligible for an exact retry when a compatible connection becomes available. Recoveries can trigger the retry immediately, including when the existing provider accepts work again.
- Verify that the failed run still owns the open task before retrying. Leave newer attempts, private conversations, and unresolved external actions to Paperclip and their owners.
- Retry the maintenance job once when it conflicts with another invocation's scope. Persistent errors remain visible in Paperclip's job history.

## 0.7.9 – 2026-12-14

- Reconcile the router's active-run cache with Paperclip before switching and during maintenance. Completed runs cannot block failover after a missed end event, and live runs remain protected even if their start event was missed.

## 0.7.8 – 2026-12-13

- Recognize Claude's account-wide five-hour allowance limit in the typed ACP terminal record even when Paperclip reports `acpx_turn_failed`. Context limits and task budgets keep their existing behavior.

## 0.7.7 – 2026-12-11

- Docs: the failover JSON example lists `restoreAfterUnknownResetSec`. Verified on Windows and on Linux (node:24-slim): 80 tests pass, typecheck and build succeed.

## 0.7.6 – 2026-12-11

- When the provider reported no reset time, the router now waits `restoreAfterUnknownResetSec` (default 4 hours, "Wait before moving back when no reset time was reported" in Settings) after the failover before moving agents back. Before, it moved them back as soon as the guessed one-hour cooldown ended, often onto a CLI that was still limited. A reported reset time still allows an immediate restore once it has passed.

## 0.7.5 – 2026-12-11

- **Full test** is now trusted for every CLI: a failing one blocks the CLI, and a passing one lifts a login block (also one set by a failed run) without **Mark fixed**.
- Docs: local runs need the CLI signed in on the Paperclip host (for Claude: `claude auth login`); a login in the desktop apps does not count. This replaces the 0.7.1 claim that Claude needs no setup.

## 0.7.4 – 2026-12-11

- The refused-model rule from 0.7.3 now applies whatever error code Paperclip assigns (it also uses `configuration_incomplete`).

## 0.7.3 – 2026-12-11

- Fixed: a model the account cannot use (Codex: "The '…' model is not supported when using Codex with a ChatGPT account", reported by Paperclip only as `adapter_failed`) is now recognised. The router marks the model unavailable for every agent on that subscription and moves on, instead of counting it as a task failure.

## 0.7.2 – 2026-12-11

- Fixed: a limit on the whole subscription (Codex: "You've hit your usage limit … purchase more credits") now blocks the whole CLI, so agents move to the next CLI instead of another model on the same exhausted account. Before, it was treated as a limit on one model.
- Reset times that the provider writes into its error message ("try again at Dec 13th, 2026 8:43 AM", "try again in 2 hours") are now used. Before, the router assumed a one-hour cooldown and then treated the exhausted CLI as available again.

## 0.7.1 – 2026-12-11

- Claude works as a fallback without setup again. Local Claude runs use the host user's Claude login, which Paperclip's quick check and environment test cannot see, so those checks no longer block Claude; real runs decide. A block set by 0.7.0 is lifted automatically on the next check. Codex keeps its login check.
- This reverts the Claude part of the 0.7.0 login change.

## 0.7.0 – 2026-12-11

- **Settings tab is now a form**: switching mode, Paperclip API key, priorities, CLIs (on/off, capabilities, what every fallback needs), models, timing and limits, paid API budget. One save bar for everything; the full JSON is under a collapsed **Advanced** section.
- Tidier API key section: labelled fields, details folded into "Which key is needed?".
- **Providers tab** shows one table: status, login, limit, last failure, **Full test** and **Mark fixed** per CLI. The separate CLI table and the enable/disable buttons are gone; switching a CLI on or off is a setting.
- Fixed: Paperclip's "no login" signal for Claude is now trusted. It describes the login Paperclip agents use, which is separate from a login in the user's own profile. 0.3.0 wrongly ignored it.
- Fixed: the Full test summary shows why Paperclip skipped the test request, and a missing API key alone no longer counts as "not signed in".

## 0.6.0 – 2026-12-11

- **Linux and macOS support for the setup**: new cross-platform `scripts/enable-auto-switch.mjs` (Node.js). `enable-auto-switch.ps1` is now a thin Windows wrapper around it. Verified on Linux: install, typecheck, tests and build.
- Moved the router to its plugin page, **Settings → Plugins → Smart Router**, instead of a separate Company Settings entry.
- Because a plugin page replaces Paperclip's generated settings form, the Settings tab now has **Paperclip API key for automatic switching**: pick the secret that holds the board key and set the API address. Only secret names are read.

## 0.5.0 – 2026-12-11

- Moved the Smart Router page to **Company Settings → Smart Router** (`/company/settings/smart-router`) and removed the workspace page and sidebar link. The dashboard widget links to the new place.
- The plugin now requests `instance.settings.register` instead of `ui.page.register` and `ui.sidebar.register`. Because it adds a capability, Paperclip requires a soft uninstall and reinstall to upgrade; plugin data is kept.

## 0.4.1 – 2026-12-11

- A key that Paperclip rejects now shows the same clear message when a switch is pending, not only during the background check. It says to use a Paperclip board API key, not a provider key.

## 0.4.0 – 2026-12-11

- Added a **Priorities** editor on the Settings tab:
  - Drag or use arrows to order the CLIs.
  - Add per-agent overrides, picking the agent by name, with its own CLI order and the CLI and model to return to.
  - Edit task rules that prefer CLIs by keyword.
  - Changes go into the configuration editor and apply on save. Capability requirements in existing policies and rules are kept.
- In automatic mode the worker now checks the API key every ten minutes with one read-only call. The Agents tab shows whether the key works, or that Paperclip rejected it, before the first limit is reached.

## 0.3.0 – 2026-12-11

- Added **CLIs on this Paperclip** on the Providers tab. It shows which agent CLIs Paperclip supports and has enabled, each CLI's model count, and Paperclip's quick login check, which runs no command and sends no model request.
- A CLI whose login is missing on this host is no longer chosen as a fallback. The block lifts when a login is found again or a run succeeds. Only checks that read the host CLI login can set it: today that is Codex. For Claude, Paperclip checks only a login stored in Paperclip, so the panel says the host login was not checked.
- Added **Full test** per CLI. It runs Paperclip's environment test, which sends one small request, and only after the operator confirms.
- Lists CLIs that Paperclip supports but the router does not use yet.

## 0.2.1 – 2026-12-11

- Added **Detect models** on the Settings tab. It reads the models Paperclip reports for each CLI and lets the operator tick and order the models the router may use. Changes go into the configuration editor and apply on save.

## 0.2.0 – 2026-12-10

- Added automatic switching (`"mode": "auto"`). When a model or CLI reaches a limit, idle agents move to the next target without an operator click, and the interrupted run is retried on the new model. Agents return to their original model and CLI once the limit resets, by exact rollback to the recorded configuration revision.
- Added model-level failover. Limits are tracked per model where `modelFailover` is on, and an agent moves to the next model of the same CLI before another CLI. Codex now lists `gpt-6.2-sol` and `gpt-5.6-sol`.
- Agents that share a limited subscription are moved proactively, before their own next run fails.
- Automatic mode uses a dedicated, expiring board API key stored as a Paperclip secret (`scripts/enable-auto-switch.ps1`). New capabilities: `secrets.read-ref`, `companies.read`. Without a key, switching stays manual.
- Anti-flapping now caps all switches per hour (default 4) and delays only restores by the minimum interval, so an agent on a limited model is never left waiting.
- The maintenance job runs every minute.

## 0.1.1 – 2026-12-10

- Fixed: a provider that is disabled for fallback selection (such as the default local Ollama entry) no longer triggers failover recommendations for agents that deliberately run on it.

## 0.1.0 – 2026-12-10

First MVP release.

- Classifies provider quota, rate-limit, authentication, model and availability failures from Paperclip run records. Task failures are kept separate.
- Shared per-subscription quota and cooldown state, a provider circuit breaker and automatic reactivation after cooldowns. Reset times are never invented.
- Deterministic, capability-aware fallback selection with seven routing strategies, per-agent policies and task rules.
- Operator-confirmed failover and restore through Paperclip's revisioned agent configuration API, with anti-flapping holds. Running tasks are never interrupted.
- Action ledger agent tools with reconciliation of ambiguous external actions.
- Paid-API budget reservations (paid fallback disabled by default).
- Smart Router page, sidebar link and dashboard widget; versioned configuration editor.
- Redacted routing audit log in the plugin database namespace.
