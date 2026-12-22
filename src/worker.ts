import { definePlugin, runWorker, type PluginContext, type PluginHealthDiagnostics } from "@paperclipai/plugin-sdk";
import { collectRuns, isScopeConflict, scoped, type RunResult } from "./run-feed.ts";
import { getRecoveryRows, issueKey, latestRecoveryRun, matchesRunAdapter, recoveryStatus } from "./recovery.ts";
import { RecoveryChecks, matchesContinuation } from "./recovery-checks.ts";
import { effectivePolicy } from "./core/select.ts";
import { AdapterVerificationError } from "./core/adapter-transition.ts";
import { ConfigError, modelOf } from "./core/config.ts";
import { LedgerError } from "./core/ledger.ts";
import { redactText } from "./core/redact.ts";
import { isRoutingIncidentTask, RouterService, type AgentSnapshot } from "./core/service.ts";
import type { DocumentStore } from "./core/store.ts";
import { PlanError } from "./core/switch-plan.ts";
import type { RoutingEvent, SwitchKind } from "./core/types.ts";
import { HostApi, HostApiError } from "./host-api.ts";
import manifest, { JOB_MAINTENANCE, TOOL_BEGIN, TOOL_CHECK, TOOL_COMPLETE } from "./manifest.ts";

let health: () => PluginHealthDiagnostics = () => ({ status: "ok", message: "Starting Smart Router" });

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROVIDER_ID = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const MODEL = /^[A-Za-z0-9._:/-]{1,100}$/;
class AgentBusy extends Error {}

function routingTask(issue: { title: string }) {
  const labels = (issue as { kvLabels?: Record<string, string> }).kvLabels;
  return { title: issue.title, labels: labels?.["smart-router-incident"] === "true" ? ["smart-router-incident"] : [] };
}

/** Plugin state (PostgreSQL) as the router's document store. */
function stateStore(ctx: PluginContext): DocumentStore {
  const key = (stateKey: string) => ({ scopeKind: "instance" as const, namespace: "smart-router", stateKey });
  return {
    get: (k) => scoped(() => ctx.state.get(key(k))),
    set: (k, v) => scoped(() => ctx.state.set(key(k), v)),
  };
}

function toSnapshot(agent: unknown): AgentSnapshot | null {
  if (!agent || typeof agent !== "object") return null;
  const a = agent as Record<string, unknown>;
  if (typeof a.id !== "string" || typeof a.companyId !== "string" || typeof a.adapterType !== "string") return null;
  const runtime = a.runtimeConfig as { aiConnection?: unknown } | null | undefined;
  const adapter = a.adapterConfig as Record<string, unknown> | undefined;
  return {
    id: a.id,
    companyId: a.companyId,
    name: typeof a.name === "string" ? a.name : undefined,
    reportsTo: typeof a.reportsTo === "string" ? a.reportsTo : null,
    adapterType: a.adapterType,
    adapterConfig: a.adapterConfig,
    hasManagedAiConnection: !!runtime?.aiConnection,
    requires: [
      ...(adapter?.managedMcpOnly === true ? ["managed_mcp" as const] : []),
      ...(adapter?.search === true ? ["web_search" as const] : []),
    ],
    status: typeof a.status === "string" ? a.status : undefined,
  };
}

function requireUser(actor: { type?: string; userId?: string | null } | null | undefined): string {
  if (!actor || actor.type !== "user" || !actor.userId) throw new Error("Board user access required.");
  return actor.userId;
}

function str(params: Record<string, unknown>, key: string, re?: RegExp): string {
  const v = params[key];
  if (typeof v !== "string" || !v || (re && !re.test(v))) throw new Error(`Invalid ${key}.`);
  return v;
}

const switchKind = (value: unknown): SwitchKind => (value === "restore" || value === "manual" ? value : "failover");

/** Errors returned to the UI are redacted and never include stack traces. */
function publicError(err: unknown): Error {
  if (err instanceof ConfigError || err instanceof PlanError || err instanceof LedgerError) return new Error(err.message);
  return new Error(redactText(err instanceof Error ? err.message : "Request failed", 300));
}

const plugin = definePlugin({
  async setup(ctx) {
    const started = new Date();
    const store = stateStore(ctx);
    const checks = new RecoveryChecks(store);
    const service = new RouterService({
      store,
      onEvent: async (event: RoutingEvent) => {
        await scoped(() => ctx.db.execute(
          `INSERT INTO ${ctx.db.namespace}.routing_events (id, occurred_at, type, company_id, agent_id, provider_id, run_id, summary, detail) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb) ON CONFLICT (id) DO NOTHING`,
          [event.id, event.at, event.type, event.companyId, event.agentId, event.providerId, event.runId, event.summary, JSON.stringify(event.detail)],
        ));
      },
      log: (level, message, meta) => ctx.logger[level](message, meta),
    });

    const getAgent = async (agentId: string, companyId: string) => {
      try {
        return toSnapshot(await scoped(() => ctx.agents.get(agentId, companyId)));
      } catch (err) {
        if (isScopeConflict(err)) throw err;
        ctx.logger.warn("agent lookup failed", { agentId, error: redactText(String(err), 200) });
        return null;
      }
    };

    const reconcileRunningRuns = (companyId: string, agentIds: string[]) =>
      service.reconcileRunningRuns(companyId, agentIds, () => scoped(() => ctx.db.query<{ agentId: string; runId: string }>(
        `SELECT agent_id AS "agentId", id AS "runId" FROM public.heartbeat_runs
          WHERE company_id = $1 AND agent_id = ANY(string_to_array($2, ',')::uuid[]) AND status = 'running'`,
        [companyId, agentIds.join(",")],
      )));

    // ------------------------------------------------------ automatic mode

    type AutoAction = Awaited<ReturnType<RouterService["autoActions"]>>[number];
    type RecoveryRetry = Awaited<ReturnType<RouterService["readyRecoveryRetries"]>>[number];

    /** API client for one company, or the reason automatic switching is unavailable. */
    const hostApi = async (companyId: string): Promise<{ api: HostApi } | { error: string }> => {
      try {
        const cfg = await scoped(() => ctx.config.get(companyId));
        const ref = cfg.paperclipApiKey;
        if (!ref || typeof ref !== "object") return { error: "No Paperclip API key is configured in the plugin settings." };
        // The key is resolved once per operation and kept only in this closure.
        let key: Promise<string> | null = null;
        const api = new HostApi(String(cfg.paperclipApiBase ?? "http://127.0.0.1:3100"), () =>
          (key ??= scoped(() => ctx.secrets.resolve(ref as Parameters<typeof ctx.secrets.resolve>[0], { companyId, configPath: "paperclipApiKey" }))));
        return { api };
      } catch (err) {
        if (isScopeConflict(err)) throw err;
        return { error: err instanceof HostApiError ? err.message : "The plugin settings could not be read." };
      }
    };

    const describeTarget = (providerId: string | null, model: string | null) => `${providerId ?? "unknown"}${model ? ` / ${model}` : ""}`;

    const executeAuto = async (api: HostApi, companyId: string, action: AutoAction) => {
      const fresh = await getAgent(action.agent.id, companyId);
      // The agent changed since the plan was made (e.g. edited by a person): re-plan next time.
      if (!fresh || fresh.adapterType !== action.agent.adapterType || modelOf(fresh) !== modelOf(action.agent)) return false;
      const [current] = await service.autoActions(companyId, [fresh]);
      if (!current || current.kind !== action.kind || current.toProviderId !== action.toProviderId || current.toModel !== action.toModel) return false;

      const before = await api.latestRevisionId(fresh.id);
      if (action.kind === "restore" && action.restoreRevisionId && (!action.expectedRevisionId || before !== action.expectedRevisionId)) {
        await service.abandonHome(companyId, fresh, "The agent's configuration was changed after the automatic switch, so it is not restored automatically.");
        return false;
      }
      if (await reconcileRunningRuns(companyId, [fresh.id])) return false;
      await api.switchAdapter({ ...fresh, model: modelOf(fresh) }, action.patch,
        action.kind === "restore" ? action.restoreRevisionId : null, async () => {
          if (await reconcileRunningRuns(companyId, [fresh.id])) throw new AgentBusy();
        });
      const applied = await api.latestRevisionId(fresh.id).catch(() => null);
      const record = await service.recordSwitch({
        companyId,
        agent: fresh,
        fromProviderId: action.fromProviderId,
        toProviderId: action.toProviderId,
        fromModel: action.fromModel,
        toModel: action.toModel,
        kind: action.kind,
        restoreRevisionId: action.kind === "failover" ? before : action.restoreRevisionId,
        appliedRevisionId: applied,
        actorUserId: null,
        automatic: true,
        reason: action.reason,
      });
      await ctx.activity.log({
        companyId,
        entityType: "agent",
        entityId: fresh.id,
        message: `Smart Router: ${action.kind === "restore" ? "returned" : "switched"} automatically from ${describeTarget(record.fromProviderId, record.fromModel)} to ${describeTarget(record.toProviderId, record.toModel)}. ${action.reason}`,
        metadata: { ...record },
      }).catch(() => ctx.logger.warn("could not mirror the verified switch to agent activity", { agentId: fresh.id }));
      return true;
    };

    const retryInterruptedRun = async (api: HostApi, companyId: string, retry: RecoveryRetry) => {
      const { agent, issueId, runId } = retry;
      const fresh = await getAgent(agent.id, companyId);
      if (!fresh || fresh.adapterType !== agent.adapterType || modelOf(fresh) !== modelOf(agent)) return;
      if (await reconcileRunningRuns(companyId, [agent.id])) return;
      const [issue, latest] = await Promise.all([
        scoped(() => ctx.issues.get(issueId, companyId)),
        latestRecoveryRun(ctx, companyId, issueId),
      ]);
      // Retire incident retries persisted by older versions and defer to newer native attempts.
      if (!issue || isRoutingIncidentTask(routingTask(issue)) || issue.assigneeAgentId !== agent.id || issue.conversationAgentId ||
          ["done", "cancelled"].includes(issue.status) || latest?.id !== runId || latest.agentId !== agent.id ||
          latest.contextIssueId !== issueId || latest.status !== "failed") {
        await service.finishRecoveryRetry(retry, false);
        return;
      }
      if (issue.status !== "todo" && issue.status !== "in_progress") return;
      if (latest.hasLiveRun || latest.unsafeLineage ||
          (latest.retryOfRunId && (!latest.boundedNativeRetry || latest.adapterType === fresh.adapterType))) return;
      if (!(await service.readyRecoveryRetries(companyId, [fresh])).some((ready) => ready.runId === runId)) return;
      // Check the host's current recovery hold without resolving it.
      const execution = await api.issueExecution(issueId);
      if (execution?.runId !== runId || execution.agentId !== agent.id ||
          execution.recoveryAction || execution.execution?.phase !== "failed") return;
      if (await reconcileRunningRuns(companyId, [agent.id])) return;
      if (!await service.claimRetry(retry)) return;
      const successor = await api.retryFailedRun(agent.id, runId);
      if (!successor) {
        throw new Error("Paperclip skipped this retry. Check the current task before resuming.");
      }
      await checks.track(companyId, issueId, agent.id, runId, successor);
      await service.finishRecoveryRetry(retry, successor);
    };

    /** Turns a Paperclip API failure into an operator-facing message; a rejected key gets a clear hint. */
    const describeApiError = (err: unknown, prefix: string) => {
      const status = err instanceof HostApiError ? err.status : 0;
      const raw = err instanceof Error ? err.message : "";
      if (status === 401 || status === 403 || /token did not verify|unauthori[sz]ed/i.test(raw)) {
        return `Paperclip rejected the API key${status ? ` (HTTP ${status})` : ""}. It must be a Paperclip board API key (created with scripts/enable-auto-switch.mjs), not an OpenAI, Anthropic or other provider key.`;
      }
      return `${prefix}: ${raw ? redactText(raw, 200) : "error"}`;
    };

    const escalateRouting = async (api: HostApi | null, agent: AgentSnapshot, issueId: string | null, runId: string | null, reason: string) => {
      if (!issueId || !runId || !UUID.test(issueId) || !UUID.test(runId)) return;
      const { companyId } = agent;
      try {
        const issue = await ctx.issues.get(issueId, companyId);
        if (!issue || issue.assigneeAgentId !== agent.id || issue.conversationAgentId ||
            ["done", "cancelled"].includes(issue.status) || isRoutingIncidentTask(routingTask(issue))) return;
        const key = { scopeKind: "issue" as const, scopeId: issue.id, namespace: "smart-router", stateKey: "routing-incident" };
        const receipt = await ctx.state.get(key) as { runId?: string; incident?: string } | null;
        if (receipt?.runId === runId && (receipt.incident || !api)) return;
        // Native retries acquire new run IDs. Keep the existing help request
        // until its closure is confirmed, even across a worker restart.
        if (receipt?.incident && (!api || !await api.incidentClosed(companyId, receipt.incident))) return;
        if (receipt?.runId && !api) return;
        const manager = agent.reportsTo && agent.reportsTo !== agent.id ? await getAgent(agent.reportsTo, companyId) : null;
        const agentName = redactText(agent.name ?? "the assigned agent", 100).replace(/[\r\n]/g, " ");
        if (api) {
          const incident = await api.openRoutingIncident({ companyId, agentId: agent.id, agentName, runId, issueId,
            previousIncident: receipt?.incident,
            managerId: manager && !["terminated", "paused"].includes(manager.status ?? "") ? manager.id : null, reason }).catch((err) => {
              ctx.logger.warn("could not create routing incident", { issueId, error: describeApiError(err, "Paperclip could not create the follow-up") });
              return null;
            });
          if (incident) {
            await ctx.state.set(key, { runId, incident });
            await ctx.activity.log({ companyId, entityType: "issue", entityId: issue.id,
              message: `Smart Router escalated the interrupted run in ${incident}. ${reason}` });
            return;
          }
        }
        if (receipt?.runId) return;
        // The plugin channel remains usable when the board credential fails.
        await ctx.issues.createComment(issue.id, `Smart Router needs help for ${agentName}. ${reason} Check the agent's routing and existing access before retrying.`, companyId);
        await ctx.state.set(key, { runId });
        await ctx.activity.log({ companyId, entityType: "issue", entityId: issue.id, message: `Smart Router requires attention. ${reason}` });
      } catch (err) {
        ctx.logger.error("could not deliver routing escalation", { issueId, error: redactText(String(err), 200) });
      }
    };

    const inspectRecoveries = async (companyId: string) => {
      const config = await service.config();
      if (config.mode !== "auto") return;
      let access: ReturnType<typeof hostApi> | undefined;
      const api = () => access ??= hostApi(companyId);
      await checks.inspect(companyId, {
        rows: batch => getRecoveryRows(ctx, companyId, batch),
        evidence: async row => {
          const issue = await scoped(() => ctx.issues.get(row.issueId, companyId));
          if (!issue || issue.conversationAgentId || isRoutingIncidentTask(routingTask(issue))) return null;
          const client = await api();
          if ("error" in client) throw new Error("Task evidence unavailable");
          return client.api.taskEvidence({ companyId, issueId: row.issueId, agentId: row.agentId,
            runId: row.runId, processStartedAt: row.processStartedAt!, finishedAt: row.finishedAt! });
        },
        notify: async (check, reason, row) => {
          const { issueId, agentId, sourceRunId } = check;
          ctx.logger.warn(reason, { companyId, issueId, sourceRunId, runId: check.runId });
          // A routing follow-up is safe only for an idle, still assigned terminal run.
          if (!row || !matchesContinuation(row, check.expected) ||
              !["succeeded", "failed", "timed_out", "interrupted"].includes(row.status)) return;
          const issue = await scoped(() => ctx.issues.get(issueId, companyId));
          if (!issue || issue.assigneeAgentId !== agentId || issue.conversationAgentId ||
              !["todo", "in_progress"].includes(issue.status) || isRoutingIncidentTask(routingTask(issue)) ||
              effectivePolicy(config, agentId, routingTask(issue)).strategy === "manual") return;
          const owner = await getAgent(agentId, companyId);
          if (!owner || owner.status !== "idle" || owner.hasManagedAiConnection ||
              (await service.ledgerEntries(companyId, { issueId })).some(entry =>
                ["pending", "ambiguous", "succeeded", "resolved_done"].includes(entry.status))) return;
          const client = await api();
          if ("error" in client) return;
          const latest = await latestRecoveryRun(ctx, companyId, issueId);
          if (latest?.id !== row.runId || latest.hasLiveRun || latest.agentId !== agentId ||
              latest.contextIssueId !== issueId || await reconcileRunningRuns(companyId, [agentId])) return;
          const execution = await client.api.issueExecution(issueId);
          if (execution?.runId !== row.runId || execution.agentId !== agentId || execution.recoveryAction ||
              execution.execution?.phase !== (row.status === "succeeded" ? "completed" : "failed")) return;
          await escalateRouting(client.api, owner, issueId, sourceRunId, reason);
        },
      });
    };

    const KEY_CHECK_INTERVAL_MS = 10 * 60_000;
    const keyChecks = new Map<string, number>();
    /**
     * Checks the API key with one read-only call (an agent's configuration),
     * at most every ten minutes, so a missing or wrong key shows on the page
     * before the first limit is reached rather than when a switch fails.
     */
    const checkKey = async (companyId: string, agent: AgentSnapshot, api: HostApi) => {
      try {
        await api.configurationRevision(agent.id);
        keyChecks.set(companyId, Date.now());
        service.autoStatus = { ready: true, detail: `API key works (checked ${new Date().toISOString().slice(11, 16)} UTC).` };
      } catch (err) {
        if (isScopeConflict(err)) throw err;
        service.autoStatus = { ready: false, detail: describeApiError(err, "The API key could not be checked") };
      }
    };

    const sweeps = new Map<string, Promise<void>>();
    /** Applies switches and retries without overlapping sweeps for the same company. */
    const sweep = (companyId: string): Promise<void> => {
      const previous = sweeps.get(companyId) ?? Promise.resolve();
      const listAgents = async () => (await scoped(() => ctx.agents.list({ companyId, limit: 500 }))).map(toSnapshot).filter((a) => a !== null);
      const next = previous.catch(() => {}).then(async () => {
        const agents = await listAgents();
        await reconcileRunningRuns(companyId, agents.map((agent) => agent.id));
        if ((await service.config()).mode !== "auto") return;
        const actions = await service.autoActions(companyId, agents);
        let retries = await service.readyRecoveryRetries(companyId, agents);
        const checkDue = agents.length > 0 && Date.now() - (keyChecks.get(companyId) ?? 0) >= KEY_CHECK_INTERVAL_MS;
        if (!actions.length && !retries.length && !checkDue) return;
        const access = await hostApi(companyId);
        if ("error" in access) {
          service.autoStatus = { ready: false, detail: access.error };
          ctx.logger.warn("automatic routing unavailable", { reason: access.error, pending: actions.length + retries.length });
          for (const action of actions) await escalateRouting(null, action.agent, action.interruptedIssueId, action.interruptedRunId, access.error);
          for (const retry of retries) await escalateRouting(null, retry.agent, retry.issueId, retry.runId, access.error);
          return;
        }
        // A blocked task may remain pending indefinitely without using the API.
        if (!actions.length && checkDue) await checkKey(companyId, agents[0], access.api);
        let switched = false;
        for (const action of actions) {
          try {
            if (await executeAuto(access.api, companyId, action)) {
              switched = true;
              service.autoStatus = { ready: true, detail: "Last automatic switch succeeded." };
            }
          } catch (err) {
            if (err instanceof AgentBusy) continue;
            if (isScopeConflict(err)) throw err;
            const detail = describeApiError(err, "Automatic switch failed");
            service.autoStatus = { ready: false, detail };
            ctx.logger.error("automatic switch failed", { agentId: action.agent.id, error: detail });
            if (err instanceof AdapterVerificationError) {
              if (action.interruptedRunId) await service.withholdInterruptedRetry(action.agent.id, action.interruptedRunId);
              await service.recordAutoSkip(companyId, action.agent, err.message);
            }
            await escalateRouting(access.api, action.agent, action.interruptedIssueId, action.interruptedRunId, detail);
          }
        }
        if (switched) retries = await service.readyRecoveryRetries(companyId, await listAgents());
        for (const retry of retries) {
          try {
            await retryInterruptedRun(access.api, companyId, retry);
          } catch (err) {
            if (isScopeConflict(err)) throw err;
            const detail = describeApiError(err, "Paperclip could not queue the interrupted run");
            service.autoStatus = { ready: false, detail };
            await service.recordAutoSkip(companyId, retry.agent, detail);
            ctx.logger.warn("automatic run retry failed", { runId: retry.runId, error: detail });
            await escalateRouting(access.api, retry.agent, retry.issueId, retry.runId, detail);
          }
        }
      }).finally(() => {
        if (sweeps.get(companyId) === next) sweeps.delete(companyId);
      });
      sweeps.set(companyId, next);
      return next;
    };

    // Paperclip retains notification scopes long after handlers return. Scheduled reads
    // use durable run rows instead, through the same classifier and routing service.
    const ingest = async (run: RunResult, snapshot: AgentSnapshot | undefined) => {
      const { companyId, agentId, runId, issueId } = run;
      const staleContext = run.contextIssueId && issueId !== run.contextIssueId;
      const agent = !staleContext && snapshot && matchesRunAdapter(run, snapshot) ? snapshot : null;
      if (run.status === "succeeded") return service.recordRunSucceeded(run, agent);
      const issue = !staleContext && issueId && UUID.test(issueId) && run.status !== "cancelled"
        ? await scoped(() => ctx.issues.get(issueId, companyId)) : null;
      const result = await service.recordRunFailed(run, agent, issue ? routingTask(issue) : undefined);
      // An unstarted host wait often has no model. Observe its original source
      // without charging the current adapter or replaying the host schedule.
      const waitSource = result.classification.kind === "provider_wait" ? run.sourceRunId : null;
      if (snapshot && issueId && UUID.test(issueId) && UUID.test(runId) && run.contextIssueId === issueId &&
          (result.recoveryRetryPending || (waitSource && UUID.test(waitSource) &&
            (await service.config()).mode === "auto")) && !result.reconcile.length &&
          Date.now() - Date.parse(run.finishedAt) <= 15 * 60_000) {
        await checks.track(companyId, issueId, agentId, waitSource ?? runId);
      }
      for (const entry of result.reconcile) {
        if (entry.issueId && entry.issueId === issue?.id && issue.assigneeAgentId === agentId &&
            ["todo", "in_progress"].includes(issue.status) && !await reconcileRunningRuns(companyId, [agentId])) {
          await pauseForReconciliation(entry.issueId, entry.companyId, entry.summary, entry.key);
        }
      }
      if (!result.decision || !result.provider || !agent) return;
      const auto = (await service.config()).mode === "auto";
      const target = result.decision.selected ? describeTarget(result.decision.selected, result.decision.selectedModel) : null;
      await ctx.activity.log({
        companyId, entityType: "agent", entityId: agentId,
        message: target
          ? `Smart Router: ${result.provider.displayName} reported ${result.classification.kind.replace("_", " ")}. Next target: ${target}. ${auto ? "Checking automatic switch." : "Confirm the switch on the Smart Router page."}`
          : `Smart Router: ${result.provider.displayName} reported ${result.classification.kind.replace("_", " ")}. No eligible fallback. ${result.recoveryRetryPending ? "The router will retry the task when an eligible connection returns." : "Waiting until a provider becomes available."}`,
        metadata: { runId, kind: result.classification.kind, resetAt: result.classification.resetAt, recommended: target },
      }).catch(() => ctx.logger.warn("could not mirror failure to agent activity", { runId }));
      if (auto && !target && !result.reconcile.length && result.recoveryRetryPending && issue &&
          ["todo", "in_progress"].includes(issue.status)) {
        const access = await hostApi(companyId);
        await escalateRouting("api" in access ? access.api : null, agent, issueId, runId,
          "No eligible fallback is currently available. Smart Router will continue monitoring provider availability.");
      }
    };

    const pauseForReconciliation = async (issueId: string, companyId: string, summary: string, key: string) => {
      try {
        await ctx.issues.createComment(
          issueId,
          `Smart Router: the external action "${summary}" (key \`${key}\`) started in an interrupted run and its result could not be verified. The task is blocked for reconciliation. Check the target system, then resolve the action on the Smart Router page (completed or safe to retry) and unblock the task.`,
          companyId,
        );
        await ctx.issues.update(issueId, { status: "blocked" }, companyId);
      } catch (err) {
        ctx.logger.error("could not pause task for reconciliation", { issueId, error: redactText(String(err), 200) });
      }
    };

    type Monitor = { lastSuccess: string | null; error: string | null; processed: number };
    let monitor = (await store.get("maintenance")) as Monitor | null;
    const warning = () => monitor?.error ?? (Date.now() - Date.parse(monitor?.lastSuccess ?? started.toISOString()) > 180_000
      ? "No successful routing check in the last three minutes. Check the Paperclip job scheduler." : null);
    health = () => {
      const error = warning();
      return error ? { status: "degraded", message: error }
        : { status: "ok", message: `Smart Router ${manifest.version}. Last check: ${monitor?.lastSuccess ?? "waiting for schedule"}` };
    };

    ctx.jobs.register(JOB_MAINTENANCE, async () => {
      try {
        const companies = await scoped(() => ctx.companies.list());
        let processed = 0;
        for (const company of companies) {
          const agents = (await scoped(() => ctx.agents.list({ companyId: company.id, limit: 500 }))).map(toSnapshot);
          const byId = new Map(agents.filter((a): a is AgentSnapshot => a?.companyId === company.id).map((a) => [a.id, a]));
          processed += await collectRuns(ctx, service, company.id, started.toISOString(),
            (run) => ingest(run, byId.get(run.agentId)));
        }
        await service.tick();
        for (const company of companies) await sweep(company.id);
        for (const company of companies) await inspectRecoveries(company.id);
        const completed = { lastSuccess: new Date().toISOString(), error: null, processed };
        await store.set("maintenance", completed);
        monitor = completed;
      } catch (err) {
        const error = isScopeConflict(err)
          ? "Paperclip rejected maintenance: Missing or unknown invocation scope. Check activity and the next scheduled run."
          : redactText(err instanceof Error ? err.message : "Paperclip rejected the check.", 200);
        monitor = { lastSuccess: monitor?.lastSuccess ?? null, error, processed: 0 };
        ctx.logger.error("scheduled routing check failed", { error });
        // State itself may be unavailable. Health and overview must still show this error.
        await store.set("maintenance", monitor).catch(() => {});
        throw new Error(error);
      }
    });

    // ------------------------------------------------------------- UI data

    ctx.data.register("overview", async (params) => {
      const companyId = str(params, "companyId", UUID);
      const agents = (await ctx.agents.list({ companyId, limit: 500 })).map(toSnapshot).filter((a): a is AgentSnapshot => a !== null);
      return { ...(await service.overview(companyId, agents.filter((a) => a.status !== "terminated"))),
        maintenanceError: warning(), lastMaintenance: monitor?.lastSuccess ?? null, version: manifest.version };
    });
    ctx.data.register("events", async (params) => {
      const companyId = str(params, "companyId", UUID);
      return service.events({ companyId, limit: 100 });
    });
    ctx.data.register("recovery-status", async (params) => {
      const companyId = str(params, "companyId", UUID);
      const [rows, ledger, claims, watched] = await Promise.all([
        getRecoveryRows(ctx, companyId), service.ledgerEntries(companyId), service.recoveryClaims(companyId), checks.load(companyId),
      ]);
      return (await Promise.all(rows.filter((row) => UUID.test(row.issueId)).map(async (row) => {
        const [issue, agent] = await Promise.all([
          scoped(() => ctx.issues.get(row.issueId, companyId)),
          getAgent(row.agentId, companyId),
        ]);
        if (!issue || issue.conversationAgentId || isRoutingIncidentTask(routingTask(issue))) return null;
        const check = watched[row.sourceRunId];
        if (check?.issueId === row.issueId && check.agentId === row.sourceAgentId) {
          if (check.runId === row.runId && matchesContinuation(row, check.expected)) row.evidence = check.evidence;
          if (!row.evidence && (!check.runId || check.runId === row.runId)) row.review = check.review;
        }
        if (row.runId !== row.sourceRunId && !matchesContinuation(row, check?.expected))
          row.review = "Continuation identity or execution context changed";
        const action = ledger.find((entry) => entry.issueId === issue.id &&
          ["pending", "ambiguous", "succeeded", "resolved_done"].includes(entry.status));
        return { ...recoveryStatus(row, issue.status, action?.status ?? null, claims.has(row.runId)),
          issueId: issue.id, identifier: issue.identifier, agent: agent?.name ?? row.agentId };
      }))).filter((row) => row !== null);
    });
    /** Runs a manual switch would leave on the old model, or stop. */
    ctx.data.register("running-runs", async (params) => {
      const companyId = str(params, "companyId", UUID);
      const [rows, ledger] = await Promise.all([
        scoped(() => ctx.db.query<{ runId: string; agentId: string; startedAt: string | null; adapterType: string | null; issueId: string | null }>(
          `SELECT id AS "runId", agent_id AS "agentId", started_at AS "startedAt",
                  runner_profile_json #>> '{adapterDispatch,adapterType}' AS "adapterType", ${issueKey} AS "issueId"
             FROM public.heartbeat_runs WHERE company_id = $1 AND status = 'running'
            ORDER BY started_at LIMIT 200`, [companyId])),
        service.ledgerEntries(companyId),
      ]);
      return Promise.all(rows.map(async (row) => {
        const issue = row.issueId && UUID.test(row.issueId) ? await scoped(() => ctx.issues.get(row.issueId!, companyId)) : null;
        const chat = Boolean(issue?.conversationAgentId);
        return {
          ...row,
          issueId: issue?.id ?? null,
          identifier: chat ? null : issue?.identifier ?? null,
          // Private conversations are listed without their subject.
          title: chat ? "Chat conversation" : issue?.title ?? null,
          canRestart: Boolean(issue && !chat && issue.assigneeAgentId === row.agentId && ["todo", "in_progress"].includes(issue.status)),
          externalAction: ledger.some((e) => (e.runId === row.runId || (issue && e.issueId === issue.id)) && ["pending", "ambiguous"].includes(e.status)),
        };
      }));
    });
    ctx.data.register("config", async () => service.config());
    ctx.data.register("ledger", async (params) => {
      const companyId = str(params, "companyId", UUID);
      return service.ledgerEntries(companyId);
    });

    // ------------------------------------------------------------- actions

    const action = (key: string, fn: Parameters<typeof ctx.actions.register>[1]) =>
      ctx.actions.register(key, async (params, context) => {
        try {
          return await fn(params, context);
        } catch (err) {
          throw publicError(err);
        }
      });

    action("save-config", async (params, { actor }) => service.saveConfig(params.config, requireUser(actor)));
    action("set-provider-enabled", async (params, { actor }) =>
      service.setProviderEnabled(str(params, "providerId", PROVIDER_ID), params.enabled === true, requireUser(actor)));
    action("reset-provider", async (params, { actor, companyId }) => {
      await service.resetProviderState(str(params, "providerId", PROVIDER_ID), requireUser(actor));
      if (companyId) await sweep(companyId);
      return { ok: true };
    });
    action("plan-switch", async (params, { actor, companyId }) => {
      requireUser(actor);
      if (!companyId) throw new Error("Company scope required.");
      const agent = await getAgent(str(params, "agentId", UUID), companyId);
      if (!agent) throw new Error("Agent not found.");
      const kind = switchKind(params.kind);
      const target = params.targetProviderId === undefined ? undefined : str(params, "targetProviderId", PROVIDER_ID);
      const targetModel = typeof params.targetModel === "string" && MODEL.test(params.targetModel) ? params.targetModel : null;
      await reconcileRunningRuns(companyId, [agent.id]);
      const plan = await service.planSwitch({ agent, targetProviderId: target, targetModel, kind });
      const source = { id: agent.id, companyId, adapterType: agent.adapterType, model: modelOf(agent) };
      return { ...plan, source, restoreRevisionId: kind === "restore" ? await service.restoreRevision(agent.id) : null };
    });
    action("record-switch", async (params, { actor, companyId }) => {
      const userId = requireUser(actor);
      if (!companyId) throw new Error("Company scope required.");
      const agent = await getAgent(str(params, "agentId", UUID), companyId);
      if (!agent) throw new Error("Agent not found.");
      const restoreRevisionId = typeof params.restoreRevisionId === "string" && UUID.test(params.restoreRevisionId) ? params.restoreRevisionId : null;
      const appliedRevisionId = typeof params.appliedRevisionId === "string" && UUID.test(params.appliedRevisionId) ? params.appliedRevisionId : null;
      const record = await service.recordSwitch({
        companyId,
        agent,
        fromProviderId: typeof params.fromProviderId === "string" ? params.fromProviderId : null,
        toProviderId: str(params, "toProviderId", PROVIDER_ID),
        fromModel: typeof params.fromModel === "string" && MODEL.test(params.fromModel) ? params.fromModel : null,
        toModel: typeof params.toModel === "string" && MODEL.test(params.toModel) ? params.toModel : null,
        kind: switchKind(params.kind),
        restoreRevisionId,
        appliedRevisionId,
        actorUserId: userId,
        reason: typeof params.reason === "string" ? params.reason : "",
      });
      await ctx.activity.log({
        companyId,
        entityType: "agent",
        entityId: agent.id,
        message: `Smart Router: provider ${record.kind === "restore" ? "restored" : "switched"} from ${record.fromProviderId ?? "unknown"} to ${record.toProviderId} by a board user.`,
        metadata: { ...record },
      });
      return record;
    });
    action("record-cli-login", async (params, { actor, companyId }) => {
      const userId = requireUser(actor);
      const signal = params.signal === "present" || params.signal === "absent" ? params.signal : "unknown";
      const source = params.source === "full_test" ? "full_test" : "quick_check";
      const changed = await service.recordCliLogin(str(params, "adapterType", /^[a-z0-9_]{1,64}$/), signal, userId, source);
      if (signal === "present" && changed.length && companyId) await sweep(companyId);
      return { changed };
    });
    action("ledger-resolve", async (params, { actor, companyId }) => {
      const userId = requireUser(actor);
      if (!companyId) throw new Error("Company scope required.");
      const decision = params.decision === "done" ? "done" : params.decision === "retry" ? "retry" : null;
      if (!decision) throw new Error("Invalid decision.");
      return service.ledgerResolve(str(params, "scopeKey"), decision, companyId, userId);
    });

    // ------------------------------------------------------- agent tools

    /** The issue must belong to the calling agent's company and be assigned to it. */
    const assertIssue = async (issueIdValue: unknown, runCtx: { companyId: string; agentId: string }) => {
      if (typeof issueIdValue !== "string" || !UUID.test(issueIdValue)) throw new LedgerError("issueId must be a task UUID");
      const issue = await ctx.issues.get(issueIdValue, runCtx.companyId);
      if (!issue) throw new LedgerError("task not found");
      if (issue.assigneeAgentId && issue.assigneeAgentId !== runCtx.agentId) throw new LedgerError("task is assigned to another agent");
      return issueIdValue;
    };
    const tool = (name: string, fn: (params: Record<string, unknown>, runCtx: { agentId: string; runId: string; companyId: string }) => Promise<unknown>) => {
      const declaration = manifest.tools?.find((t) => t.name === name);
      if (!declaration) throw new Error(`tool ${name} is not declared in the manifest`);
      ctx.tools.register(name, declaration, async (params, runCtx) => {
        try {
          const data = await fn((params ?? {}) as Record<string, unknown>, runCtx);
          return { content: JSON.stringify(data), data };
        } catch (err) {
          return { error: publicError(err).message };
        }
      });
    };

    tool(TOOL_BEGIN, async (params, runCtx) => {
      const issueIdValue = await assertIssue(params.issueId, runCtx);
      const result = await service.ledgerBegin({
        companyId: runCtx.companyId,
        issueId: issueIdValue,
        agentId: runCtx.agentId,
        runId: runCtx.runId,
        key: String(params.key ?? ""),
        kind: String(params.kind ?? ""),
        summary: String(params.summary ?? ""),
      });
      if (result.decision === "reconcile_required") await pauseForReconciliation(issueIdValue, runCtx.companyId, result.entry.summary, result.entry.key);
      const guidance = {
        proceed: "Proceed with the action, then call action_ledger_complete.",
        already_completed: "This action already succeeded. Do not repeat it.",
        reconcile_required: "An earlier attempt has an unverified result. Do not repeat the action; the task is blocked for a person to reconcile.",
      }[result.decision];
      return { decision: result.decision, guidance, status: result.entry.status, reference: result.entry.reference };
    });
    tool(TOOL_COMPLETE, async (params, runCtx) => {
      const issueIdValue = await assertIssue(params.issueId, runCtx);
      const outcome = params.outcome === "succeeded" || params.outcome === "failed" ? params.outcome : "unknown";
      const entry = await service.ledgerComplete({
        companyId: runCtx.companyId,
        issueId: issueIdValue,
        key: String(params.key ?? ""),
        runId: runCtx.runId,
        outcome,
        reference: typeof params.reference === "string" ? params.reference : null,
      });
      if (entry.status === "ambiguous") await pauseForReconciliation(issueIdValue, runCtx.companyId, entry.summary, entry.key);
      return { status: entry.status };
    });
    tool(TOOL_CHECK, async (params, runCtx) => {
      const issueIdValue = await assertIssue(params.issueId, runCtx);
      const entries = await service.ledgerEntries(runCtx.companyId, { issueId: issueIdValue });
      return entries.map((e) => ({ key: e.key, kind: e.kind, summary: e.summary, status: e.status, reference: e.reference, updatedAt: e.updatedAt }));
    });

    ctx.logger.info("smart router ready", { mode: (await service.config()).mode, version: manifest.version });
  },

  async onHealth() {
    return health();
  },
});

export default plugin;
runWorker(plugin, import.meta.url);
