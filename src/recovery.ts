import type { PluginContext } from "@paperclipai/plugin-sdk";
import { modelOf } from "./core/config.ts";
import type { AgentSnapshot } from "./core/service.ts";
import { scoped, type RunResult } from "./run-feed.ts";

export const issueKey = `COALESCE(issue_id::text, native_issue_id::text,
  NULLIF(context_snapshot ->> 'issueId', ''), NULLIF(context_snapshot ->> 'taskId', ''))`;

/** Match only known Claude aliases and require Paperclip's saved adapter for them. */
export function matchesRunAdapter(run: RunResult, agent: AgentSnapshot): boolean {
  if (agent.hasManagedAiConnection || run.managedConnection || (run.adapterType && run.adapterType !== agent.adapterType)) return false;
  if (!run.model) return run.errorCode !== "provider_limit_wait";
  const configured = modelOf(agent);
  if (run.model === configured) return true;
  return run.adapterType === "claude_local" && configured !== null &&
    /^(sonnet|opus|haiku)$/.test(run.model) && configured.startsWith(`claude-${run.model}-`);
}

export type RecoveryRun = {
  id: string;
  agentId: string;
  status: string;
  retryOfRunId: string | null;
  contextIssueId: string | null;
  adapterType: string | null;
  boundedNativeRetry: boolean;
  unsafeLineage: boolean;
  hasLiveRun: boolean;
};

/** Keep an existing host attempt. Bound exact retries across a chain of native retries. */
export async function latestRecoveryRun(ctx: PluginContext, companyId: string, issueId: string): Promise<RecoveryRun | undefined> {
  const [row] = await scoped(() => ctx.db.query<RecoveryRun>(`
    WITH RECURSIVE latest AS (
      SELECT id, agent_id, status, retry_of_run_id, context_snapshot, runner_profile_json
        FROM public.heartbeat_runs
       WHERE company_id = $1 AND ${issueKey} = $2
       ORDER BY created_at DESC, id DESC LIMIT 1
    ), lineage AS (
      SELECT id, retry_of_run_id, context_snapshot ->> 'wakeReason' AS reason, 1 AS depth FROM latest
      UNION ALL
      SELECT p.id, p.retry_of_run_id, p.context_snapshot ->> 'wakeReason', l.depth + 1
        FROM lineage l JOIN public.heartbeat_runs p ON p.id = l.retry_of_run_id
       WHERE p.company_id = $1 AND p.agent_id = (SELECT agent_id FROM latest)
         AND ${issueKey} = $2 AND l.depth < 16
    )
    SELECT id, agent_id AS "agentId", status, retry_of_run_id AS "retryOfRunId",
           context_snapshot ->> 'issueId' AS "contextIssueId",
           runner_profile_json #>> '{adapterDispatch,adapterType}' AS "adapterType",
           COALESCE(context_snapshot ->> 'wakeReason' IN ('transient_failure_retry', 'provider_limit_retry'), false)
             AND runner_profile_json #>> '{adapterDispatch,adapterType}' IS NOT NULL AS "boundedNativeRetry",
           EXISTS (SELECT 1 FROM lineage WHERE reason = 'retry_failed_run')
             OR NOT EXISTS (SELECT 1 FROM lineage WHERE retry_of_run_id IS NULL) AS "unsafeLineage",
           EXISTS (SELECT 1 FROM public.heartbeat_runs WHERE company_id = $1 AND ${issueKey} = $2
             AND status IN ('queued', 'running', 'scheduled_retry')) AS "hasLiveRun"
      FROM latest`, [companyId, issueId]));
  return row;
}

export type RecoveryRow = {
  issueId: string;
  agentId: string;
  sourceRunId: string;
  sourceAgentId?: string;
  sourceContext?: string | null;
  contextIssueId?: string | null;
  retryOfRunId?: string | null;
  createdAt?: string;
  finishedAt?: string | null;
  liveness?: string | null;
  evidence?: { action: string; at: string } | null;
  review?: string;
  sourceAt: string;
  runId: string;
  status: string;
  errorCode: string | null;
  adapterType?: string | null;
  model?: string | null;
  workspacePathFailure: boolean;
  providerWait: boolean;
  scheduledAt: string | null;
  processStartedAt: string | null;
  progressAt: string | null;
  nextStartAt: string | null;
  nextRunId?: string | null;
  nextProgressAt?: string | null;
};

/** Historical rows are read-only. Only the worker's saved watches can drive follow-up. */
export function getRecoveryRows(ctx: PluginContext, companyId: string, watches?: Record<string, string | null>) {
  const filter = watches ? "id = ANY(string_to_array($2, ',')::uuid[])" : `
    finished_at >= now() - interval '7 days' AND (
      id::text IN (SELECT run_id FROM ${ctx.db.namespace}.routing_events
        WHERE company_id = $1 AND type = 'provider_failure' AND occurred_at >= now() - interval '7 days')
      OR error_code IN ('provider_quota','native_provider_usage_limit','provider_limit_wait')
      OR (error_code = 'adapter_failed' AND error ILIKE 'exceeded retry limit, last status: 429%')
      OR (error_code = 'acpx_turn_failed' AND
        (result_json #>> '{terminalSessionFailure,title}' ILIKE '%5-hour limit%'
         OR error ILIKE 'ACP agent reported a terminal limit failure.%5-hour limit%')))`;
  return scoped(() => ctx.db.query<RecoveryRow>(`
    WITH recent AS (
      SELECT ${issueKey} AS issue, id, agent_id, finished_at, context_snapshot ->> 'issueId' AS context_id,
             ${watches ? "$3::text::jsonb ->> id::text" : "NULL::text"} AS expected
        FROM public.heartbeat_runs
       WHERE company_id = $1 AND finished_at IS NOT NULL AND ${filter}
    ), sources AS (
      SELECT ${watches ? "*" : "DISTINCT ON (issue) *"} FROM recent WHERE issue IS NOT NULL
      ORDER BY issue, finished_at DESC, id DESC
    ), selected AS (
      SELECT * FROM sources ORDER BY finished_at DESC, id DESC ${watches ? "" : "LIMIT 30"}
    )
    SELECT s.issue AS "issueId", s.id AS "sourceRunId", s.finished_at AS "sourceAt",
           s.agent_id AS "sourceAgentId", s.context_id AS "sourceContext",
           l.context_snapshot ->> 'issueId' AS "contextIssueId", l.retry_of_run_id::text AS "retryOfRunId",
           l.created_at AS "createdAt", l.finished_at AS "finishedAt", l.liveness_state AS liveness,
           l.id AS "runId", l.agent_id AS "agentId", l.status, l.error_code AS "errorCode",
           l.runner_profile_json #>> '{adapterDispatch,adapterType}' AS "adapterType",
           l.usage_json ->> 'model' AS model,
           COALESCE(l.error_code = 'setup_failed' AND l.error ILIKE '%filename too long%', false) AS "workspacePathFailure",
           COALESCE(l.process_started_at IS NULL AND (l.error_code = 'provider_limit_wait' OR
             (l.status = 'scheduled_retry' AND l.scheduled_retry_reason = 'ai_connection_pool_wait')), false) AS "providerWait",
           l.scheduled_retry_at AS "scheduledAt", l.process_started_at AS "processStartedAt",
           l.last_output_at AS "progressAt",
           n.started AS "nextStartAt", n.id AS "nextRunId", n.progress AS "nextProgressAt"
      FROM selected s
      JOIN LATERAL (
        SELECT id, agent_id, status, error_code, error, scheduled_retry_reason, scheduled_retry_at,
               process_started_at, last_output_at, runner_profile_json, usage_json,
               context_snapshot, retry_of_run_id, created_at, finished_at, liveness_state
          FROM public.heartbeat_runs
         WHERE company_id = $1 AND ${issueKey} = s.issue
           AND (s.expected IS NULL OR id::text = s.expected)
         ORDER BY created_at DESC, id DESC LIMIT 1
      ) l ON true
      LEFT JOIN LATERAL (
        SELECT id, process_started_at AS started, last_output_at AS progress
          FROM public.heartbeat_runs
         WHERE company_id = $1 AND ${issueKey} = s.issue AND context_snapshot ->> 'issueId' = s.issue
           AND agent_id = s.agent_id AND id <> s.id AND created_at >= s.finished_at
           AND process_started_at >= s.finished_at AND (s.expected IS NULL OR id::text = s.expected)
         ORDER BY process_started_at, id LIMIT 1
      ) n ON true
     ORDER BY s.finished_at DESC`, watches
       ? [companyId, Object.keys(watches).join(","), JSON.stringify(watches)] : [companyId]));
}

export function recoveryStatus(row: RecoveryRow, issueStatus: string, ledgerStatus: string | null, unconfirmedRetry = false) {
  const base = {
    ...row, issueStatus,
    secondsToStart: row.nextStartAt ? Math.round((Date.parse(row.nextStartAt) - Date.parse(row.sourceAt)) / 1000) : null,
  };
  const label = (state: string, owner: string, nextStep: string) => ({ ...base, state, owner, nextStep });
  if (row.workspacePathFailure)
    return label("Windows workspace path too long", "Paperclip host operator", "Verify workspace preparation with a supported path, then use Paperclip's recovery action on the saved task.");
  if (row.errorCode === "setup_failed" || row.errorCode === "configuration_incomplete")
    return label("Workspace or runner setup failed", "Paperclip host operator", "Open the saved run's setup error and fix that prerequisite before retrying.");
  if (["pending", "ambiguous", "succeeded", "resolved_done"].includes(ledgerStatus ?? ""))
    return label("External action recorded", "Assignee and action owner", "Check the action ledger and target before resuming the saved work. Preserve confirmed results.");
  if (row.errorCode === "issue_dependencies_blocked")
    return label("Dependencies are still open", "Dependency owner", "Resolve the dependency through Paperclip's existing task workflow.");
  if (issueStatus === "in_review" || issueStatus === "blocked")
    return label(issueStatus === "in_review" ? "Review or approval pending" : "Task blocked", "Assignee or assigned reviewer",
      "Open the task's current Paperclip blocker or approval and follow the recorded next action.");
  if (row.evidence && row.status === "succeeded" && row.liveness !== "blocked" && issueStatus !== "cancelled")
    return label("Task progress verified", "Task owner", "Check the recorded change against the requested result.");
  if (["done", "cancelled"].includes(issueStatus))
    return label("Task closed", "Task owner", "Review the recorded outcome if needed.");
  if (row.review)
    return label(row.review, "Assignee and routing coordinator", "Check the original task and its current execution before any further attempt.");
  if (row.runId !== row.sourceRunId && row.status === "succeeded")
    return label(row.liveness === "blocked" ? "Run reported a blocker" : "Task progress unverified",
      "Assigned agent", "Check for a saved change on the original task. A successful process alone does not establish progress.");
  if (row.runId !== row.sourceRunId && row.processStartedAt && row.status === "running")
    return label(row.progressAt ? "Continuation producing output" : "Continuation process started",
      "Assigned agent", "Wait for a recorded change on the original task.");
  if (row.providerWait || row.status === "scheduled_retry")
    return label("Paperclip owns the scheduled retry", "Paperclip scheduler", "Check the scheduled time and actual start. If an old provider still holds it after a switch, have the host operator inspect the wait.");
  if (row.status === "queued" || row.status === "running")
    return label("Waiting for a provider process", "Paperclip scheduler", "Check the run's current execution stage. Wait for process start before counting this as resumed.");
  if (unconfirmedRetry)
    return label("Retry receipt missing", "Paperclip host operator",
      "Look for the exact successor in Paperclip and reconcile external effects before deciding whether to retry.");
  return label("Continuation pending", "Smart Router and assignee",
    "Check the provider and current task execution. Use the existing Paperclip recovery action if the router cannot safely resume it.");
}
