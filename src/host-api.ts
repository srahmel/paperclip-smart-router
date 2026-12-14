/**
 * Minimal client for the local Paperclip REST API, used by the worker in auto
 * mode. Paperclip has no plugin capability for changing an agent's adapter,
 * so the worker uses a board API key that the operator stores in Paperclip's
 * secret store (see docs/security.md). The client is deliberately narrow:
 *
 * - it only talks to a loopback address (no SSRF surface);
 * - it only reaches the agent configuration, revision, rollback and wakeup
 *   endpoints of one agent UUID at a time;
 * - the key is resolved by the caller for each operation, never cached, and
 *   never appears in errors, logs or events.
 */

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

  private async request<T>(method: "GET" | "POST" | "PATCH", agentId: string, suffix: string, body?: Json): Promise<T> {
    if (!UUID.test(agentId)) throw new HostApiError("invalid agent id", 0);
    const token = await this.key();
    if (!token || /\s/.test(token)) throw new HostApiError("the configured Paperclip API key is empty or malformed", 0);
    const response = await this.fetchImpl(`${this.base}/api/agents/${agentId}${suffix}`, {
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
      throw new HostApiError(`Paperclip API ${method} ${suffix || "/"} failed: ${message}`, response.status);
    }
    return data as T;
  }

  async configurationRevision(agentId: string): Promise<string | undefined> {
    const cfg = await this.request<{ configurationRevision?: string }>("GET", agentId, "/configuration");
    return typeof cfg?.configurationRevision === "string" ? cfg.configurationRevision : undefined;
  }

  /** Latest stored config revision; its snapshot equals the current configuration. */
  async latestRevisionId(agentId: string): Promise<string | null> {
    const revisions = await this.request<Array<{ id: string; createdAt: string }>>("GET", agentId, "/config-revisions");
    if (!Array.isArray(revisions) || !revisions.length) return null;
    return [...revisions].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0].id;
  }

  async patchAdapter(agentId: string, patch: { adapterType: string; adapterConfig: Json }, expectedConfigurationRevision?: string): Promise<void> {
    const body: Json = { adapterType: patch.adapterType, adapterConfig: patch.adapterConfig };
    if (expectedConfigurationRevision) body.expectedConfigurationRevision = expectedConfigurationRevision;
    await this.request("PATCH", agentId, "", body);
  }

  async rollback(agentId: string, revisionId: string): Promise<void> {
    if (!UUID.test(revisionId)) throw new HostApiError("invalid revision id", 0);
    await this.request("POST", agentId, `/config-revisions/${revisionId}/rollback`, {});
  }

  /** Requests an idempotent retry of the exact failed run on the current configuration. */
  async retryFailedRun(agentId: string, failedRunId: string): Promise<boolean> {
    if (!UUID.test(failedRunId)) throw new HostApiError("invalid run id", 0);
    const receipt = await this.request<{ status?: string }>("POST", agentId, "/wakeup", {
      source: "on_demand",
      triggerDetail: "manual",
      reason: "retry_failed_run",
      failedRunId,
      idempotencyKey: `smart-router:${failedRunId}`,
    });
    return receipt?.status !== "skipped";
  }
}
