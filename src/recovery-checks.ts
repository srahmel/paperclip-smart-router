import type { DocumentStore } from "./core/store.ts";
import { Mutex } from "./core/store.ts";
import type { RecoveryRow } from "./recovery.ts";

const MINUTE = 60_000;
const RETENTION = 7 * 24 * 60 * MINUTE;

type Check = {
  sourceRunId: string;
  issueId: string;
  agentId: string;
  since: number;
  expected?: string;
  runId?: string;
  checkedAt?: number;
  reads?: number;
  review?: string;
  evidence?: RecoveryRow["evidence"];
  settled?: boolean;
};

type Checks = Record<string, Check>;
type Batch = Record<string, string | null>;

export function matchesContinuation(row: RecoveryRow, expected?: string) {
  return row.runId !== row.sourceRunId && row.agentId === row.sourceAgentId &&
    row.issueId === row.sourceContext && row.issueId === row.contextIssueId &&
    Date.parse(row.createdAt ?? "") >= Date.parse(row.sourceAt) &&
    (!row.processStartedAt || Date.parse(row.processStartedAt) >= Date.parse(row.createdAt ?? "")) &&
    (expected ? row.runId === expected && row.retryOfRunId === row.sourceRunId :
      !row.retryOfRunId || row.retryOfRunId === row.sourceRunId);
}

type Inspect = {
  rows: (batch: Batch) => Promise<RecoveryRow[]>;
  evidence: (row: RecoveryRow) => Promise<RecoveryRow["evidence"]>;
  notify: (check: Readonly<Check>, reason: string, row?: RecoveryRow) => Promise<void>;
};

/** One persisted watch for each interrupted task. A receipt pins the exact retry
 * even if another run or a different assignee later works on that task. */
export class RecoveryChecks {
  private mutex = new Mutex();
  private store: DocumentStore;
  private now: () => number;

  constructor(store: DocumentStore, now: () => number = Date.now) {
    this.store = store;
    this.now = now;
  }

  private key(companyId: string) { return `task-checks-${companyId}`; }

  async load(companyId: string): Promise<Checks> {
    return (await this.store.get(this.key(companyId)) as Checks | null) ?? {};
  }

  async track(companyId: string, issueId: string, agentId: string, sourceRunId: string, expected?: string) {
    await this.mutex.run(async () => {
      const checks = await this.load(companyId);
      const old = checks[sourceRunId];
      if (old && (!expected || old.expected)) return;
      // Coalesce superseded host waits, but always account for an explicit dispatch.
      for (const [id, check] of Object.entries(checks)) {
        if (check.issueId === issueId && !check.expected && !check.settled) delete checks[id];
      }
      checks[sourceRunId] = { sourceRunId, agentId, issueId, expected, since: this.now() };
      await this.store.set(this.key(companyId), checks);
    });
  }

  async inspect(companyId: string, handlers: Inspect) {
    await this.mutex.run(async () => {
      const checks = await this.load(companyId);
      const now = this.now();
      const before = JSON.stringify(checks);
      const batch: Batch = {};
      for (const [id, check] of Object.entries(checks)) {
        if (now - check.since > RETENTION) delete checks[id];
        else if (!check.settled) batch[id] = check.expected ?? null;
      }
      if (Object.keys(batch).length) {
        const rows = new Map((await handlers.rows(batch)).map(row => [row.sourceRunId, row]));
        for (const id of Object.keys(batch)) {
          const check = checks[id];
          const row = rows.get(id);
          const warn = async (reason: string, terminal = true) => {
            if (terminal) check.settled = true;
            if (check.review) return;
            check.review = reason;
            // Record the notification intent before dispatch. Never wake the task here.
            await this.store.set(this.key(companyId), checks);
            await handlers.notify(check, reason, row);
          };
          if (!row || row.issueId !== check.issueId || row.sourceAgentId !== check.agentId) {
            if (now - check.since >= 5 * MINUTE) await warn("Retry could not be matched to the original task");
            continue;
          }
          // Paperclip keeps the original schedule on completed and failed retries.
          if (row.runId === id || (row.providerWait && !row.processStartedAt) || row.status === "scheduled_retry") {
            if (row.scheduledAt) {
              if (now - Date.parse(row.scheduledAt) >= 15 * MINUTE) await warn("Scheduled retry overdue", false);
            } else if (now - check.since >= 15 * MINUTE) await warn("No successor process observed", false);
            continue;
          }
          if (!matchesContinuation(row, check.expected)) {
            await warn("Continuation identity or execution context changed");
            continue;
          }
          if (check.runId !== row.runId) {
            check.runId = row.runId;
            check.reads = 0;
            delete check.checkedAt;
            delete check.review;
          }
          if (row.status === "queued" || row.status === "running") {
            if (!row.processStartedAt && now - Date.parse(row.createdAt!) >= 15 * MINUTE)
              await warn("Continuation has no process start", false);
            if (row.processStartedAt && now - Date.parse(row.progressAt ?? row.processStartedAt) >= 30 * MINUTE)
              await warn("No recent process output", false);
            continue;
          }
          delete check.review;
          if (row.liveness === "blocked" || row.status === "cancelled") {
            check.settled = true;
            continue;
          }
          if (row.status !== "succeeded" || !row.processStartedAt || !row.finishedAt) {
            await warn("Continuation failed or never started");
            continue;
          }
          // Allow a second read for delayed activity. Do not retry the agent.
          if (check.checkedAt !== undefined && now - check.checkedAt < 5 * MINUTE) continue;
          check.checkedAt = now;
          check.reads = (check.reads ?? 0) + 1;
          try {
            check.evidence = await handlers.evidence(row);
          } catch {
            if (check.reads >= 2) await warn("Task evidence could not be read");
            continue;
          }
          if (check.evidence) {
            check.settled = true;
            delete check.review;
          } else if (check.reads >= 2) await warn("Successful run without verified task progress");
        }
      }
      if (JSON.stringify(checks) !== before) await this.store.set(this.key(companyId), checks);
    });
  }
}
