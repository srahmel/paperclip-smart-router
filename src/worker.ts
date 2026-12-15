import { setTimeout as delay } from "node:timers/promises";
import { definePlugin, runWorker, type PluginContext, type PluginEvent } from "@paperclipai/plugin-sdk";
import { AdapterVerificationError } from "./core/adapter-transition.ts";
import { ConfigError, modelOf } from "./core/config.ts";
import { LedgerError } from "./core/ledger.ts";
import { redactText } from "./core/redact.ts";
import { RouterService, type AgentSnapshot } from "./core/service.ts";
import type { DocumentStore } from "./core/store.ts";
import { PlanError } from "./core/switch-plan.ts";
import type { RoutingEvent } from "./core/types.ts";
import { HostApi, HostApiError } from "./host-api.ts";
import manifest, { JOB_MAINTENANCE, TOOL_BEGIN, TOOL_CHECK, TOOL_COMPLETE } from "./manifest.ts";

type RunPayload = {
  runId?: string;
  agentId?: string;
  status?: string;
  error?: string | null;
  errorCode?: string | null;
  issueId?: string | null;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROVIDER_ID = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const MODEL = /^[A-Za-z0-9._:/-]{1,100}$/;
const MAINTENANCE_SCOPE_RETRY_MS = [0, 500, 2_000, 5_000, 10_000, 15_000];

/** Plugin state (PostgreSQL) as the router's document store. */
function stateStore(ctx: PluginContext): DocumentStore {
  const key = (stateKey: string) => ({ scopeKind: "instance" as const, namespace: "smart-router", stateKey });
  return {
    get: (k) => ctx.state.get(key(k)),
    set: (k, v) => ctx.state.set(key(k), v),
  };
}

function toSnapshot(agent: unknown): AgentSnapshot | null {
  if (!agent || typeof agent !== "object") return null;
  const a = agent as Record<string, unknown>;
  if (typeof a.id !== "string" || typeof a.companyId !== "string" || typeof a.adapterType !== "string") return null;
  const runtime = a.runtimeConfig as { aiConnection?: unknown } | null | undefined;
  return {
    id: a.id,
    companyId: a.companyId,
    name: typeof a.name === "string" ? a.name : undefined,
    reportsTo: typeof a.reportsTo === "string" ? a.reportsTo : null,
    adapterType: a.adapterType,
    adapterConfig: a.adapterConfig,
    hasManagedAiConnection: !!runtime?.aiConnection,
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

/** Errors returned to the UI are redacted and never include stack traces. */
function publicError(err: unknown): Error {
  if (err instanceof ConfigError || err instanceof PlanError || err instanceof LedgerError) return new Error(err.message);
  return new Error(redactText(err instanceof Error ? err.message : "Request failed", 300));
}

const plugin = definePlugin({
  async setup(ctx) {
    const service = new RouterService({
      store: stateStore(ctx),
      onEvent: async (event: RoutingEvent) => {
        await ctx.db.execute(
          `INSERT INTO ${ctx.db.namespace}.routing_events (id, occurred_at, type, company_id, agent_id, provider_id, run_id, summary, detail) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)`,
          [event.id, event.at, event.type, event.companyId, event.agentId, event.providerId, event.runId, event.summary, JSON.stringify(event.detail)],
        );
      },
      log: (level, message, meta) => ctx.logger[level](message, meta),
    });

    const getAgent = async (agentId: string, companyId: string) => {
      try {
        return toSnapshot(await ctx.agents.get(agentId, companyId));
      } catch (err) {
        ctx.logger.warn("agent lookup failed", { agentId, error: redactText(String(err), 200) });
        return null;
      }
    };

    const reconcileRunningRuns = (companyId: string, agentIds: string[]) =>
      service.reconcileRunningRuns(companyId, agentIds, () => ctx.db.query<{ agentId: string; runId: string }>(
        `SELECT agent_id AS "agentId", id AS "runId" FROM public.heartbeat_runs
          WHERE company_id = $1 AND agent_id = ANY(string_to_array($2, ',')::uuid[]) AND status = 'running'`,
        [companyId, agentIds.join(",")],
      ));

    /** Reads the provider facts Paperclip recorded on the run (reset times, typed failure). */
    const runDetails = async (runId: string, companyId: string) => {
      try {
        const rows = await ctx.db.query<{
          error_code: string | null;
          error_family: string | null;
          retry_not_before: string | null;
          provider_failure: { category?: string; retryAt?: string; message?: string } | null;
          terminal_failure_category: string | null;
          terminal_failure_title: string | null;
        }>(
          `SELECT error_code, result_json ->> 'errorFamily' AS error_family,
                  result_json ->> 'retryNotBefore' AS retry_not_before,
                  result_json -> 'providerFailure' AS provider_failure,
                  result_json #>> '{terminalSessionFailure,category}' AS terminal_failure_category,
                  result_json #>> '{terminalSessionFailure,title}' AS terminal_failure_title
             FROM public.heartbeat_runs WHERE id = $1 AND company_id = $2`,
          [runId, companyId],
        );
        return rows[0] ?? null;
      } catch (err) {
        // Event payload alone is still enough to classify most failures.
        ctx.logger.warn("run details unavailable", { runId, error: redactText(String(err), 200) });
        return null;
      }
    };

    // ------------------------------------------------------ automatic mode

    type AutoAction = Awaited<ReturnType<RouterService["autoActions"]>>[number];
    type RecoveryRetry = Awaited<ReturnType<RouterService["readyRecoveryRetries"]>>[number];

    /** API client for one company, or the reason automatic switching is unavailable. */
    const hostApi = async (companyId: string): Promise<{ api: HostApi } | { error: string }> => {
      try {
        const cfg = await ctx.config.get(companyId);
        const ref = cfg.paperclipApiKey;
        if (!ref || typeof ref !== "object") return { error: "No Paperclip API key is configured in the plugin settings." };
        // The key is resolved once per operation and kept only in this closure.
        let key: Promise<string> | null = null;
        const api = new HostApi(String(cfg.paperclipApiBase ?? "http://127.0.0.1:3100"), () =>
          (key ??= ctx.secrets.resolve(ref as Parameters<typeof ctx.secrets.resolve>[0], { companyId, configPath: "paperclipApiKey" })));
        return { api };
      } catch (err) {
        return { error: err instanceof HostApiError ? err.message : "The plugin settings could not be read." };
      }
    };

    const describeTarget = (providerId: string | null, model: string | null) => `${providerId ?? "unknown"}${model ? ` / ${model}` : ""}`;

    const executeAuto = async (api: HostApi, companyId: string, action: AutoAction) => {
      const fresh = await getAgent(action.agent.id, companyId);
      // The agent changed since the plan was made (e.g. edited by a person): re-plan next time.
      if (!fresh || fresh.adapterType !== action.agent.adapterType || modelOf(fresh) !== modelOf(action.agent)) return false;

      const before = await api.latestRevisionId(fresh.id);
      if (action.kind === "restore" && action.restoreRevisionId && (!action.expectedRevisionId || before !== action.expectedRevisionId)) {
        await service.abandonHome(companyId, fresh, "The agent's configuration was changed after the automatic switch, so it is not restored automatically.");
        return false;
      }
      if (await reconcileRunningRuns(companyId, [fresh.id])) return false;
      await api.switchAdapter({ ...fresh, model: modelOf(fresh) }, action.patch,
        action.kind === "restore" ? action.restoreRevisionId : null);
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
      if (action.failedRunId) {
        try {
          await api.retryFailedRun(fresh.id, action.failedRunId);
        } catch (err) {
          const reason = describeApiError(err, "Paperclip could not queue the interrupted run");
          await service.recordAutoSkip(companyId, fresh, reason);
          await escalateRouting(api, fresh, action.interruptedIssueId, action.failedRunId, reason);
        }
      }
      return true;
    };

    const retryInterruptedRun = async (api: HostApi, companyId: string, retry: RecoveryRetry) => {
      const { agent, issueId, runId } = retry;
      const [issue, [latest]] = await Promise.all([
        ctx.issues.get(issueId, companyId),
        ctx.db.query<{ id: string; agentId: string; status: string; retryOfRunId: string | null }>(
          `SELECT id, agent_id AS "agentId", status, retry_of_run_id AS "retryOfRunId"
             FROM public.heartbeat_runs
            WHERE company_id = $1 AND COALESCE(issue_id::text, native_issue_id::text,
              NULLIF(context_snapshot ->> 'issueId', ''), NULLIF(context_snapshot ->> 'taskId', '')) = $2
            ORDER BY created_at DESC, id DESC LIMIT 1`,
          [companyId, issueId],
        ),
      ]);
      // A newer run, reassignment, closed task or already retried run takes precedence.
      if (!issue || issue.assigneeAgentId !== agent.id || issue.conversationAgentId ||
          issue.status === "done" || issue.status === "cancelled" ||
          latest?.id !== runId || latest.agentId !== agent.id || latest.status !== "failed" || latest.retryOfRunId) {
        await service.finishRecoveryRetry(retry, false);
        return;
      }
      if (issue.status !== "todo" && issue.status !== "in_progress") return;

      const fresh = await getAgent(agent.id, companyId);
      if (!fresh || fresh.adapterType !== agent.adapterType || modelOf(fresh) !== modelOf(agent)) return;
      if (await reconcileRunningRuns(companyId, [agent.id])) return;
      if ((await service.readyRecoveryRetries(companyId, [fresh])).some((ready) => ready.runId === runId) &&
          await api.retryFailedRun(agent.id, runId)) {
        await service.finishRecoveryRetry(retry, true);
      }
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
        const labels = (issue as { kvLabels?: Record<string, string> } | null)?.kvLabels;
        if (!issue || issue.assigneeAgentId !== agent.id || issue.conversationAgentId ||
            ["done", "cancelled"].includes(issue.status) || labels?.["smart-router-incident"] === "true" ||
            issue.title.startsWith("Smart Router needs help for ")) return;
        const key = { scopeKind: "issue" as const, scopeId: issue.id, namespace: "smart-router", stateKey: "routing-incident" };
        const receipt = await ctx.state.get(key) as { runId?: string; incident?: string } | null;
        if (receipt?.runId === runId && (receipt.incident || !api)) return;
        const manager = agent.reportsTo && agent.reportsTo !== agent.id ? await getAgent(agent.reportsTo, companyId) : null;
        const agentName = redactText(agent.name ?? "the assigned agent", 100).replace(/[\r\n]/g, " ");
        if (api) {
          const incident = await api.openRoutingIncident({ companyId, agentId: agent.id, agentName, runId, issueId,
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
        if (receipt?.runId === runId) return;
        // The plugin channel remains usable when the board credential fails.
        await ctx.issues.createComment(issue.id, `Smart Router needs help for ${agentName}. ${reason} Check the agent's routing and existing access before retrying.`, companyId);
        await ctx.state.set(key, { runId });
        await ctx.activity.log({ companyId, entityType: "issue", entityId: issue.id, message: `Smart Router requires attention. ${reason}` });
      } catch (err) {
        ctx.logger.error("could not deliver routing escalation", { issueId, error: redactText(String(err), 200) });
      }
    };

    const KEY_CHECK_INTERVAL_MS = 10 * 60_000;
    const keyChecks = new Map<string, number>();
    /**
     * Checks the API key with one read-only call (an agent's configuration),
     * at most every ten minutes, so a missing or wrong key shows on the page
     * before the first limit is reached rather than when a switch fails.
     */
    const checkKey = async (companyId: string, agents: AgentSnapshot[]) => {
      const last = keyChecks.get(companyId) ?? 0;
      if (Date.now() - last < KEY_CHECK_INTERVAL_MS || !agents.length) return;
      keyChecks.set(companyId, Date.now());
      const access = await hostApi(companyId);
      if ("error" in access) {
        service.autoStatus = { ready: false, detail: access.error };
        return;
      }
      try {
        await access.api.configurationRevision(agents[0].id);
        service.autoStatus = { ready: true, detail: `API key works (checked ${new Date().toISOString().slice(11, 16)} UTC).` };
      } catch (err) {
        service.autoStatus = { ready: false, detail: describeApiError(err, "The API key could not be checked") };
      }
    };

    const sweeps = new Map<string, Promise<void>>();
    /** Applies switches and retries without overlapping sweeps for the same company. */
    const sweep = (companyId: string): Promise<void> => {
      const previous = sweeps.get(companyId) ?? Promise.resolve();
      const listAgents = async () => (await ctx.agents.list({ companyId, limit: 500 })).map(toSnapshot).filter((a) => a !== null);
      const next = previous.catch(() => {}).then(async () => {
        const agents = await listAgents();
        await reconcileRunningRuns(companyId, agents.map((agent) => agent.id));
        if ((await service.config()).mode !== "auto") return;
        const actions = await service.autoActions(companyId, agents);
        let retries = await service.readyRecoveryRetries(companyId, agents);
        if (!actions.length && !retries.length) {
          await checkKey(companyId, agents);
          return;
        }
        const access = await hostApi(companyId);
        if ("error" in access) {
          service.autoStatus = { ready: false, detail: access.error };
          ctx.logger.warn("automatic routing unavailable", { reason: access.error, pending: actions.length + retries.length });
          for (const action of actions) await escalateRouting(null, action.agent, action.interruptedIssueId, action.interruptedRunId, access.error);
          for (const retry of retries) await escalateRouting(null, retry.agent, retry.issueId, retry.runId, access.error);
          return;
        }
        let switched = false;
        for (const action of actions) {
          try {
            if (await executeAuto(access.api, companyId, action)) {
              switched = true;
              service.autoStatus = { ready: true, detail: "Last automatic switch succeeded." };
            }
          } catch (err) {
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
            const detail = describeApiError(err, "Paperclip could not queue the interrupted run");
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

    /** Event handlers never throw: the router must not disturb Paperclip. */
    const guarded = (name: string, fn: (event: PluginEvent<RunPayload>) => Promise<void>) => async (event: PluginEvent) => {
      try {
        await fn(event as PluginEvent<RunPayload>);
      } catch (err) {
        ctx.logger.error(`smart router ${name} handler failed`, { error: redactText(err instanceof Error ? err.message : String(err), 300) });
      }
    };

    ctx.events.on("agent.run.started", guarded("run.started", async (event) => {
      const p = event.payload;
      if (!p.runId || !p.agentId) return;
      await service.recordRunStarted({ companyId: event.companyId, agentId: p.agentId, runId: p.runId }, await getAgent(p.agentId, event.companyId));
    }));

    ctx.events.on("agent.run.finished", guarded("run.finished", async (event) => {
      const p = event.payload;
      if (!p.runId || !p.agentId) return;
      await service.recordRunSucceeded({ companyId: event.companyId, agentId: p.agentId, runId: p.runId }, await getAgent(p.agentId, event.companyId));
      if ((await service.config()).mode === "auto") await sweep(event.companyId);
    }));

    ctx.events.on("agent.run.cancelled", guarded("run.cancelled", async (event) => {
      const p = event.payload;
      if (!p.runId || !p.agentId) return;
      if (p.errorCode === "provider_limit_wait") {
        // Paperclip deferred the run until a reported reset: mirror that reset.
        const details = await runDetails(p.runId, event.companyId);
        await service.recordRunFailed(
          { companyId: event.companyId, agentId: p.agentId, runId: p.runId, issueId: p.issueId ?? null, status: "cancelled", errorCode: p.errorCode, error: p.error ?? null, retryNotBefore: details?.retry_not_before ?? null },
          await getAgent(p.agentId, event.companyId),
        );
        return;
      }
      await service.recordRunEnded({ companyId: event.companyId, agentId: p.agentId, runId: p.runId });
      if ((await service.config()).mode === "auto") await sweep(event.companyId);
    }));

    ctx.events.on("agent.run.failed", guarded("run.failed", async (event) => {
      const p = event.payload;
      if (!p.runId || !p.agentId) return;
      const [agent, details] = await Promise.all([getAgent(p.agentId, event.companyId), runDetails(p.runId, event.companyId)]);
      let task: { title?: string | null } | undefined;
      if (p.issueId) {
        const issue = await ctx.issues.get(p.issueId, event.companyId).catch(() => null);
        task = issue ? { title: issue.title } : undefined;
      }
      const result = await service.recordRunFailed(
        {
          companyId: event.companyId,
          agentId: p.agentId,
          runId: p.runId,
          issueId: p.issueId ?? null,
          status: p.status ?? "failed",
          errorCode: details?.error_code ?? p.errorCode ?? null,
          error: p.error ?? null,
          errorFamily: details?.error_family ?? null,
          retryNotBefore: details?.retry_not_before ?? null,
          providerFailure: details?.provider_failure ?? null,
          terminalSessionFailure: {
            category: details?.terminal_failure_category,
            title: details?.terminal_failure_title,
          },
        },
        agent,
        task,
      );
      const auto = (await service.config()).mode === "auto";
      if (result.classification.failoverEligible && result.provider) {
        const target = result.decision?.selected ? describeTarget(result.decision.selected, result.decision.selectedModel) : null;
        await ctx.activity.log({
          companyId: event.companyId,
          entityType: "agent",
          entityId: p.agentId,
          message: target
            ? `Smart Router: ${result.provider.displayName} reported ${result.classification.kind.replace("_", " ")}. Next target: ${target}. ${auto ? "Switching automatically." : "Confirm the switch on the Smart Router page."}`
            : `Smart Router: ${result.provider.displayName} reported ${result.classification.kind.replace("_", " ")}. No eligible fallback. ${result.recoveryRetryPending ? "The router will retry the task when an eligible connection returns." : "Waiting until a provider becomes available."}`,
          metadata: { runId: p.runId, kind: result.classification.kind, resetAt: result.classification.resetAt, recommended: target ?? null },
        });
      }
      for (const entry of result.reconcile) {
        if (!entry.issueId) continue;
        await pauseForReconciliation(entry.issueId, entry.companyId, entry.summary, entry.key);
      }
      if (auto && result.classification.failoverEligible) {
        if (agent && !agent.hasManagedAiConnection && result.decision && !result.decision.selected && !result.reconcile.length) {
          const access = await hostApi(event.companyId);
          await escalateRouting("api" in access ? access.api : null, agent, p.issueId ?? null, p.runId,
            "No eligible fallback is currently available. Smart Router will continue monitoring provider availability.");
        }
        await sweep(event.companyId);
      }
    }));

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

    const maintain = async () => {
      await service.tick();
      const companies = await ctx.companies.list();
      const results = await Promise.allSettled(companies.map((company) => sweep(company.id)));
      const failed = results.find((result) => result.status === "rejected");
      if (failed) throw failed.reason;
    };

    let maintenanceError: string | null = null;
    ctx.jobs.register(JOB_MAINTENANCE, async () => {
      for (const wait of MAINTENANCE_SCOPE_RETRY_MS) {
        if (wait) await delay(wait);
        try {
          await maintain();
          maintenanceError = null;
          return;
        } catch (err) {
          // A scheduled check can overlap a company-scoped invocation on the host.
          const scopeConflict = err instanceof Error && err.message === "Missing or unknown invocation scope";
          if (scopeConflict && wait !== MAINTENANCE_SCOPE_RETRY_MS.at(-1)) continue;
          maintenanceError = scopeConflict
            ? "Paperclip rejected the scheduled check while another invocation was active."
            : redactText(err instanceof Error ? err.message : "Paperclip rejected the check.", 200);
          throw err;
        }
      }
    });

    // ------------------------------------------------------------- UI data

    ctx.data.register("overview", async (params) => {
      const companyId = str(params, "companyId", UUID);
      const agents = (await ctx.agents.list({ companyId, limit: 500 })).map(toSnapshot).filter((a): a is AgentSnapshot => a !== null);
      return { ...(await service.overview(companyId, agents.filter((a) => a.status !== "terminated"))), maintenanceError };
    });
    ctx.data.register("events", async (params) => {
      const companyId = str(params, "companyId", UUID);
      return service.events({ companyId, limit: 100 });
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
      const kind = params.kind === "restore" ? "restore" : "failover";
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
        kind: params.kind === "restore" ? "restore" : "failover",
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

    ctx.logger.info("smart router ready", { mode: (await service.config()).mode });
  },

  async onHealth() {
    return { status: "ok", message: "Smart Router worker is running" };
  },
});

export default plugin;
runWorker(plugin, import.meta.url);
