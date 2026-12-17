import { canAfford, type BudgetState } from "./budget.ts";
import { describeBlock, pickModel, providerBlock, unavailability } from "./state.ts";
import type { Capability, ProviderConfig, RouterConfig, RouterState, RoutingStrategy, Target } from "./types.ts";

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
  /** Model to use on the selected provider. */
  selectedModel: string | null;
  reason: string;
  evaluated: CandidateEvaluation[];
}

/** Global capability declarations cannot substitute for an unverified execution contract. */
export function capabilityReasons(provider: ProviderConfig, requires: Capability[], agentId: string): string[] {
  const missing = requires.filter((c) => !provider.capabilities.includes(c));
  const reasons = missing.length ? [`missing capabilities: ${missing.join(", ")}`] : [];
  if (provider.adapterType === "gemini_local") {
    if (requires.includes("connector_tools")) {
      reasons.push(`connector_tools unverified for agent ${agentId}: Gemini ACP assigned-gateway discovery, allowed read and denied-tool checks are required; the CLI engine drops runtimeMcp. No agent-scoped connector verification is available in this release.`);
    }
    if (requires.includes("managed_mcp")) {
      reasons.push("managed_mcp unsupported by gemini_local: Paperclip's managed-MCP configuration is restricted to codex_local; ACP connector delivery is a separate capability.");
    }
  }
  return reasons;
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
  let selectedModel: string | null = null;

  for (const provider of candidates) {
    const reasons: string[] = [];
    if (input.exclude?.includes(provider.id)) reasons.push("excluded: current provider failed");
    reasons.push(...capabilityReasons(provider, requires, agentId));
    if (!provider.models.length) reasons.push("no model configured");
    const blocked = unavailability(state, provider, now);
    if (blocked) reasons.push(describeBlock(blocked));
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
    if (eligible && !selected) {
      selected = provider.id;
      selectedModel = pickModel(state, provider, now);
    }
  }

  const reason = selected
    ? `${selected} is the first eligible provider for strategy ${strategy}`
    : candidates.length
      ? "no eligible provider; work waits for the next reset or an operator decision"
      : "no candidate providers for this policy";
  return { agentId, strategy, requires, selected, selectedModel, reason, evaluated };
}

/**
 * Next target for an agent whose current model or CLI is limited: another
 * model of the same CLI first (when the CLI is otherwise healthy and model
 * failover is on), then the next CLI by strategy.
 */
export function decideTarget(input: {
  config: RouterConfig;
  state: RouterState;
  budget: BudgetState;
  agentId: string;
  now: Date;
  current: { provider: ProviderConfig; model: string | null } | null;
  task?: TaskContext;
}): RoutingDecision {
  const { config, state, now, current } = input;
  if (current && current.provider.enabled && current.provider.modelFailover && !current.provider.paid &&
      effectivePolicy(config, input.agentId, input.task).strategy !== "manual") {
    const { requires } = effectivePolicy(config, input.agentId, input.task);
    const missing = capabilityReasons(current.provider, requires, input.agentId);
    const providerOk = !providerBlock(state, current.provider, now);
    const model = providerOk && !missing.length ? pickModel(state, current.provider, now, [current.model]) : null;
    if (model) {
      const strategy = effectivePolicy(config, input.agentId, input.task).strategy;
      return {
        agentId: input.agentId,
        strategy,
        requires,
        selected: current.provider.id,
        selectedModel: model,
        reason: `${current.model ?? "the current model"} is limited; ${model} on ${current.provider.displayName} is the next model`,
        evaluated: [{ providerId: current.provider.id, eligible: true, reasons: [] }],
      };
    }
  }
  return decide({ ...input, exclude: current ? [current.provider.id] : [] });
}

export const sameTarget = (a: Target | null, b: Target | null) =>
  Boolean(a && b && a.providerId === b.providerId && (a.model ?? null) === (b.model ?? null));
