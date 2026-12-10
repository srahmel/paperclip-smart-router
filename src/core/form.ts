/**
 * Field-level edits for the Settings form. Each helper takes the
 * configuration JSON text and returns the changed text; the server validates
 * everything on save.
 */

type Json = Record<string, unknown>;

/** Sets a value at a path such as ["failover", "rateLimitCooldownSec"]; objects on the way are created. */
export function setField(text: string, path: string[], value: unknown): string {
  if (!path.length) throw new Error("Empty path.");
  const config = JSON.parse(text) as Json;
  let node: Json = config;
  for (const key of path.slice(0, -1)) {
    const next = node[key];
    if (!next || typeof next !== "object" || Array.isArray(next)) node[key] = {};
    node = node[key] as Json;
  }
  node[path[path.length - 1]] = value;
  return JSON.stringify(config, null, 2);
}

/** Sets a field on one provider, found by id. */
export function setProviderField(text: string, providerId: string, field: string, value: unknown): string {
  const config = JSON.parse(text) as { providers?: Json[] };
  const provider = Array.isArray(config.providers) ? config.providers.find((p) => p.id === providerId) : undefined;
  if (!provider) throw new Error(`Unknown provider ${providerId}.`);
  provider[field] = value;
  return JSON.stringify(config, null, 2);
}

/** Adds or removes an item from a string list. */
export function toggleListItem(list: string[], item: string, on: boolean): string[] {
  return on ? (list.includes(item) ? list : [...list, item]) : list.filter((x) => x !== item);
}

/** Seconds shown as minutes in the form (rounded to 0.1). */
export const toMinutes = (sec: unknown) => (typeof sec === "number" && Number.isFinite(sec) ? Math.round((sec / 60) * 10) / 10 : 0);
export const toSeconds = (min: number) => Math.max(0, Math.round(min * 60));
