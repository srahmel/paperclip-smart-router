/**
 * Browser-side calls to Paperclip's own REST API. They run with the signed-in
 * board user's session, so Paperclip enforces that user's authorization and
 * records every configuration change as an agent config revision.
 */

import { applyAdapterTransition, type AdapterSource } from "../core/adapter-transition.ts";
import type { SwitchPlan } from "../core/switch-plan.ts";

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

/** Latest stored config revision; its snapshot equals the current configuration. */
export async function latestRevisionId(agentId: string): Promise<string | null> {
  const revisions = await request<Array<{ id: string; createdAt: string }>>("GET", agentPath(agentId) + "/config-revisions");
  if (!Array.isArray(revisions) || !revisions.length) return null;
  return [...revisions].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0].id;
}

export async function switchAdapter(source: AdapterSource, patch: SwitchPlan["patch"], restoreRevisionId: string | null) {
  await applyAdapterTransition((method, suffix, body) => request(method, agentPath(source.id) + suffix, body), source, patch, restoreRevisionId);
}

const ENDED = new Set(["succeeded", "failed", "cancelled", "timed_out", "interrupted"]);

/** Stops a run as the signed-in user and waits until Paperclip confirms that it ended. */
export async function stopRun(runId: string): Promise<void> {
  const path = "/heartbeat-runs/" + encodeURIComponent(runId);
  await request("POST", path + "/cancel", {});
  // A CLI with open tool calls can take minutes to shut down.
  for (let i = 0; i < 150; i++) {
    const run = await request<{ status?: string } | null>("GET", path);
    if (run?.status && ENDED.has(run.status)) return;
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  throw new Error("Paperclip did not confirm within five minutes that the run stopped. Once it has stopped, use Retry on the task");
}

/** Paperclip's own Retry for a task whose last run is the given one. */
export async function resumeTask(issueId: string, runId: string): Promise<void> {
  const receipt = await request<{ accepted?: boolean } | null>("POST", "/issues/" + encodeURIComponent(issueId) + "/retry",
    { idempotencyKey: crypto.randomUUID(), observedRunId: runId });
  if (!receipt?.accepted) throw new Error("Paperclip did not accept the restart.");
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
