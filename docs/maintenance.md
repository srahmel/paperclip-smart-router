# Scheduled run processing

The existing minute job is the only source of terminal run observations. It reads a small projection from the already authorized `public.heartbeat_runs` table for each company. The router no longer subscribes to run notifications. It does not create an alternate scheduler, request extra access, or call a provider to check quota.

## What to check

1. Compare package, runtime manifest, plugin registry and the overview version. Check the mode, API key status and last successful check on the router page.
2. Inspect several consecutive **scheduled** maintenance results with ongoing agent traffic. A ready registry entry or a successful manual check alone says little about the scheduler. Check the worker's `maintenance` state for the latest successful time, processed count and redacted error.
3. Match a provider failure in the host to `routing_events` by company and run ID. A cancelled `provider_limit_wait` records a wait. Only a reported reset counts as a provider reset. A host recheck time is not a reset.
4. Verify the decision, the agent's revisions, its current adapter and model, and the exact successor's `retry_of_run_id`. Check the action ledger before reconciling any uncertain outcome. Never trigger a quota failure to test the plugin.

The dashboard and all router tabs show an error on a failed check or after three minutes without success. The worker reports degraded health. The host's registry health endpoint can still show ready. If state storage itself is unavailable the worker retains the error in memory and rejects the scheduled job. The next complete pass clears the warning.

## Processing and recovery

- Each company starts at worker activation on its first installation of this feed. Earlier history is evidence for a read-only investigation. Never replay it into live routing. Later worker restarts use the persisted checkpoint.
- Read completions in time and ID order with a two-minute overlap for late commits. Store the run receipt with the provider state. A batch processes at most 100 records. A backlog holds the sweep and raises a visible error until subsequent checks drain it. Failures over 15 minutes old remain auditable without starting a new cooldown or retry.
- The worker queues provider failure and decision records with the state write. If publication fails, the next check publishes them again using the same audit IDs. Both the UI history and database suppress duplicates. Only an individual RPC rejected before dispatch for a missing scope is retried. A complete sweep is never retried after a partial write.
- A model-specific 429 cools down that model. Repeated rate limits use the configured circuit threshold and window and the existing model selection order. A successful run on another model cannot clear this model's cooldown. Work started before the latest failure cannot establish recovery, even when it finishes later. A changed model or host-managed connection is not charged for a different run's failure.
- Before an automatic switch the worker rechecks policy, capability requirements and running work. A retry also requires an open assigned task, matching original task context, no newer attempt or previous retry, and no pending or ambiguous ledger actions. The router records intent before asking Paperclip to retry. It only records success for a matching successor. If the receipt is missing, check the host's records before resuming manually. A manual switch no longer starts a generic fresh session.
- A configured model may be refused by the current account. A refusal blocks that model for the configured interval. Other models remain eligible. The router never enrolls a new model or changes a subscription. An agent's unlisted original model can only be selected as its saved return target.
- Paperclip owns any existing scheduled retry. The issue-level retry-now operation cannot pin a specific run, so the router leaves the host's schedule intact. An unresolved external action in the router ledger prevents the router from sending a new retry. The plugin cannot veto retries that Paperclip has already scheduled independently.

## Host issue and proposed upstream fix

Two independent host paths can make a plugin appear healthy while losing work.

1. In the older local reload path, `plugin-lifecycle.ts` awaited a bare `handle.restart()` and then emitted `plugin.worker_stopped`. The disposer in `plugin-host-service-cleanup.ts` clears the scoped event bus in `plugin-host-services.ts`. This can clear the new worker's subscriptions after setup. An observed bare reload preceded a stretch of successful minute jobs without the expected failure events. Delivery was not logged per notification, so the exact loss of each message cannot be proven retrospectively. The current local watcher uses the runtime loader. Upstream should dispose the old generation before initialization, bind cleanup to the worker generation and test delivery after reload.
2. `plugin-host-services.ts` sends `onEvent` as a notification. In `plugin-worker-manager.ts`, `notify` registers a company invocation for up to 15 minutes without a completion acknowledgement. `plugin-job-scheduler.ts` calls `runJob` with a job payload and no company invocation. While another invocation is active, `contextForWorkerMessage` rejects unscoped instance state, company listing and database RPCs. Ordinary run traffic can keep this condition true indefinitely. A 33-second retry loop cannot resolve it.

Upstream should settle event scopes on handler completion, with an expiry for abandoned notifications. Give scheduled jobs an explicit host-issued, capability-limited execution context. Keep company isolation, agent-origin restrictions and denial of missing, expired or forged IDs. Test overlapping events, jobs, board requests and agent tools, including negative cross-company cases. No host patch or synthetic invocation ID is required by this plugin.
