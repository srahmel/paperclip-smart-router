/**
 * Browser-side calls to Paperclip's own REST API. They run with the signed-in
 * board user's session, so Paperclip enforces that user's authorization and
 * records every configuration change as an agent config revision.
 */

type Json = Record<string, unknown>;

export class HostApiError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

async function request<T>(method: "GET" | "POST" | "PATCH", path: string, body?: Json): Promise<T> {
  const response = await fetch("/api" + path, {
    method,
    credentials: "same-origin",
    cache: "no-store",
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!response.ok) {
    const message = data && typeof data === "object" && typeof (data as Json).error === "string" ? String((data as Json).error) : `Paperclip returned HTTP ${response.status}`;
    throw new HostApiError(message, response.status);
  }
  return data as T;
}

const agentPath = (agentId: string) => "/agents/" + encodeURIComponent(agentId);

export async function configurationRevision(agentId: string): Promise<string | undefined> {
  const cfg = await request<{ configurationRevision?: string }>("GET", agentPath(agentId) + "/configuration");
  return typeof cfg.configurationRevision === "string" ? cfg.configurationRevision : undefined;
}

/** Latest stored config revision; its snapshot equals the current configuration. */
export async function latestRevisionId(agentId: string): Promise<string | null> {
  const revisions = await request<Array<{ id: string; createdAt: string }>>("GET", agentPath(agentId) + "/config-revisions");
  if (!Array.isArray(revisions) || !revisions.length) return null;
  return [...revisions].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0].id;
}

export async function patchAdapter(agentId: string, patch: { adapterType: string; adapterConfig: Json }, expectedConfigurationRevision?: string) {
  const body: Json = { adapterType: patch.adapterType, adapterConfig: patch.adapterConfig };
  if (expectedConfigurationRevision) body.expectedConfigurationRevision = expectedConfigurationRevision;
  return request<Json>("PATCH", agentPath(agentId), body);
}

export async function rollback(agentId: string, revisionId: string) {
  return request<Json>("POST", agentPath(agentId) + "/config-revisions/" + encodeURIComponent(revisionId) + "/rollback", {});
}

/** A manual wake bypasses Paperclip's per-agent wait for the old provider's reset. */
export async function wake(agentId: string, reason: string) {
  return request<Json>("POST", agentPath(agentId) + "/wakeup", { source: "on_demand", triggerDetail: "manual", reason, forceFreshSession: true });
}

/** Models Paperclip reports for an adapter (what the CLI supports, not what a subscription allows). */
export async function adapterModels(companyId: string, adapterType: string): Promise<unknown> {
  return request<unknown>("GET", "/companies/" + encodeURIComponent(companyId) + "/adapters/" + encodeURIComponent(adapterType) + "/models");
}

/** Agent types Paperclip supports on this instance. */
export async function adapterList(companyId: string): Promise<unknown> {
  return request<unknown>("GET", "/adapters?companyId=" + encodeURIComponent(companyId));
}

/** Paperclip's login check for a CLI: reads local login state only, never runs a command or a model request. */
export async function loginSignal(companyId: string, adapterType: string): Promise<unknown> {
  return request<unknown>("GET", "/companies/" + encodeURIComponent(companyId) + "/adapters/" + encodeURIComponent(adapterType) + "/auth-signal");
}

/** Paperclip's full environment test. It sends one small request to the provider. */
export async function testEnvironment(companyId: string, adapterType: string): Promise<unknown> {
  return request<unknown>("POST", "/companies/" + encodeURIComponent(companyId) + "/adapters/" + encodeURIComponent(adapterType) + "/test-environment", { adapterConfig: {} });
}

const PLUGIN_KEY = "srahmel.smart-router";

/** Secret metadata (names and ids only; Paperclip never returns values here). */
export async function listSecrets(companyId: string): Promise<unknown> {
  return request<unknown>("GET", "/companies/" + encodeURIComponent(companyId) + "/secrets");
}

/** The plugin's instance settings for a company (API address and secret reference). */
export async function pluginSettings(companyId: string): Promise<unknown> {
  return request<unknown>("GET", "/plugins/" + PLUGIN_KEY + "/config?companyId=" + encodeURIComponent(companyId));
}

/** Saves the plugin's instance settings. Paperclip allows this only for instance admins. */
export async function savePluginSettings(companyId: string, configJson: Json): Promise<unknown> {
  return request<unknown>("POST", "/plugins/" + PLUGIN_KEY + "/config", { companyId, configJson });
}
