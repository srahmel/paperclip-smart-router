/**
 * Pure helpers for the priority editor on the Settings tab. Each one takes
 * the configuration JSON text from the editor and returns the changed text;
 * nothing applies until the operator saves.
 */

type Json = Record<string, unknown>;

function parse(text: string): Json {
  const config = JSON.parse(text) as unknown;
  if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("The configuration must be a JSON object.");
  return config as Json;
}

const out = (config: Json) => JSON.stringify(config, null, 2);

/** Moves the item at `from` to position `to` (both clamped to the list). */
export function moveItem<T>(list: T[], from: number, to: number): T[] {
  if (from < 0 || from >= list.length) return list;
  const next = [...list];
  const [item] = next.splice(from, 1);
  next.splice(Math.max(0, Math.min(to, next.length)), 0, item);
  return next;
}

/** The fallback order to edit: the configured order, then providers not yet in it. */
export function fullOrder(chain: string[], providerIds: string[]): string[] {
  return [...chain.filter((id) => providerIds.includes(id)), ...providerIds.filter((id) => !chain.includes(id))];
}

export function setDefaultChain(text: string, chain: string[]): string {
  const config = parse(text);
  config.defaultChain = [...new Set(chain)];
  return out(config);
}

export interface AgentOverride {
  chain?: string[];
  preferredProvider?: string;
  preferredModel?: string;
}

/**
 * Sets or clears an agent's priority override. Only chain, preferredProvider
 * and preferredModel are touched; other policy keys (requires, strategy,
 * manualProvider) are kept. An empty policy is removed.
 */
export function setAgentOverride(text: string, agentId: string, override: AgentOverride | null): string {
  const config = parse(text);
  const policies = (config.agentPolicies && typeof config.agentPolicies === "object" ? config.agentPolicies : {}) as Record<string, Json>;
  const policy: Json = { ...(policies[agentId] ?? {}) };
  delete policy.chain;
  delete policy.preferredProvider;
  delete policy.preferredModel;
  if (override?.chain?.length) policy.chain = [...new Set(override.chain)];
  if (override?.preferredProvider) policy.preferredProvider = override.preferredProvider;
  if (override?.preferredProvider && override.preferredModel) policy.preferredModel = override.preferredModel;
  if (Object.keys(policy).length) policies[agentId] = policy;
  else delete policies[agentId];
  config.agentPolicies = policies;
  return out(config);
}

/** A task rule with a provider preference; only these are shown in the editor. */
export function hasPreference(rule: unknown): boolean {
  const prefer = rule && typeof rule === "object" ? (rule as Json).preferProviders : null;
  return Array.isArray(prefer) && prefer.length > 0;
}

export interface TaskRuleInput {
  match: string;
  preferProviders: string[];
}

/** Replaces the provider preference of task rules; capability requirements of existing rules are kept. */
export function setTaskRules(text: string, rules: TaskRuleInput[]): string {
  const config = parse(text);
  const existing = Array.isArray(config.taskRules) ? (config.taskRules as Json[]) : [];
  const next = rules
    .map((r) => ({ match: r.match.trim(), preferProviders: [...new Set(r.preferProviders)] }))
    .filter((r) => r.match)
    .map((r) => {
      const old = existing.find((e) => typeof e.match === "string" && e.match.toLowerCase() === r.match.toLowerCase());
      const rule: Json = { ...(old ?? {}), match: r.match };
      if (r.preferProviders.length) rule.preferProviders = r.preferProviders;
      else delete rule.preferProviders;
      return rule;
    });
  // Rules that only set capability requirements are not shown in the editor; keep them.
  const hidden = existing.filter((e) => !hasPreference(e) && !next.some((n) => String(n.match).toLowerCase() === String(e.match).toLowerCase()));
  config.taskRules = [...next, ...hidden];
  return out(config);
}
