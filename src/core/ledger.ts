/**
 * Persistent action ledger for external side effects (emails, record
 * changes, payments, deployments, deletions, API mutations).
 *
 * An agent records intent before acting and the outcome afterwards, keyed by
 * an idempotency key scoped to company and issue. A run that resumes the task
 * on another provider checks the ledger first: completed actions are not
 * repeated, and an action that started without a verified outcome is
 * ambiguous and requires reconciliation instead of a blind retry.
 */

export type LedgerStatus = "pending" | "succeeded" | "failed" | "ambiguous" | "resolved_done" | "resolved_retry";

export interface LedgerEntry {
  scopeKey: string;
  companyId: string;
  issueId: string | null;
  agentId: string;
  key: string;
  kind: string;
  summary: string;
  status: LedgerStatus;
  runId: string;
  correlationId: string;
  reference: string | null;
  createdAt: string;
  updatedAt: string;
  attempts: number;
}

export interface LedgerState {
  schemaVersion: 1;
  entries: Record<string, LedgerEntry>;
}

export type BeginResult =
  | { decision: "proceed"; entry: LedgerEntry }
  | { decision: "already_completed"; entry: LedgerEntry }
  | { decision: "reconcile_required"; entry: LedgerEntry };

export const ACTION_KINDS = ["email", "external_record", "payment", "database_write", "file_deletion", "git", "deployment", "api_mutation", "other"] as const;

export function emptyLedger(): LedgerState {
  return { schemaVersion: 1, entries: {} };
}

export function parseLedger(raw: unknown): LedgerState {
  if (!raw || typeof raw !== "object" || (raw as LedgerState).schemaVersion !== 1) return emptyLedger();
  return { schemaVersion: 1, entries: { ...((raw as LedgerState).entries ?? {}) } };
}

const KEY_RE = /^[A-Za-z0-9._:-]{1,120}$/;

export function scopeKey(companyId: string, issueId: string | null, key: string): string {
  return `${companyId}/${issueId ?? "-"}/${key}`;
}

export class LedgerError extends Error {}

export function begin(
  ledger: LedgerState,
  input: { companyId: string; issueId: string | null; agentId: string; runId: string; key: string; kind: string; summary: string },
  now: Date,
): BeginResult {
  if (!KEY_RE.test(input.key)) throw new LedgerError("idempotency key must be 1-120 characters of A-Z a-z 0-9 . _ : -");
  if (!(ACTION_KINDS as readonly string[]).includes(input.kind)) throw new LedgerError(`unknown action kind ${input.kind}`);
  const sk = scopeKey(input.companyId, input.issueId, input.key);
  const nowIso = now.toISOString();
  const existing = ledger.entries[sk];
  if (existing) {
    if (existing.status === "succeeded" || existing.status === "resolved_done") return { decision: "already_completed", entry: existing };
    if (existing.status === "pending" && existing.runId === input.runId) return { decision: "proceed", entry: existing };
    if (existing.status === "failed" || existing.status === "resolved_retry") {
      // A verified failure (or an operator decision) allows a new attempt.
      existing.status = "pending";
      existing.runId = input.runId;
      existing.attempts += 1;
      existing.updatedAt = nowIso;
      return { decision: "proceed", entry: existing };
    }
    // pending from another run, or ambiguous: outcome unknown.
    existing.status = "ambiguous";
    existing.updatedAt = nowIso;
    return { decision: "reconcile_required", entry: existing };
  }
  const entry: LedgerEntry = {
    scopeKey: sk,
    companyId: input.companyId,
    issueId: input.issueId,
    agentId: input.agentId,
    key: input.key,
    kind: input.kind,
    summary: input.summary.slice(0, 300),
    status: "pending",
    runId: input.runId,
    correlationId: `${input.runId}:${input.key}`,
    reference: null,
    createdAt: nowIso,
    updatedAt: nowIso,
    attempts: 1,
  };
  ledger.entries[sk] = entry;
  return { decision: "proceed", entry };
}

export function complete(
  ledger: LedgerState,
  input: { companyId: string; issueId: string | null; key: string; runId: string; outcome: "succeeded" | "failed" | "unknown"; reference?: string | null },
  now: Date,
): LedgerEntry {
  const entry = ledger.entries[scopeKey(input.companyId, input.issueId, input.key)];
  if (!entry) throw new LedgerError("no action was started with this key");
  if (entry.runId !== input.runId && entry.status === "pending") throw new LedgerError("action belongs to another run");
  if (entry.status === "succeeded" || entry.status === "resolved_done") return entry;
  entry.status = input.outcome === "unknown" ? "ambiguous" : input.outcome;
  entry.reference = input.reference ? String(input.reference).slice(0, 200) : entry.reference;
  entry.updatedAt = now.toISOString();
  return entry;
}

/** Marks pending actions of an interrupted run as ambiguous. */
export function markRunInterrupted(ledger: LedgerState, runId: string, now: Date): LedgerEntry[] {
  const changed: LedgerEntry[] = [];
  for (const entry of Object.values(ledger.entries)) {
    if (entry.runId === runId && entry.status === "pending") {
      entry.status = "ambiguous";
      entry.updatedAt = now.toISOString();
      changed.push(entry);
    }
  }
  return changed;
}

export function resolve(ledger: LedgerState, scopeKeyValue: string, decision: "done" | "retry", now: Date): LedgerEntry {
  const entry = ledger.entries[scopeKeyValue];
  if (!entry) throw new LedgerError("unknown ledger entry");
  if (entry.status !== "ambiguous") throw new LedgerError("only ambiguous actions need reconciliation");
  entry.status = decision === "done" ? "resolved_done" : "resolved_retry";
  entry.updatedAt = now.toISOString();
  return entry;
}

export function pruneLedger(ledger: LedgerState, now: Date, retentionDays = 90): void {
  const cutoff = now.getTime() - retentionDays * 86_400_000;
  for (const [k, e] of Object.entries(ledger.entries)) {
    const open = e.status === "pending" || e.status === "ambiguous";
    if (!open && Date.parse(e.updatedAt) < cutoff) delete ledger.entries[k];
  }
}
