/**
 * Helpers for model detection on the Settings tab. Paperclip reports the
 * models each adapter supports; the operator decides which of them the
 * router may use and in which fallback order. Nothing here is saved until
 * the operator saves the configuration.
 */

const MODEL_RE = /^[A-Za-z0-9._:/-]{1,100}$/;

/** Normalizes Paperclip's adapter model listing into unique, valid model ids. */
export function parseModelListing(raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw : raw && typeof raw === "object" && Array.isArray((raw as { models?: unknown }).models) ? (raw as { models: unknown[] }).models : [];
  const ids = list.map((m) => (typeof m === "string" ? m : m && typeof m === "object" ? ((m as Record<string, unknown>).id ?? (m as Record<string, unknown>).value) : null));
  return [...new Set(ids.filter((id): id is string => typeof id === "string" && MODEL_RE.test(id)))];
}

export interface ModelRow {
  model: string;
  /** Position in the provider's fallback order, or null when not used. */
  position: number | null;
  /** Reported by Paperclip for this adapter. */
  detected: boolean;
}

/** Configured models first (in order), then the remaining detected ones. */
export function modelRows(configured: string[], detected: string[]): ModelRow[] {
  const rows: ModelRow[] = configured.map((model, i) => ({ model, position: i, detected: detected.includes(model) }));
  for (const model of detected) if (!configured.includes(model)) rows.push({ model, position: null, detected: true });
  return rows;
}

/** Adds a model at the end of the order, or removes it. */
export function toggleModel(models: string[], model: string): string[] {
  return models.includes(model) ? models.filter((m) => m !== model) : [...models, model];
}

/** Moves a model one place earlier in the fallback order. */
export function moveUp(models: string[], model: string): string[] {
  const i = models.indexOf(model);
  if (i <= 0) return models;
  const next = [...models];
  [next[i - 1], next[i]] = [next[i], next[i - 1]];
  return next;
}

/**
 * Providers whose models can be detected from their adapter. Providers told
 * apart by a configuration marker (e.g. a local model behind the Codex CLI)
 * and HTTP backends do not share the adapter's model list.
 */
export function detectable(provider: { adapterType: string; configIncludes?: string; paid?: boolean }): boolean {
  return !provider.configIncludes && !provider.paid && provider.adapterType !== "http";
}

/** Returns the configuration JSON text with one provider's model list replaced. */
export function withProviderModels(configText: string, providerId: string, models: string[]): string {
  const config = JSON.parse(configText) as { providers?: Array<{ id: string; models?: string[] }> };
  if (!Array.isArray(config.providers)) throw new Error("The configuration has no providers list.");
  const provider = config.providers.find((p) => p.id === providerId);
  if (!provider) throw new Error(`Unknown provider ${providerId}.`);
  provider.models = models;
  return JSON.stringify(config, null, 2);
}
