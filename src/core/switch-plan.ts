import { overlayIssues } from "./config.ts";
import type { ProviderConfig } from "./types.ts";

/**
 * A switch changes only the agent's adapter type and a small, allow-listed
 * adapter configuration overlay. It never touches permissions, runtime
 * configuration, budgets, instructions or environment, so the agent keeps
 * its identity, grants and approval requirements.
 */
export interface SwitchPlan {
  agentId: string;
  fromProviderId: string | null;
  toProviderId: string;
  fromModel: string | null;
  toModel: string;
  patch: {
    adapterType: string;
    adapterConfig: Record<string, unknown>;
  };
  /** Human-readable capability changes, shown before confirmation. */
  capabilityLoss: string[];
  warnings: string[];
}

export class PlanError extends Error {}

export function buildSwitchPlan(input: {
  agentId: string;
  currentAdapterType: string;
  from: ProviderConfig | null;
  fromModel?: string | null;
  to: ProviderConfig;
  /** Model to switch to; defaults to the provider's first model. */
  model?: string | null;
}): SwitchPlan {
  const { to, from } = input;
  if (!to.enabled && from?.id !== to.id) throw new PlanError(`provider ${to.id} is disabled`);
  if (to.paid) throw new PlanError("paid providers cannot be selected by a switch in this version");
  const overlay: Record<string, unknown> = { ...to.adapterConfig };
  // A model from another provider would be invalid for the new adapter.
  const model = input.model ?? (typeof overlay.model === "string" ? overlay.model : to.models[0]);
  if (!model) throw new PlanError(`provider ${to.id} has no model configured`);
  overlay.model = model;
  if (from?.id === to.id && (input.fromModel ?? null) === model) throw new PlanError("The agent already uses this model.");
  const issues = overlayIssues(overlay, `providers.${to.id}.adapterConfig`);
  if (issues.length) throw new PlanError(issues.join("; "));

  const capabilityLoss = from ? from.capabilities.filter((c) => !to.capabilities.includes(c)) : [];
  const warnings: string[] = [];
  if (input.currentAdapterType !== to.adapterType) {
    warnings.push("Native CLI sessions are not portable: the next run starts a fresh session on the new provider and continues from the issue, comments, documents and workspace.");
  }
  if (capabilityLoss.length) warnings.push(`The agent loses: ${capabilityLoss.join(", ")}.`);
  return {
    agentId: input.agentId,
    fromProviderId: from?.id ?? null,
    toProviderId: to.id,
    fromModel: input.fromModel ?? null,
    toModel: model,
    patch: { adapterType: to.adapterType, adapterConfig: overlay },
    capabilityLoss,
    warnings,
  };
}

/** Defense in depth: verify a patch before the UI sends it to Paperclip. */
export function assertSafePatch(patch: unknown): asserts patch is SwitchPlan["patch"] {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new PlanError("patch must be an object");
  const keys = Object.keys(patch);
  const extra = keys.filter((k) => k !== "adapterType" && k !== "adapterConfig");
  if (extra.length) throw new PlanError(`patch may only change adapterType and adapterConfig (found ${extra.join(", ")})`);
  const p = patch as Record<string, unknown>;
  if (typeof p.adapterType !== "string" || !/^[a-z0-9_]{1,64}$/.test(p.adapterType)) throw new PlanError("invalid adapterType");
  if (!p.adapterConfig || typeof p.adapterConfig !== "object" || Array.isArray(p.adapterConfig)) throw new PlanError("invalid adapterConfig");
  const issues = overlayIssues(p.adapterConfig as Record<string, unknown>, "patch.adapterConfig");
  if (issues.length) throw new PlanError(issues.join("; "));
}
