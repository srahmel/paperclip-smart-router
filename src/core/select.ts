import { canAfford, type BudgetState } from "./budget.ts";
import { unavailability } from "./state.ts";
import type { Capability, ProviderConfig, RouterConfig, RouterState, RoutingStrategy } from "./types.ts";

export interface TaskContext {
  title?: string | null;
  labels?: string[];
  /** Capabilities the task needs in addition to the agent policy (e.g. images). */
  requires?: Capability[];
}

export interface CandidateEvaluation {
  providerId: string;
  eligible: boolean;
  reasons: string[];
}

export interface RoutingDecision {
  agentId: string;
  strategy: RoutingStrategy;
  requires: Capability[];
  selected: string | null;
  reason: string;
  evaluated: CandidateEvaluation[];
}

export function effectivePolicy(config: RouterConfig, agentId: string, task?: TaskContext) {
  const policy = config.agentPolicies[agentId] ?? {};
  const strategy = policy.strategy ?? config.defaultStrategy;
  const chain = policy.chain?.length ? policy.chain : config.defaultChain;
  const haystack = [task?.title ?? "", ...(task?.labels ?? [])].join(" ").toLowerCase();
  const matchedRules = config.taskRules.filter((r) => haystack.includes(r.match.toLowerCase()));
  const requires = [
    ...new Set<Capability>([
      ...(policy.requires ?? config.defaultRequires),
      ...(task?.requires ?? []),
      ...matchedRules.flatMap((r) => r.requires ?? []),
    ]),
  ].sort();
  const preferred = matchedRules.flatMap((r) => r.preferProviders ?? []);
  return { policy, strategy, chain, requires, preferred };
}

/** Orders candidates deterministically for a strategy. Ties break on chain position, then id. */
export function orderCandidates(
  config: RouterConfig,
  strategy: RoutingStrategy,
  chain: string[],
  preferred: string[],
  manualProvider?: string,
): ProviderConfig[] {
  const byId = new Map(config.providers.map((p) => [p.id, p]));
  if (strategy === "manual") return manualProvider && byId.has(manualProvider) ? [byId.get(manualProvider)!] : [];
  const base = chain.map((id) => byId.get(id)).filter((p): p is ProviderConfig => Boolean(p));
  const pos = (p: ProviderConfig) => chain.indexOf(p.id);
  const tie = (a: ProviderConfig, b: ProviderConfig) => pos(a) - pos(b) || a.id.localeCompare(b.id);
  const sorted = [...base];
  switch (strategy) {
    case "fixed_priority":
      break;
    case "subscription_first":
      sorted.sort((a, b) => Number(a.paid) - Number(b.paid) || tie(a, b));
      break;
    case "lowest_cost":
      sorted.sort((a, b) => a.costTier - b.costTier || tie(a, b));
      break;
    case "best_available":
      sorted.sort((a, b) => b.qualityRank - a.qualityRank || Number(a.paid) - Number(b.paid) || tie(a, b));
      break;
    case "local_first":
      sorted.sort((a, b) => Number(b.authType === "local") - Number(a.authType === "local") || Number(a.paid) - Number(b.paid) || tie(a, b));
      break;
    case "task_based": {
      const rank = (p: ProviderConfig) => (preferred.includes(p.id) ? preferred.indexOf(p.id) : preferred.length + pos(p));
      sorted.sort((a, b) => rank(a) - rank(b) || a.id.localeCompare(b.id));
      break;
    }
  }
  return sorted;
}

/**
 * Pure, deterministic routing decision: the same configuration, state,
 * budget and time always produce the same result.
 */
export function decide(input: {
  config: RouterConfig;
  state: RouterState;
  budget: BudgetState;
  agentId: string;
  now: Date;
  task?: TaskContext;
  /** Providers to skip, e.g. the one that just failed. */
  exclude?: string[];
}): RoutingDecision {
  const { config, state, budget, agentId, now } = input;
  const { policy, strategy, chain, requires, preferred } = effectivePolicy(config, agentId, input.task);
  const candidates = orderCandidates(config, strategy, chain, preferred, policy.manualProvider);
  const evaluated: CandidateEvaluation[] = [];
  let selected: string | null = null;

  for (const provider of candidates) {
    const reasons: string[] = [];
    if (input.exclude?.includes(provider.id)) reasons.push("excluded: current provider failed");
    const missing = requires.filter((c) => !provider.capabilities.includes(c));
    if (missing.length) reasons.push(`missing capabilities: ${missing.join(", ")}`);
    if (!provider.models.length) reasons.push("no model configured");
    const blocked = unavailability(state, provider, now);
    if (blocked) {
      reasons.push(
        blocked.reason === "quota_cooldown"
          ? `quota cooldown until ${blocked.until}${blocked.resetKnown ? "" : " (provider reset unknown)"}`
          : "until" in blocked
            ? `${blocked.reason.replace("_", " ")} until ${blocked.until}`
            : blocked.reason.replace("_", " "),
      );
    }
    if (provider.paid) {
      if (!config.paidApi.enabled) reasons.push("paid API fallback disabled");
      else if (provider.estimatedCostPerRunUsd === undefined) reasons.push("paid provider has no cost estimate");
      else {
        const affordable = canAfford(config.paidApi, budget, agentId, provider.estimatedCostPerRunUsd, now);
        if (affordable !== true) reasons.push(`budget: ${affordable}`);
      }
    }
    const eligible = reasons.length === 0;
    evaluated.push({ providerId: provider.id, eligible, reasons });
    if (eligible && !selected) selected = provider.id;
  }

  const reason = selected
    ? `${selected} is the first eligible provider for strategy ${strategy}`
    : candidates.length
      ? "no eligible provider; work waits for the next reset or an operator decision"
      : "no candidate providers for this policy";
  return { agentId, strategy, requires, selected, reason, evaluated };
}
