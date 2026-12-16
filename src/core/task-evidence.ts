type EvidenceScope = {
  companyId: string;
  issueId: string;
  agentId: string;
  runId: string;
  processStartedAt: string;
  finishedAt: string;
};

type EvidenceResult = { action: string; at: string } | null;

const PROGRESS_STATUSES = new Set(["done", "in_review"]);

export function taskEvidence(scope: EvidenceScope, events: readonly unknown[]): EvidenceResult {
  if (
    !nonEmpty(scope.companyId) ||
    !nonEmpty(scope.issueId) ||
    !nonEmpty(scope.agentId) ||
    !nonEmpty(scope.runId)
  ) {
    return null;
  }

  const startedAt = validTime(scope.processStartedAt);
  const finishedAt = validTime(scope.finishedAt);
  if (startedAt === null || finishedAt === null || startedAt > finishedAt) {
    return null;
  }

  let best: { action: string; time: number; at: string } | null = null;

  for (const event of events) {
    if (!isRecord(event)) {
      continue;
    }

    if (
      event.companyId !== scope.companyId ||
      event.entityType !== "issue" ||
      event.entityId !== scope.issueId ||
      event.runId !== scope.runId ||
      event.agentId !== scope.agentId ||
      event.actorType !== "agent" ||
      typeof event.action !== "string" ||
      typeof event.createdAt !== "string"
    ) {
      continue;
    }

    const time = validTime(event.createdAt);
    if (time === null || time < startedAt || time > finishedAt) {
      continue;
    }

    if (!qualifies(event.action, event.details)) {
      continue;
    }

    if (best === null || time < best.time) {
      best = { action: event.action, time, at: new Date(time).toISOString() };
    }
  }

  return best === null ? null : { action: best.action, at: best.at };
}

function qualifies(action: string, details: unknown): boolean {
  if (!isRecord(details)) {
    return false;
  }

  if (action === "issue.document_created" || action === "issue.document_updated") {
    return nonEmpty(details.key) && !details.key.toLowerCase().includes("continuation");
  }

  if (action === "issue.work_product_created" || action === "issue.work_product_updated") {
    return nonEmpty(details.workProductId);
  }

  if (action === "issue.updated") {
    const previous = details._previous;
    return (
      typeof details.status === "string" &&
      PROGRESS_STATUSES.has(details.status) &&
      isRecord(previous) &&
      nonEmpty(previous.status) &&
      previous.status !== details.status
    );
  }

  return false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function validTime(value: string): number | null {
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : time;
}
