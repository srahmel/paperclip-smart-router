import type { PaidApiSettings } from "./types.ts";

/**
 * Paid-API budget ledger. Every paid request must hold a reservation before
 * it starts. Reservations and commits are applied under the service mutex,
 * so concurrent requests cannot exceed a limit. When a limit is missing, the
 * router cannot guarantee enforcement and refuses paid requests.
 */

export interface Reservation {
  id: string;
  agentId: string;
  taskId: string | null;
  estimatedUsd: number;
  actualUsd: number | null;
  status: "reserved" | "committed" | "released";
  createdAt: string;
  day: string;
  month: string;
}

export interface BudgetState {
  schemaVersion: 1;
  reservations: Reservation[];
  /** Threshold notifications already sent, keyed by scope and period. */
  notified: string[];
}

export type BudgetDecision =
  | { ok: true; reservation: Reservation; thresholdCrossed: string[] }
  | { ok: false; reason: "paid_disabled" | "not_enforceable" | "invalid_amount" | "daily_limit" | "monthly_limit" | "agent_daily_limit" | "task_limit" };

export function emptyBudget(): BudgetState {
  return { schemaVersion: 1, reservations: [], notified: [] };
}

export function parseBudget(raw: unknown): BudgetState {
  if (!raw || typeof raw !== "object" || (raw as BudgetState).schemaVersion !== 1) return emptyBudget();
  const b = raw as BudgetState;
  return { schemaVersion: 1, reservations: [...(b.reservations ?? [])], notified: [...(b.notified ?? [])] };
}

const dayKey = (d: Date) => d.toISOString().slice(0, 10);
const monthKey = (d: Date) => d.toISOString().slice(0, 7);

/** Counted spend: actual cost for committed, estimate for open reservations. */
function counted(r: Reservation): number {
  if (r.status === "released") return 0;
  if (r.status === "committed") return r.actualUsd ?? r.estimatedUsd;
  return r.estimatedUsd;
}

export function spend(budget: BudgetState, now: Date) {
  const day = dayKey(now);
  const month = monthKey(now);
  let daily = 0;
  let monthly = 0;
  const perAgentDaily: Record<string, number> = {};
  for (const r of budget.reservations) {
    const c = counted(r);
    if (r.month === month) monthly += c;
    if (r.day === day) {
      daily += c;
      perAgentDaily[r.agentId] = (perAgentDaily[r.agentId] ?? 0) + c;
    }
  }
  return { daily, monthly, perAgentDaily };
}

export function enforceable(settings: PaidApiSettings): boolean {
  return settings.dailyLimitUsd > 0 && settings.monthlyLimitUsd > 0 && settings.perAgentDailyLimitUsd > 0 && settings.perTaskLimitUsd > 0;
}

/** Read-only check used when ranking paid providers. */
export function canAfford(settings: PaidApiSettings, budget: BudgetState, agentId: string, amountUsd: number, now: Date): true | string {
  const probe = reserve(settings, structuredClone(budget), { id: "probe", agentId, taskId: null, estimatedUsd: amountUsd }, now);
  return probe.ok ? true : probe.reason;
}

export function reserve(
  settings: PaidApiSettings,
  budget: BudgetState,
  request: { id: string; agentId: string; taskId: string | null; estimatedUsd: number },
  now: Date,
): BudgetDecision {
  if (!settings.enabled) return { ok: false, reason: "paid_disabled" };
  if (!enforceable(settings)) return { ok: false, reason: "not_enforceable" };
  const amount = request.estimatedUsd;
  if (!Number.isFinite(amount) || amount <= 0) return { ok: false, reason: "invalid_amount" };
  if (amount > settings.perTaskLimitUsd) return { ok: false, reason: "task_limit" };
  const s = spend(budget, now);
  if (request.taskId) {
    const taskTotal = budget.reservations.filter((r) => r.taskId === request.taskId).reduce((n, r) => n + counted(r), 0);
    if (taskTotal + amount > settings.perTaskLimitUsd) return { ok: false, reason: "task_limit" };
  }
  if (s.daily + amount > settings.dailyLimitUsd) return { ok: false, reason: "daily_limit" };
  if (s.monthly + amount > settings.monthlyLimitUsd) return { ok: false, reason: "monthly_limit" };
  if ((s.perAgentDaily[request.agentId] ?? 0) + amount > settings.perAgentDailyLimitUsd) return { ok: false, reason: "agent_daily_limit" };

  const reservation: Reservation = {
    id: request.id,
    agentId: request.agentId,
    taskId: request.taskId,
    estimatedUsd: amount,
    actualUsd: null,
    status: "reserved",
    createdAt: now.toISOString(),
    day: dayKey(now),
    month: monthKey(now),
  };
  budget.reservations.push(reservation);
  return { ok: true, reservation, thresholdCrossed: thresholds(settings, budget, request.agentId, now) };
}

function thresholds(settings: PaidApiSettings, budget: BudgetState, agentId: string, now: Date): string[] {
  const s = spend(budget, now);
  const pct = settings.warnPercent / 100;
  const crossed: string[] = [];
  const check = (key: string, used: number, limit: number) => {
    if (limit > 0 && used >= limit * pct && !budget.notified.includes(key)) {
      budget.notified.push(key);
      crossed.push(key);
    }
  };
  check(`daily:${dayKey(now)}`, s.daily, settings.dailyLimitUsd);
  check(`monthly:${monthKey(now)}`, s.monthly, settings.monthlyLimitUsd);
  check(`agent:${agentId}:${dayKey(now)}`, s.perAgentDaily[agentId] ?? 0, settings.perAgentDailyLimitUsd);
  return crossed;
}

export function commit(budget: BudgetState, reservationId: string, actualUsd: number): boolean {
  const r = budget.reservations.find((x) => x.id === reservationId);
  if (!r || r.status !== "reserved" || !Number.isFinite(actualUsd) || actualUsd < 0) return false;
  r.status = "committed";
  r.actualUsd = actualUsd;
  return true;
}

export function release(budget: BudgetState, reservationId: string): boolean {
  const r = budget.reservations.find((x) => x.id === reservationId);
  if (!r || r.status !== "reserved") return false;
  r.status = "released";
  return true;
}

/** Drops reservations older than ~13 months so the document stays bounded. */
export function pruneBudget(budget: BudgetState, now: Date): void {
  const cutoff = now.getTime() - 400 * 86_400_000;
  budget.reservations = budget.reservations.filter((r) => Date.parse(r.createdAt) >= cutoff);
  budget.notified = budget.notified.slice(-500);
}
