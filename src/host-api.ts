/**
 * Minimal client for the local Paperclip REST API, used by the worker in auto
 * mode. Paperclip has no plugin capability for changing an agent's adapter,
 * so the worker uses a board API key that the operator stores in Paperclip's
 * secret store (see docs/security.md). The client is deliberately narrow:
 *
 * - it only talks to a loopback address (no SSRF surface);
 * - it reaches the agent switch and retry endpoints, the issue execution
 *   projection, recent original-task activity and the company issue endpoint for incidents;
 * - the key is resolved by the caller for each operation, never cached, and
 *   never appears in errors, logs or events.
 */

import { applyAdapterTransition, retryTransient, type AdapterSource } from "./core/adapter-transition.ts";
import { taskEvidence } from "./core/task-evidence.ts";
import type { SwitchPlan } from "./core/switch-plan.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

export class HostApiError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

/** Accepts only http(s) URLs on a loopback host, without credentials or path. */
export function parseApiBase(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new HostApiError("paperclipApiBase is not configured", 0);
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new HostApiError("paperclipApiBase is not a valid URL", 0);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new HostApiError("paperclipApiBase must use http or https", 0);
  if (!LOOPBACK.has(url.hostname)) throw new HostApiError("paperclipApiBase must point to this machine (127.0.0.1, ::1 or localhost)", 0);
  if (url.username || url.password) throw new HostApiError("paperclipApiBase must not contain credentials", 0);
  return url.origin;
}

type Json = Record<string, unknown>;
type Fetch = (input: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal; redirect: "error" }) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

export class HostApi {
  private readonly base: string;
  private readonly key: () => Promise<string>;
  private readonly fetchImpl: Fetch;

  constructor(base: string, key: () => Promise<string>, fetchImpl: Fetch = fetch as unknown as Fetch) {
    this.base = parseApiBase(base);
    this.key = key;
    this.fetchImpl = fetchImpl;
  }

  private async request<T>(method: "GET" | "POST" | "PATCH", path: string, body?: Json): Promise<T> {
    const token = await this.key();
    if (!token || /\s/.test(token)) throw new HostApiError("the configured Paperclip API key is empty or malformed", 0);
    const response = await this.fetchImpl(`${this.base}/api${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20_000),
      redirect: "error",
    });
    const text = await response.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!response.ok) {
      const message = data && typeof data === "object" && typeof (data as Json).error === "string" ? String((data as Json).error).slice(0, 200) : `HTTP ${response.status}`;
      throw new HostApiError(`Paperclip API ${method} failed: ${message}`, response.status);
    }
    return data as T;
  }

  private agentPath(agentId: string): string {
    if (!UUID.test(agentId)) throw new HostApiError("invalid agent id", 0);
    return `/agents/${agentId}`;
  }

  async configurationRevision(agentId: string): Promise<string | undefined> {
    const cfg = await this.request<{ configurationRevision?: string }>("GET", `${this.agentPath(agentId)}/configuration`);
    return typeof cfg?.configurationRevision === "string" ? cfg.configurationRevision : undefined;
  }

  /** Latest stored config revision; its snapshot equals the current configuration. */
  async latestRevisionId(agentId: string): Promise<string | null> {
    const path = `${this.agentPath(agentId)}/config-revisions`;
    const revisions = await retryTransient(() => this.request<Array<{ id: string; createdAt: string }>>("GET", path));
    if (!Array.isArray(revisions) || !revisions.length) return null;
    return [...revisions].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0].id;
  }

  async switchAdapter(source: AdapterSource, patch: SwitchPlan["patch"], restoreRevisionId: string | null, beforeWrite?: () => Promise<void>): Promise<void> {
    const path = this.agentPath(source.id);
    await applyAdapterTransition(async (method, suffix, body) => {
      if (method !== "GET") await beforeWrite?.();
      return this.request(method, path + suffix, body);
    }, source, patch, restoreRevisionId);
  }

  async issueExecution(issueId: string) {
    if (!UUID.test(issueId)) throw new HostApiError("invalid issue id", 0);
    return this.request<{ runId: string; agentId: string; recoveryAction: unknown;
      execution: { phase?: string } | null } | null>("GET", `/issues/${issueId}/execution`);
  }

  /** Never persist event bodies, issue text or general tool activity. */
  async taskEvidence(scope: Parameters<typeof taskEvidence>[0]) {
    if (![scope.companyId, scope.issueId, scope.agentId, scope.runId].every((id) => UUID.test(id))) {
      throw new HostApiError("invalid task evidence scope", 0);
    }
    const events = await this.request<unknown>("GET", `/issues/${scope.issueId}/activity?view=recent`);
    if (!Array.isArray(events)) throw new HostApiError("Invalid Paperclip activity response", 0);
    return taskEvidence(scope, events);
  }

  /** Requests an idempotent retry of the exact failed run on the current configuration. */
  async retryFailedRun(agentId: string, failedRunId: string): Promise<string | null> {
    if (!UUID.test(failedRunId)) throw new HostApiError("invalid run id", 0);
    const path = `${this.agentPath(agentId)}/wakeup`;
    const receipt = await this.request<{ status?: string; id?: string; retryOfRunId?: string; agentId?: string }>("POST", path, {
      source: "on_demand",
      triggerDetail: "manual",
      reason: "retry_failed_run",
      failedRunId,
      idempotencyKey: `smart-router:${failedRunId}`,
    });
    if (receipt?.status === "skipped") return null;
    if (!receipt?.id || !UUID.test(receipt.id) || receipt.agentId !== agentId || receipt.retryOfRunId !== failedRunId) {
      throw new HostApiError("Paperclip did not confirm the exact successor run. Check the task before retrying.", 0);
    }
    return receipt.id;
  }

  /** Older receipts contain a human-readable issue identifier instead of a UUID. */
  async incidentClosed(companyId: string, ref: string): Promise<boolean> {
    if (!UUID.test(companyId) || !(UUID.test(ref) || /^[a-z][a-z0-9]{0,31}-[0-9]{1,12}$/i.test(ref))) return false;
    const issue = await this.request<{ companyId?: string; identifier?: string; id?: string; status?: string }>(
      "GET", `/issues/${ref}`);
    return issue?.companyId === companyId && (issue.id === ref || issue.identifier === ref) &&
      (issue.status === "done" || issue.status === "cancelled");
  }

  /** One follow-up per task until the preceding incident is confirmed closed. */
  async openRoutingIncident(input: { companyId: string; agentId: string; agentName: string; runId: string; issueId: string; managerId: string | null; reason: string; previousIncident?: string }): Promise<string> {
    if (![input.companyId, input.agentId, input.runId, input.issueId].every((id) => UUID.test(id)) ||
        (input.managerId !== null && !UUID.test(input.managerId))) throw new HostApiError("invalid routing incident scope", 0);
    const response = await retryTransient(() => this.request<{ id?: string; identifier?: string } | null>("POST", `/companies/${input.companyId}/issues`, {
      title: `Smart Router needs help for ${input.agentName}`.slice(0, 160),
      description: `Automatic recovery could not continue the [interrupted task](/issues/${input.issueId}) for ${input.agentName}.\n\n${input.reason}\n\nCheck the agent's routing and existing access. Resume the interrupted task through Paperclip once it is ready.`,
      priority: "high",
      status: "todo",
      assigneeAgentId: input.managerId,
      kvLabels: { "smart-router-incident": "true" },
      idempotencyKey: `smart-router:incident:${input.issueId}:${input.previousIncident ?? "first"}`,
      allowDuplicate: true,
    }));
    if (!response?.id || !UUID.test(response.id)) throw new HostApiError("Paperclip did not confirm the routing incident", 0);
    return response.identifier ?? response.id;
  }
}
