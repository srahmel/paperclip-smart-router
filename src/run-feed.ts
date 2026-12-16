import type { PluginContext } from "@paperclipai/plugin-sdk";
import type { RunFailureInput } from "./core/classify.ts";
import type { RouterService } from "./core/service.ts";

export type RunResult = RunFailureInput & {
  companyId: string;
  runId: string;
  agentId: string;
  issueId: string | null;
  contextIssueId?: string | null;
  sourceRunId?: string | null;
  adapterType?: string | null;
  managedConnection?: boolean;
  startedAt: string | null;
  finishedAt: string;
  model: string | null;
};

// Keep raw logs, task content and credentials out of the worker.
export const TERMINAL_RUNS = `SELECT id AS "runId", company_id AS "companyId", agent_id AS "agentId",
       status, started_at AS "startedAt", finished_at AS "finishedAt",
       error_code AS "errorCode", left(error, 2000) AS error,
       COALESCE(issue_id::text, native_issue_id::text, NULLIF(context_snapshot ->> 'issueId', ''),
                NULLIF(context_snapshot ->> 'taskId', '')) AS "issueId",
       context_snapshot ->> 'issueId' AS "contextIssueId",
       usage_json ->> 'model' AS model, result_json ->> 'errorFamily' AS "errorFamily",
       runner_profile_json #>> '{adapterDispatch,adapterType}' AS "adapterType",
       jsonb_typeof(context_snapshot -> 'aiConnection') IS NOT DISTINCT FROM 'object' AS "managedConnection",
       result_json #>> '{providerLimitWait,sourceRunId}' AS "sourceRunId",
       CASE WHEN error_code = 'provider_limit_wait' THEN
         CASE WHEN result_json #>> '{providerLimitWait,resetReported}' = 'true'
              THEN result_json #>> '{providerLimitWait,resetAt}' END
         ELSE result_json ->> 'retryNotBefore' END AS "retryNotBefore",
       result_json -> 'providerFailure' AS "providerFailure",
       jsonb_build_object('category', result_json #>> '{terminalSessionFailure,category}',
                          'title', result_json #>> '{terminalSessionFailure,title}') AS "terminalSessionFailure"
  FROM public.heartbeat_runs
 WHERE company_id = $1 AND finished_at >= $2::timestamptz AND finished_at <= $3::timestamptz
   AND status IN ('failed', 'timed_out', 'cancelled', 'interrupted', 'succeeded')
   AND NOT (id = ANY(string_to_array($4, ',')::uuid[]))
 ORDER BY finished_at, id LIMIT 101`;

/** One writer per company. Do not route from an incomplete batch. */
export async function collectRuns(
  ctx: PluginContext, service: RouterService, companyId: string, initialSince: string,
  accept: (run: RunResult) => Promise<void>,
) {
  const through = new Date();
  const feed = await service.openFeed(companyId, initialSince);
  const seen = new Set(Object.keys(feed.seen));
  const rows = await scoped(() => ctx.db.query<RunResult>(TERMINAL_RUNS,
    [companyId, feed.since, through.toISOString(), [...seen].join(",")]));
  let processed = 0;
  for (const row of rows.slice(0, 100)) {
    if (row.companyId !== companyId || !row.agentId || !row.runId || !Number.isFinite(Date.parse(row.finishedAt))) {
      throw new Error("Invalid Paperclip run in company feed");
    }
    if (seen.has(row.runId)) continue;
    await accept(row);
    seen.add(row.runId);
    processed++;
  }
  if (rows.length > 100) throw new Error("Run backlog exceeds 100 entries. Processing continues next minute.");
  await service.advanceFeed(companyId, through);
  return processed;
}

export const isScopeConflict = (err: unknown) =>
  err instanceof Error && err.message === "Missing or unknown invocation scope";

/** The host rejected this RPC before dispatch. Never replay a sweep or an HTTP write. */
export async function scoped<T>(operation: () => Promise<T>): Promise<T> {
  for (const ms of [100, 350, 1_000]) {
    try { return await operation(); } catch (err) {
      if (!isScopeConflict(err)) throw err;
      await new Promise((resolve) => setTimeout(resolve, ms));
    }
  }
  return operation();
}
