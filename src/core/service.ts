import { loginCheckReliable } from "./cli.ts";

/** Failover reasons come from describeBlock: only a limit with a provider reset time is "known". */
const failoverResetKnown = (reason: string) => /(?:quota cooldown|limited) until /.test(reason) && !/reset unknown/.test(reason);
const preventsUnattendedRetry = (entry: LedgerEntry) =>
  ["pending", "ambiguous", "succeeded", "resolved_done"].includes(entry.status);
export const isRoutingIncidentTask = (task?: TaskContext) =>
  task?.title?.startsWith("Smart Router needs help for ") || task?.labels?.includes("smart-router-incident");
import { commit as commitBudget, parseBudget, pruneBudget, release as releaseBudget, reserve, spend, type BudgetState } from "./budget.ts";
import { classifyRunFailure, type RunFailureInput } from "./classify.ts";
import { ConfigError, modelOf, parseConfig, providerForAgent } from "./config.ts";
import {
  begin as ledgerBegin,
  complete as ledgerComplete,
  markRunInterrupted,
  parseLedger,
  pruneLedger,
  resolve as ledgerResolve,
  type LedgerEntry,
  type LedgerState,
} from "./ledger.ts";
import { redactText, redactValue } from "./redact.ts";
import { capabilityReasons, decide, decideTarget, effectivePolicy, sameTarget, type RoutingDecision, type TaskContext } from "./select.ts";
import { applyFailure, applySuccess, describeBlock, expireCooldowns, parseState, profileState, providerBlock, providerState, resetProvider, unavailability, type Unavailability } from "./state.ts";
import { Mutex, type DocumentStore } from "./store.ts";
import { buildSwitchPlan, PlanError, type SwitchPlan } from "./switch-plan.ts";
import type { AgentRoutingState, Capability, FailureClassification, ProviderConfig, RouterConfig, RouterState, RoutingEvent, RunFeed, SwitchKind, SwitchRecord, Target } from "./types.ts";

export interface AgentSnapshot {
  id: string;
  companyId: string;
  name?: string;
  reportsTo?: string | null;
  adapterType: string;
  adapterConfig?: unknown;
  hasManagedAiConnection?: boolean;
  requires?: Capability[];
  status?: string;
}

export interface ServiceDeps {
  store: DocumentStore;
  now?: () => Date;
  newId?: () => string;
  /** Durable audit sink (plugin database); failures here never block routing. */
  onEvent?: (event: RoutingEvent) => Promise<void>;
  log?: (level: "info" | "warn" | "error", message: string, meta?: Record<string, unknown>) => void;
}

const KEYS = { config: "config", state: "state", budget: "budget", ledger: "ledger", events: "events" } as const;
const MAX_EVENTS = 500;

export class RouterService {
  private readonly mutex = new Mutex();
  private readonly now: () => Date;
  private readonly newId: () => string;

  private readonly deps: ServiceDeps;

  constructor(deps: ServiceDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => new Date());
    this.newId = deps.newId ?? (() => crypto.randomUUID());
  }

  // ---------------------------------------------------------------- storage

  async config(): Promise<RouterConfig> {
    // Transport failures must fail the check. Only invalid stored data falls back to observe.
    const raw = await this.deps.store.get(KEYS.config);
    try {
      return parseConfig(raw);
    } catch (err) {
      // A stored configuration that no longer validates must not stop
      // Paperclip; the router falls back to observe-only defaults.
      this.deps.log?.("error", "stored smart router configuration is invalid; using defaults in observe mode", {
        error: err instanceof Error ? err.message : String(err),
      });
      return { ...parseConfig(null), mode: "observe" };
    }
  }

  private async load() {
    const [config, state, budget, ledger] = await Promise.all([
      this.config(),
      this.deps.store.get(KEYS.state).then(parseState),
      this.deps.store.get(KEYS.budget).then(parseBudget),
      this.deps.store.get(KEYS.ledger).then(parseLedger),
    ]);
    return { config, state, budget, ledger };
  }

  private event(partial: Omit<RoutingEvent, "id" | "at">): RoutingEvent {
    return {
      id: this.newId(),
      at: this.now().toISOString(),
      ...partial,
      summary: redactText(partial.summary, 300),
      detail: redactValue(partial.detail) as Record<string, unknown>,
    };
  }

  private async publish(event: RoutingEvent) {
    const events = ((await this.deps.store.get(KEYS.events)) as RoutingEvent[] | null) ?? [];
    if (!events.some((e) => e.id === event.id)) {
      await this.deps.store.set(KEYS.events, [...events, event].slice(-MAX_EVENTS));
    }
    await this.deps.onEvent?.(event);
  }

  private async emit(partial: Omit<RoutingEvent, "id" | "at">): Promise<RoutingEvent> {
    const event = this.event(partial);
    try {
      await this.publish(event);
    } catch (err) {
      this.deps.log?.("warn", "routing event sink failed", { error: redactText(err instanceof Error ? err.message : String(err), 200) });
    }
    return event;
  }

  async events(filter: { companyId?: string; limit?: number } = {}): Promise<RoutingEvent[]> {
    const events = ((await this.deps.store.get(KEYS.events)) as RoutingEvent[] | null) ?? [];
    return events
      .filter((e) => !filter.companyId || e.companyId === null || e.companyId === filter.companyId)
      .slice(-(filter.limit ?? 100))
      .reverse();
  }

  // ----------------------------------------------------------- configuration

  async saveConfig(raw: unknown, actorUserId: string | null): Promise<RouterConfig> {
    return this.mutex.run(async () => {
      const config = parseConfig(raw);
      const before = (await this.config()).agentPolicies;
      const preference = (p?: { preferredProvider?: string; preferredModel?: string }) => JSON.stringify([p?.preferredProvider ?? null, p?.preferredModel ?? null]);
      await this.deps.store.set(KEYS.config, config);
      // An edited preference is newer than an earlier manual choice and wins.
      const state = parseState(await this.deps.store.get(KEYS.state));
      const released = Object.values(state.agents).filter((a) => a.manualAt && preference(before[a.agentId]) !== preference(config.agentPolicies[a.agentId]));
      if (released.length) {
        for (const a of released) a.manualAt = null;
        await this.deps.store.set(KEYS.state, state);
      }
      await this.emit({
        type: "config_changed",
        companyId: null,
        agentId: null,
        providerId: null,
        runId: null,
        summary: "Routing configuration updated",
        detail: { actorUserId, mode: config.mode, chain: config.defaultChain, paidApiEnabled: config.paidApi.enabled },
      });
      return config;
    });
  }

  async setProviderEnabled(providerId: string, enabled: boolean, actorUserId: string | null): Promise<RouterConfig> {
    const current = await this.config();
    if (!current.providers.some((p) => p.id === providerId)) throw new ConfigError([`unknown provider ${providerId}`]);
    return this.saveConfig(
      { ...current, providers: current.providers.map((p) => (p.id === providerId ? { ...p, enabled } : p)) },
      actorUserId,
    );
  }

  async resetProviderState(providerId: string, actorUserId: string | null): Promise<void> {
    await this.mutex.run(async () => {
      const { config, state } = await this.load();
      const provider = config.providers.find((p) => p.id === providerId);
      if (!provider) throw new ConfigError([`unknown provider ${providerId}`]);
      resetProvider(state, provider, this.now());
      await this.deps.store.set(KEYS.state, state);
      await this.emit({
        type: "provider_reset",
        companyId: null,
        agentId: null,
        providerId,
        runId: null,
        summary: `${provider.displayName} state reset by an operator`,
        detail: { actorUserId },
      });
    });
  }

  /**
   * Applies Paperclip's login signal for a CLI. "absent" blocks every
   * subscription provider on that adapter until a login is found again;
   * "present" only lifts a block this signal set, because a login file says
   * nothing about quota or validity.
   */
  async recordCliLogin(adapterType: string, signal: "present" | "absent" | "unknown", actorUserId: string | null, source: "quick_check" | "full_test" = "quick_check"): Promise<string[]> {
    return this.mutex.run(async () => {
      const { config, state } = await this.load();
      const changed: string[] = [];
      for (const provider of config.providers.filter((p) => p.adapterType === adapterType && p.authType === "cli_subscription" && !p.configIncludes)) {
        const profile = profileState(state, provider.subscriptionProfile);
        const before = profile.auth;
        // Only a reliable check can block. For other CLIs real runs decide, and an
        // older "missing" (set by earlier versions from an unreliable check) is lifted.
        // The full test runs the CLI itself, so its answer is reliable for every CLI.
        const reliable = loginCheckReliable(adapterType) || source === "full_test";
        const absent = signal === "absent" && reliable;
        if (absent && before !== "missing") profile.auth = "missing";
        else if (before === "missing" && (signal === "present" || !reliable)) profile.auth = "unknown";
        // A passing full test is fresh proof of a working login and lifts an expired one too.
        else if (before === "expired" && signal === "present" && source === "full_test") profile.auth = "unknown";
        else continue;
        profile.updatedAt = this.now().toISOString();
        changed.push(provider.id);
        await this.emit({
          type: "cli_login_checked",
          companyId: null,
          agentId: null,
          providerId: provider.id,
          runId: null,
          summary: signal === "absent" ? `${provider.displayName}: no login found on this host; not used as a fallback` : `${provider.displayName}: login found again`,
          detail: { adapterType, signal, actorUserId },
        });
      }
      if (changed.length) await this.deps.store.set(KEYS.state, state);
      return changed;
    });
  }

  // --------------------------------------------------------------- run events

  /** Receipts share the provider state write so a lost response cannot count a fault twice. */
  private acknowledge(state: RouterState, input: { companyId: string; runId: string; finishedAt?: string }) {
    const feed = state.feeds?.[input.companyId];
    if (feed && input.finishedAt) feed.seen[input.runId] = input.finishedAt;
  }

  private async flushAudit(state: RouterState) {
    if (!state.pendingAudit?.length) return;
    for (const event of state.pendingAudit) await this.publish(event);
    state.pendingAudit = [];
    await this.deps.store.set(KEYS.state, state);
  }

  async openFeed(companyId: string, initialSince: string): Promise<RunFeed> {
    return this.mutex.run(async () => {
      const state = parseState(await this.deps.store.get(KEYS.state));
      await this.flushAudit(state);
      const feeds = state.feeds ??= {};
      if (!feeds[companyId]) {
        feeds[companyId] = { since: initialSince, seen: {} };
        await this.deps.store.set(KEYS.state, state);
      }
      return feeds[companyId];
    });
  }

  async advanceFeed(companyId: string, through: Date) {
    await this.mutex.run(async () => {
      const state = parseState(await this.deps.store.get(KEYS.state));
      const feed = state.feeds?.[companyId];
      if (!feed) throw new Error("Missing run checkpoint");
      // Re-read the overlap to catch transactions committed after the previous SELECT.
      const since = Math.max(Date.parse(feed.since), through.getTime() - 120_000);
      feed.since = new Date(since).toISOString();
      feed.seen = Object.fromEntries(Object.entries(feed.seen).filter(([, at]) => Date.parse(at) >= since));
      await this.deps.store.set(KEYS.state, state);
    });
  }

  private agentState(state: RouterState, agentId: string, companyId: string): AgentRoutingState {
    return (state.agents[agentId] ??= {
      agentId,
      companyId,
      switches: [],
      activeRunIds: [],
      lastProviderId: null,
      lastFailedRunId: null,
      lastFailedIssueId: null,
      pendingRecoveryRetries: {},
      home: null,
    });
  }

  async recordRunStarted(input: { companyId: string; agentId: string; runId: string }, agent: AgentSnapshot | null): Promise<void> {
    await this.mutex.run(async () => {
      const { config, state } = await this.load();
      const a = this.agentState(state, input.agentId, input.companyId);
      a.activeRunIds = [...new Set([...a.activeRunIds, input.runId])].slice(-10);
      if (agent) a.lastProviderId = providerForAgent(config, agent)?.id ?? a.lastProviderId;
      await this.deps.store.set(KEYS.state, state);
    });
  }

  async recordRunEnded(input: { companyId: string; agentId: string; runId: string }): Promise<void> {
    await this.mutex.run(async () => {
      const { state } = await this.load();
      const a = this.agentState(state, input.agentId, input.companyId);
      a.activeRunIds = a.activeRunIds.filter((id) => id !== input.runId);
      await this.deps.store.set(KEYS.state, state);
    });
  }

  async reconcileRunningRuns(
    companyId: string,
    agentIds: string[],
    readRunningRuns: () => Promise<Array<{ agentId: string; runId: string }>>,
  ): Promise<boolean> {
    if (!agentIds.length) return false;
    return this.mutex.run(async () => {
      // Keep event handlers from changing the cache between the read and its reconciliation.
      const runningByAgent = new Map(agentIds.map((id) => [id, [] as string[]]));
      const running = await readRunningRuns();
      for (const { agentId, runId } of running) runningByAgent.get(agentId)?.push(runId);

      const state = parseState(await this.deps.store.get(KEYS.state));
      let changed = false;
      for (const [agentId, runIds] of runningByAgent) {
        const previous = state.agents[agentId]?.activeRunIds ?? [];
        if (previous.length === runIds.length && runIds.every((id) => previous.includes(id))) continue;
        this.agentState(state, agentId, companyId).activeRunIds = runIds;
        changed = true;
      }
      if (changed) await this.deps.store.set(KEYS.state, state);
      return running.length > 0;
    });
  }

  async recordRunSucceeded(input: { companyId: string; agentId: string; runId: string; startedAt?: string | null; finishedAt?: string }, agent: AgentSnapshot | null): Promise<void> {
    await this.mutex.run(async () => {
      const { config, state } = await this.load();
      const a = this.agentState(state, input.agentId, input.companyId);
      a.activeRunIds = a.activeRunIds.filter((id) => id !== input.runId);
      this.acknowledge(state, input);
      const provider = agent ? providerForAgent(config, agent) : null;
      const now = input.finishedAt ? new Date(input.finishedAt) : this.now();
      const lastFailure = provider && state.providers[provider.id]?.lastFailure;
      // An older run finishing late does not prove that the provider accepted new work.
      const accepted = input.startedAt === undefined ? now.getTime() : Date.parse(input.startedAt ?? "");
      if (!Number.isFinite(accepted) || (lastFailure && Date.parse(lastFailure.at) > accepted)) {
        await this.deps.store.set(KEYS.state, state);
        return;
      }
      if (provider) {
        const before = providerState(state, provider.id).health;
        const profileBefore = profileState(state, provider.subscriptionProfile);
        const wasLimited = profileBefore.cooldownUntil !== null || profileBefore.auth === "expired";
        applySuccess(state, provider, now, agent ? modelOf(agent) : null);
        a.lastProviderId = provider.id;
        if (before !== "healthy" || wasLimited) {
          await this.emit({
            type: "provider_success",
            companyId: input.companyId,
            agentId: input.agentId,
            providerId: provider.id,
            runId: input.runId,
            summary: `${provider.displayName} accepted work again`,
            detail: { previousHealth: before },
          });
        }
      }
      await this.deps.store.set(KEYS.state, state);
    });
  }

  async recordRunFailed(
    input: { companyId: string; agentId: string; runId: string; issueId: string | null; finishedAt?: string; sourceRunId?: string | null } & RunFailureInput,
    agent: AgentSnapshot | null,
    task?: TaskContext,
  ): Promise<{ classification: FailureClassification; provider: ProviderConfig | null; decision: RoutingDecision | null; reconcile: LedgerEntry[]; recoveryRetryPending: boolean }> {
    return this.mutex.run(async () => {
      const { config, state, budget, ledger } = await this.load();
      const now = input.finishedAt ? new Date(input.finishedAt) : this.now();
      const classification = classifyRunFailure(input, now);
      this.acknowledge(state, input);
      const a = this.agentState(state, input.agentId, input.companyId);
      a.activeRunIds = a.activeRunIds.filter((id) => id !== input.runId);
      const provider = agent ? providerForAgent(config, agent) : null;
      const lastSuccess = provider && state.providers[provider.id]?.lastSuccessAt;
      const superseded = (!!lastSuccess && Date.parse(lastSuccess) > now.getTime()) ||
        (!!input.finishedAt && this.now().getTime() - now.getTime() > 15 * 60_000);
      if (provider && !superseded) {
        applyFailure(config, state, provider, classification, {
          errorCode: input.errorCode ?? null,
          message: redactText(input.error ?? "", 300),
          runId: input.runId,
          agentId: input.agentId,
        }, now, agent ? modelOf(agent) : null);
        a.lastProviderId = provider.id;
      }
      const rateLimit = classification.kind === "rate_limited";
      const circuitOpen = provider && state.providers[provider.id]?.circuitOpenUntil;
      const model = agent && modelOf(agent);
      const limited = provider && model ? state.profiles[provider.subscriptionProfile]?.models[model] : null;
      const persistent = (limited?.recentRateLimits?.length ?? 0) >= config.failover.circuitBreakerFailures;
      const actionable = (classification.failoverEligible || (rateLimit && (!!circuitOpen || persistent))) &&
        provider && !superseded && !agent?.hasManagedAiConnection;
      if (actionable) {
        a.lastFailedRunId = input.runId;
        a.lastFailedIssueId = input.issueId;
      }

      // Any pending external action of this run now has an unverified outcome.
      const reconcile = markRunInterrupted(ledger, input.runId, now);

      let decision: RoutingDecision | null = null;
      const requires = [...(task?.requires ?? []), ...(agent?.requires ?? [])];
      const policy = effectivePolicy(config, input.agentId, { ...task, requires });
      if (provider && actionable) {
        decision = decideTarget({ config, state, budget, agentId: input.agentId, now, task: { ...task, requires }, current: { provider, model: agent ? modelOf(agent) : null } });
      }
      const recoveryRetryPending = config.mode === "auto" && input.status === "failed" && !!input.issueId && !isRoutingIncidentTask(task) &&
        !!provider && !superseded && !agent?.hasManagedAiConnection && (rateLimit || !!decision) && policy.strategy !== "manual";
      if (recoveryRetryPending && input.issueId) {
        a.pendingRecoveryRetries[input.issueId] = { runId: input.runId, requires: policy.requires };
      }
      if (reconcile.length) await this.deps.store.set(KEYS.ledger, ledger);
      const audit = state.pendingAudit ??= [];

      if (classification.providerFault || classification.kind === "provider_wait") {
        audit.push(this.event({
          type: "provider_failure",
          companyId: input.companyId,
          agentId: input.agentId,
          providerId: provider?.id ?? null,
          runId: input.runId,
          summary: `${provider?.displayName ?? agent?.adapterType ?? "Unknown provider"}: ${classification.kind.replace("_", " ")}`,
          detail: {
            kind: classification.kind,
            evidence: classification.evidence,
            failoverEligible: classification.failoverEligible,
            resetAt: classification.resetAt,
            resetKnown: classification.resetAt !== null,
            errorCode: input.errorCode ?? null,
            issueId: input.issueId,
            ...(input.sourceRunId ? { sourceRunId: input.sourceRunId } : {}),
            finishedAt: input.finishedAt ?? null,
            superseded,
          },
        }));
      }
      if (decision) {
        audit.push(this.event({
          type: "decision",
          companyId: input.companyId,
          agentId: input.agentId,
          providerId: decision.selected,
          runId: input.runId,
          summary: decision.selected
            ? `Next target for ${agent?.name ?? input.agentId}: ${decision.selected}${decision.selectedModel ? ` / ${decision.selectedModel}` : ""}`
            : `No eligible fallback for ${agent?.name ?? input.agentId}`,
          detail: { ...decision, mode: config.mode },
        }));
      }
      await this.deps.store.set(KEYS.state, state);
      await this.flushAudit(state);
      for (const entry of reconcile) {
        await this.emit({
          type: "ledger_reconcile",
          companyId: entry.companyId,
          agentId: entry.agentId,
          providerId: provider?.id ?? null,
          runId: input.runId,
          summary: `External action "${entry.summary}" needs reconciliation`,
          detail: { key: entry.key, kind: entry.kind, issueId: entry.issueId },
        });
      }
      return { classification, provider, decision, reconcile, recoveryRetryPending };
    });
  }

  /** Periodic maintenance: reactivates providers whose cooldown expired. */
  async tick(): Promise<string[]> {
    return this.mutex.run(async () => {
      const { config, state, budget, ledger } = await this.load();
      const now = this.now();
      const recovered = expireCooldowns(config, state, now);
      pruneBudget(budget, now);
      pruneLedger(ledger, now);
      await this.deps.store.set(KEYS.state, state);
      await this.deps.store.set(KEYS.budget, budget);
      await this.deps.store.set(KEYS.ledger, ledger);
      for (const id of recovered) {
        await this.emit({
          type: "provider_recovered",
          companyId: null,
          agentId: null,
          providerId: id,
          runId: null,
          summary: `${config.providers.find((p) => p.id === id)?.displayName ?? id} is eligible again (cooldown expired)`,
          detail: {},
        });
      }
      return recovered;
    });
  }

  // ---------------------------------------------------------------- overview

  async overview(companyId: string, agents: AgentSnapshot[]) {
    const { config, state, budget } = await this.load();
    const now = this.now();
    const providers = config.providers.map((p) => {
      const blocked = unavailability(state, p, now);
      const profile = state.profiles[p.subscriptionProfile];
      const ps = state.providers[p.id];
      return {
        id: p.id,
        displayName: p.displayName,
        authType: p.authType,
        adapterType: p.adapterType,
        models: p.models,
        subscriptionProfile: p.subscriptionProfile,
        /** Shares its adapter with another provider (e.g. a local model behind the Codex CLI). */
        sharedAdapter: Boolean(p.configIncludes),
        priority: p.priority,
        enabled: p.enabled,
        paid: p.paid,
        capabilities: p.capabilities,
        eligible: blocked === null,
        blockedReason: blocked?.reason ?? null,
        health: ps?.health ?? "unknown",
        quota: profile?.quota ?? "unknown",
        auth: profile?.auth ?? "unknown",
        resetAt: profile?.resetAt ?? null,
        cooldownUntil: profile?.cooldownUntil ?? ps?.circuitOpenUntil ?? null,
        cooldownSource: profile?.cooldownSource ?? null,
        lastSuccessAt: ps?.lastSuccessAt ?? null,
        lastFailure: ps?.lastFailure ?? null,
        modelLimits: p.models
          .map((m) => profile?.models?.[m])
          .filter((l) => l && Date.parse(l.cooldownUntil) > now.getTime()),
      };
    });
    const agentRows = agents
      .filter((a) => a.companyId === companyId)
      .map((agent) => this.agentRow(config, state, budget, agent, now));
    const s = spend(budget, now);
    return {
      mode: config.mode,
      autoSwitch: this.autoStatus,
      generatedAt: now.toISOString(),
      providers,
      agents: agentRows,
      budget: { ...config.paidApi, spentTodayUsd: s.daily, spentMonthUsd: s.monthly },
    };
  }

  /** Set by the worker: whether automatic switching can reach Paperclip's API. */
  autoStatus: { ready: boolean; detail: string } = { ready: false, detail: "not checked" };

  private current(config: RouterConfig, agent: AgentSnapshot): { provider: ProviderConfig; model: string | null } | null {
    const provider = providerForAgent(config, agent);
    return provider ? { provider, model: modelOf(agent) } : null;
  }

  /**
   * Why the agent's current model or CLI cannot take work. "Disabled" only
   * removes a provider from fallback selection, so it does not count here.
   */
  private currentBlock(state: RouterState, current: { provider: ProviderConfig; model: string | null } | null, now: Date): Unavailability | null {
    return current ? providerBlock(state, current.provider, now, current.model) : null;
  }

  /** Where the agent should return to: an explicit preference, else where its first failover started. */
  private homeTarget(config: RouterConfig, a: AgentRoutingState | undefined, agentId: string): Target | null {
    const policy = config.agentPolicies[agentId];
    if (policy?.preferredProvider && !a?.manualAt) {
      const provider = config.providers.find((p) => p.id === policy.preferredProvider);
      return { providerId: policy.preferredProvider, model: policy.preferredModel ?? provider?.models[0] ?? null };
    }
    return a?.home ? { providerId: a.home.providerId, model: a.home.model } : null;
  }

  private requirements(agent: AgentSnapshot, a?: AgentRoutingState): TaskContext {
    return { requires: [...(agent.requires ?? []), ...Object.values(a?.pendingRecoveryRetries ?? {}).flatMap((r) => r.requires)] };
  }

  private nextAction(config: RouterConfig, state: RouterState, budget: BudgetState, agent: AgentSnapshot, now: Date) {
    const current = this.current(config, agent);
    const a = state.agents[agent.id];
    const blocked = this.currentBlock(state, current, now);
    if (current && blocked) {
      const profile = state.profiles[current.provider.subscriptionProfile];
      const temporary = (blocked.reason === "model_cooldown" && profile?.models[blocked.model]?.status === "rate_limited" &&
        (profile.models[blocked.model].recentRateLimits?.length ?? 0) < config.failover.circuitBreakerFailures) ||
        (blocked.reason === "quota_cooldown" && profile?.quota === "rate_limited");
      if (temporary && !state.providers[current.provider.id]?.circuitOpenUntil) {
        return { current, blocked, decision: null, recommendation: null };
      }
      const decision = decideTarget({ config, state, budget, agentId: agent.id, now, current, task: this.requirements(agent, a) });
      const recommendation = decision.selected
        ? { kind: "failover" as const, providerId: decision.selected, model: decision.selectedModel, reason: `${current.provider.displayName}${current.model ? ` / ${current.model}` : ""}: ${describeBlock(blocked)}` }
        : null;
      return { current, blocked, decision, recommendation };
    }
    const home = this.homeTarget(config, a, agent.id);
    const target = home ? config.providers.find((p) => p.id === home.providerId) : undefined;
    const here = current ? { providerId: current.provider.id, model: current.model } : null;
    if (home && target && !sameTarget(home, here) && !unavailability(state, target, now, home.model) && !(a?.activeRunIds.length) && !this.restoreTooEarly(config, a, now)) {
      return {
        current,
        blocked: null,
        decision: null,
        recommendation: { kind: "restore" as const, providerId: target.id, model: home.model, reason: `${target.displayName}${home.model ? ` / ${home.model}` : ""} is available again` },
      };
    }
    return { current, blocked: null, decision: null, recommendation: null };
  }

  private agentRow(config: RouterConfig, state: RouterState, budget: BudgetState, agent: AgentSnapshot, now: Date) {
    const a = state.agents[agent.id];
    const { current, blocked, decision, recommendation } = this.nextAction(config, state, budget, agent, now);
    const enabled = new Set(config.providers.filter((provider) => provider.enabled).map((provider) => provider.id));
    const fallbacks = decide({ config, state, budget, agentId: agent.id, now, task: this.requirements(agent, a) }).evaluated.filter((option) =>
      option.providerId !== current?.provider.id && enabled.has(option.providerId));
    return {
      agentId: agent.id,
      name: agent.name ?? agent.id,
      adapterType: agent.adapterType,
      model: current?.model ?? null,
      currentProviderId: current?.provider.id ?? null,
      currentBlocked: blocked ? describeBlock(blocked) : null,
      activeRuns: a?.activeRunIds.length ?? 0,
      fallbacks,
      targets: this.manualTargets(config, state, agent, a, now),
      recommendation,
      hold: recommendation ? this.switchHold(config, a, now, recommendation.kind) : null,
      decision,
      home: a?.home ?? null,
      lastSwitch: a?.switches.at(-1) ?? null,
      lastFailedRunId: a?.lastFailedRunId ?? null,
      lastFailedIssueId: a?.lastFailedIssueId ?? null,
    };
  }

  /** Every model a person can pick for this agent, with the reason when it cannot be used now. */
  private manualTargets(config: RouterConfig, state: RouterState, agent: AgentSnapshot, a: AgentRoutingState | undefined, now: Date) {
    const { requires } = effectivePolicy(config, agent.id, this.requirements(agent, a));
    const here = this.current(config, agent);
    return config.providers.filter((p) => !p.paid && p.enabled && p.models.length).flatMap((p) => p.models.map((model) => {
      const blocked = providerBlock(state, p, now, model);
      const reason = agent.hasManagedAiConnection ? "Paperclip manages this agent's AI connection"
        : here?.provider.id === p.id && here.model === model ? "already in use"
        : capabilityReasons(p, requires, agent.id)[0] ?? (blocked ? describeBlock(blocked) : null);
      return { providerId: p.id, model, reason };
    }));
  }

  /**
   * Anti-flapping. A failover is only limited by the hourly cap, because an
   * agent on a limited model cannot work at all; a restore additionally
   * waits for the minimum interval since the last switch.
   */
  /**
   * A cooldown without a provider reset time is only a guess. Moving agents
   * back when it ends would send them to a CLI that may still be limited, so
   * the router waits longer before a restore in that case.
   */
  private restoreTooEarly(config: RouterConfig, a: AgentRoutingState | undefined, now: Date): boolean {
    const failover = a?.switches.filter((s) => s.kind === "failover").at(-1);
    if (!failover) return false;
    const known = failover.resetKnown ?? failoverResetKnown(failover.reason);
    return !known && now.getTime() - Date.parse(failover.at) < config.failover.restoreAfterUnknownResetSec * 1000;
  }

  private switchHold(config: RouterConfig, a: AgentRoutingState | undefined, now: Date, kind: "failover" | "restore"): string | null {
    if (!a?.switches.length) return null;
    const t = now.getTime();
    // A person's own choices do not use up the router's allowance.
    const lastHour = a.switches.filter((s) => s.kind !== "manual" && t - Date.parse(s.at) < 3_600_000).length;
    if (lastHour >= config.failover.maxSwitchesPerAgentPerHour) return `${lastHour} switches in the last hour`;
    if (kind === "restore") {
      const sinceLast = (t - Date.parse(a.switches.at(-1)!.at)) / 1000;
      if (sinceLast < config.failover.minSwitchIntervalSec) {
        return `last switch ${Math.round(sinceLast)} s ago; minimum interval before a restore is ${config.failover.minSwitchIntervalSec} s`;
      }
    }
    return null;
  }

  /**
   * Switches the worker should apply now in auto mode: one per agent, never
   * for an agent with an active run or on hold. Plans are built from the
   * same rules as an operator-confirmed switch.
   */
  async autoActions(companyId: string, agents: AgentSnapshot[]) {
    const { config, state, budget } = await this.load();
    if (config.mode !== "auto") return [];
    const now = this.now();
    const out: Array<SwitchPlan & { kind: "failover" | "restore"; agent: AgentSnapshot; restoreRevisionId: string | null; expectedRevisionId: string | null; interruptedRunId: string | null; interruptedIssueId: string | null; reason: string }> = [];
    for (const agent of agents) {
      if (agent.companyId !== companyId || agent.hasManagedAiConnection || ["terminated", "paused", "running", "pending_approval"].includes(agent.status ?? "") ||
          effectivePolicy(config, agent.id).strategy === "manual") continue;
      const a = state.agents[agent.id];
      if (a?.activeRunIds.length) continue;
      const { recommendation } = this.nextAction(config, state, budget, agent, now);
      if (!recommendation || this.switchHold(config, a, now, recommendation.kind)) continue;
      try {
        const plan = this.buildPlan(config, state, agent, recommendation.providerId, recommendation.model);
        const last = a?.switches.at(-1) ?? null;
        const interruptedRunId = recommendation.kind === "failover" && a?.lastProviderId === plan.fromProviderId &&
          a.lastFailedIssueId && a.pendingRecoveryRetries[a.lastFailedIssueId]?.runId === a.lastFailedRunId
          ? a.lastFailedRunId : null;
        out.push({
          ...plan,
          kind: recommendation.kind,
          agent,
          reason: recommendation.reason,
          restoreRevisionId: recommendation.kind === "restore" ? (a?.home?.revisionId ?? null) : null,
          // Exact rollback only when nobody changed the agent since the router's own switch.
          expectedRevisionId: recommendation.kind === "restore" ? (last?.appliedRevisionId ?? null) : null,
          interruptedRunId,
          interruptedIssueId: interruptedRunId ? a?.lastFailedIssueId ?? null : null,
        });
      } catch (err) {
        this.deps.log?.("warn", "automatic switch skipped", { agentId: agent.id, error: err instanceof Error ? err.message : String(err) });
      }
    }
    return out;
  }

  async readyRecoveryRetries(companyId: string, agents: AgentSnapshot[]) {
    const { config, state, ledger } = await this.load();
    if (config.mode !== "auto") return [];
    const now = this.now();
    const unsafeIssues = new Set(Object.values(ledger.entries)
      .filter((entry) => entry.companyId === companyId && preventsUnattendedRetry(entry))
      .map((entry) => entry.issueId));
    return agents.flatMap((agent) => {
      const pending = state.agents[agent.id];
      if (agent.companyId !== companyId || agent.hasManagedAiConnection || !pending || pending.activeRunIds.length ||
          ["terminated", "paused", "running", "pending_approval"].includes(agent.status ?? "")) return [];
      const current = this.current(config, agent);
      if (!current || this.currentBlock(state, current, now)) return [];
      const { provider } = current;
      if (!provider.enabled || provider.paid) return [];
      return Object.entries(pending.pendingRecoveryRetries).flatMap(([issueId, retry]) => {
        if (retry.attemptedAt) return [];
        const { requires, strategy } = effectivePolicy(config, agent.id, { requires: [...retry.requires, ...(agent.requires ?? [])] });
        if (strategy === "manual" || unsafeIssues.has(issueId) || capabilityReasons(provider, requires, agent.id).length) return [];
        return [{ agent, issueId, runId: retry.runId, providerId: provider.id }];
      });
    });
  }

  async recoveryClaims(companyId: string) {
    const state = parseState(await this.deps.store.get(KEYS.state));
    return new Set(Object.values(state.agents).filter((a) => a.companyId === companyId)
      .flatMap((a) => Object.values(a.pendingRecoveryRetries).filter((retry) => retry.attemptedAt)
        .map((retry) => retry.runId)));
  }

  /** Persist intent before sending. A lost HTTP response must not start another attempt. */
  async claimRetry({ agent, issueId, runId }: { agent: AgentSnapshot; issueId: string; runId: string }) {
    return this.mutex.run(async () => {
      const { state, ledger, config } = await this.load();
      const owner = state.agents[agent.id];
      const retry = owner?.pendingRecoveryRetries[issueId];
      if (config.mode !== "auto" || !retry || retry.runId !== runId || retry.attemptedAt ||
          owner.companyId !== agent.companyId || owner.activeRunIds.length ||
          Object.values(ledger.entries).some((entry) => entry.companyId === agent.companyId && entry.issueId === issueId &&
            preventsUnattendedRetry(entry))) return false;
      const current = this.current(config, agent);
      const { requires } = effectivePolicy(config, agent.id, { requires: [...retry.requires, ...(agent.requires ?? [])] });
      if (!current || capabilityReasons(current.provider, requires, agent.id).length) return false;
      retry.attemptedAt = this.now().toISOString();
      await this.deps.store.set(KEYS.state, state);
      return true;
    });
  }

  async finishRecoveryRetry(input: { agent: AgentSnapshot; issueId: string; runId: string; providerId: string }, successorRunId: string | false) {
    await this.mutex.run(async () => {
      const { agent, issueId, runId, providerId } = input;
      const state = parseState(await this.deps.store.get(KEYS.state));
      const owner = state.agents[agent.id];
      if (owner?.pendingRecoveryRetries[issueId]?.runId !== runId) return;
      delete owner.pendingRecoveryRetries[issueId];
      if (owner.lastFailedRunId === runId) {
        owner.lastFailedRunId = null;
        owner.lastFailedIssueId = null;
      }
      await this.deps.store.set(KEYS.state, state);
      if (successorRunId) await this.emit({
        type: "run_retry_queued",
        companyId: agent.companyId,
        agentId: agent.id,
        providerId,
        runId,
        summary: `${agent.name ?? agent.id}: queued the interrupted task after an eligible AI connection became available`,
        detail: { issueId, successorRunId },
      });
    });
  }

  async withholdInterruptedRetry(agentId: string, runId: string): Promise<void> {
    await this.mutex.run(async () => {
      const state = parseState(await this.deps.store.get(KEYS.state));
      const agent = state.agents[agentId];
      if (!agent) return;
      if (agent.lastFailedRunId === runId) {
        agent.lastFailedRunId = null;
        agent.lastFailedIssueId = null;
      }
      for (const [issueId, retry] of Object.entries(agent.pendingRecoveryRetries)) {
        if (retry.runId === runId) delete agent.pendingRecoveryRetries[issueId];
      }
      await this.deps.store.set(KEYS.state, state);
    });
  }

  async recordAutoSkip(companyId: string, agent: AgentSnapshot, reason: string): Promise<void> {
    await this.mutex.run(() =>
      this.emit({
        type: "auto_switch_skipped",
        companyId,
        agentId: agent.id,
        providerId: null,
        runId: null,
        summary: `${agent.name ?? agent.id}: automatic switch skipped. ${reason}`,
        detail: { reason },
      }),
    );
  }

  private buildPlan(config: RouterConfig, state: RouterState, agent: AgentSnapshot, targetProviderId: string, targetModel: string | null): SwitchPlan {
    const now = this.now();
    const current = this.current(config, agent);
    const target = config.providers.find((p) => p.id === targetProviderId);
    if (!target) throw new PlanError(`unknown provider ${targetProviderId}`);
    const sameProvider = current?.provider.id === target.id;
    const blocked = sameProvider ? providerBlock(state, target, now, targetModel) : unavailability(state, target, now, targetModel);
    if (blocked) throw new PlanError(`${target.displayName} is not eligible: ${describeBlock(blocked)}`);
    const a = state.agents[agent.id];
    if (agent.hasManagedAiConnection) throw new PlanError("Paperclip manages this agent's AI connection.");
    const returningHome = a?.home?.providerId === target.id && a.home.model === targetModel;
    if (targetModel && !target.models.includes(targetModel) && !returningHome) throw new PlanError("Model is not enabled for this provider.");
    const { requires } = effectivePolicy(config, agent.id, this.requirements(agent, a));
    const missing = capabilityReasons(target, requires, agent.id);
    if (missing.length) throw new PlanError(`${target.displayName} lacks required capabilities: ${missing.join("; ").replace(/^missing capabilities: /, "")}`);
    return buildSwitchPlan({ agentId: agent.id, currentAdapterType: agent.adapterType, from: current?.provider ?? null, fromModel: current?.model ?? null, to: target, model: targetModel });
  }

  // ------------------------------------------------------------------ switch

  async planSwitch(input: { agent: AgentSnapshot; targetProviderId?: string; targetModel?: string | null; kind: SwitchKind }): Promise<SwitchPlan & { kind: SwitchKind; decision: RoutingDecision | null }> {
    const { config, state, budget } = await this.load();
    const now = this.now();
    if (config.mode === "observe") throw new PlanError("The router is in observe mode; switching is disabled.");
    const a = state.agents[input.agent.id];
    // Paperclip loads the adapter when a run starts: a run in progress finishes on
    // its own model, so a person may choose the next one meanwhile.
    if (input.kind === "manual") {
      if (!input.targetProviderId) throw new PlanError("Choose a provider and model.");
      return { ...this.buildPlan(config, state, input.agent, input.targetProviderId, input.targetModel ?? null), kind: input.kind, decision: null };
    }
    if (a?.activeRunIds.length || input.agent.status === "running") throw new PlanError("The agent has an active run. A running task is never interrupted to switch providers.");
    const hold = this.switchHold(config, a, now, input.kind);
    if (hold) throw new PlanError(`Switching is on hold to prevent flapping: ${hold}.`);
    let decision: RoutingDecision | null = null;
    let targetId = input.targetProviderId;
    let targetModel = input.targetModel ?? null;
    if (!targetId) {
      if (input.kind === "restore") {
        const home = this.homeTarget(config, a, input.agent.id);
        if (!home) throw new PlanError("There is no earlier model to restore.");
        targetId = home.providerId;
        targetModel = home.model;
      } else {
        decision = decideTarget({ config, state, budget, agentId: input.agent.id, now, current: this.current(config, input.agent), task: this.requirements(input.agent, a) });
        if (!decision.selected) throw new PlanError(decision.reason);
        targetId = decision.selected;
        targetModel = decision.selectedModel;
      }
    }
    const plan = this.buildPlan(config, state, input.agent, targetId, targetModel);
    return { ...plan, kind: input.kind, decision };
  }

  async recordSwitch(input: {
    companyId: string;
    agent: AgentSnapshot;
    fromProviderId: string | null;
    toProviderId: string;
    fromModel?: string | null;
    toModel?: string | null;
    kind: SwitchKind;
    restoreRevisionId: string | null;
    appliedRevisionId?: string | null;
    actorUserId: string | null;
    automatic?: boolean;
    reason: string;
  }): Promise<SwitchRecord> {
    return this.mutex.run(async () => {
      const { state } = await this.load();
      const a = this.agentState(state, input.agent.id, input.companyId);
      const record: SwitchRecord = {
        at: this.now().toISOString(),
        fromProviderId: input.fromProviderId,
        toProviderId: input.toProviderId,
        fromModel: input.fromModel ?? null,
        toModel: input.toModel ?? null,
        reason: input.reason.slice(0, 300),
        actorUserId: input.actorUserId,
        restoreRevisionId: input.restoreRevisionId,
        appliedRevisionId: input.appliedRevisionId ?? null,
        kind: input.kind,
        automatic: input.automatic ?? false,
        ...(input.kind === "failover" ? { resetKnown: failoverResetKnown(input.reason) } : {}),
      };
      a.switches = [...a.switches, record].slice(-50);
      const to = { providerId: record.toProviderId, model: record.toModel };
      if (input.kind === "manual") {
        // The chosen model is the new home: nothing to return to until the next failover.
        a.home = null;
        a.manualAt = record.at;
      } else if (input.kind === "failover" && !a.home && input.fromProviderId) {
        a.home = { providerId: input.fromProviderId, model: record.fromModel, revisionId: input.restoreRevisionId };
      } else if (input.kind === "restore" || sameTarget(a.home, to)) {
        a.home = null;
      }
      a.lastProviderId = input.toProviderId;
      await this.deps.store.set(KEYS.state, state);
      await this.emit({
        type: input.kind === "restore" ? "switch_restored" : "switch_applied",
        companyId: input.companyId,
        agentId: input.agent.id,
        providerId: input.toProviderId,
        runId: null,
        summary: `${input.agent.name ?? input.agent.id}: ${input.fromProviderId ?? "unknown"}${record.fromModel ? ` / ${record.fromModel}` : ""} → ${input.toProviderId}${record.toModel ? ` / ${record.toModel}` : ""}${record.automatic ? " (automatic)" : record.kind === "manual" ? " (chosen by hand)" : ""}`,
        detail: { ...record },
      });
      return record;
    });
  }

  /** Stops automatic restore for an agent whose configuration a person changed. */
  async abandonHome(companyId: string, agent: AgentSnapshot, reason: string): Promise<void> {
    await this.mutex.run(async () => {
      const { state } = await this.load();
      const a = state.agents[agent.id];
      if (!a?.home) return;
      a.home = null;
      await this.deps.store.set(KEYS.state, state);
      await this.emit({
        type: "auto_switch_skipped",
        companyId,
        agentId: agent.id,
        providerId: null,
        runId: null,
        summary: `${agent.name ?? agent.id}: ${reason}`,
        detail: { reason },
      });
    });
  }

  /** Revision recorded before the first failover, used for an exact restore. */
  async restoreRevision(agentId: string): Promise<string | null> {
    const { state } = await this.load();
    return state.agents[agentId]?.home?.revisionId ?? null;
  }

  // ------------------------------------------------------------------ ledger

  async ledgerBegin(input: Parameters<typeof ledgerBegin>[1]) {
    return this.mutex.run(async () => {
      const { ledger } = await this.load();
      const result = ledgerBegin(ledger, input, this.now());
      await this.deps.store.set(KEYS.ledger, ledger);
      if (result.decision === "reconcile_required") {
        await this.emit({
          type: "ledger_reconcile",
          companyId: input.companyId,
          agentId: input.agentId,
          providerId: null,
          runId: input.runId,
          summary: `External action "${result.entry.summary}" has an unverified earlier attempt`,
          detail: { key: input.key, kind: input.kind, issueId: input.issueId },
        });
      }
      return result;
    });
  }

  async ledgerComplete(input: Parameters<typeof ledgerComplete>[1]) {
    return this.mutex.run(async () => {
      const { ledger } = await this.load();
      const entry = ledgerComplete(ledger, input, this.now());
      await this.deps.store.set(KEYS.ledger, ledger);
      return entry;
    });
  }

  async ledgerResolve(scopeKeyValue: string, decisionValue: "done" | "retry", companyId: string, actorUserId: string | null) {
    return this.mutex.run(async () => {
      const { ledger } = await this.load();
      const entry = ledger.entries[scopeKeyValue];
      if (!entry || entry.companyId !== companyId) throw new Error("unknown ledger entry");
      const resolved = ledgerResolve(ledger, scopeKeyValue, decisionValue, this.now());
      await this.deps.store.set(KEYS.ledger, ledger);
      await this.emit({
        type: "ledger_reconcile",
        companyId,
        agentId: entry.agentId,
        providerId: null,
        runId: null,
        summary: `Reconciled "${entry.summary}" as ${decisionValue === "done" ? "completed" : "safe to retry"}`,
        detail: { key: entry.key, actorUserId },
      });
      return resolved;
    });
  }

  async ledgerEntries(companyId: string, filter: { issueId?: string | null; openOnly?: boolean } = {}): Promise<LedgerEntry[]> {
    const ledger: LedgerState = parseLedger(await this.deps.store.get(KEYS.ledger));
    return Object.values(ledger.entries)
      .filter((e) => e.companyId === companyId)
      .filter((e) => filter.issueId === undefined || e.issueId === filter.issueId)
      .filter((e) => !filter.openOnly || e.status === "pending" || e.status === "ambiguous")
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  // ------------------------------------------------------------------ budget

  async reservePaid(input: { agentId: string; taskId: string | null; estimatedUsd: number; companyId: string | null }) {
    return this.mutex.run(async () => {
      const { config, budget } = await this.load();
      const decision = reserve(config.paidApi, budget, { id: this.newId(), ...input }, this.now());
      if (decision.ok) {
        await this.deps.store.set(KEYS.budget, budget);
        for (const key of decision.thresholdCrossed) {
          await this.emit({
            type: "budget_threshold",
            companyId: input.companyId,
            agentId: input.agentId,
            providerId: null,
            runId: null,
            summary: `Paid API budget reached ${config.paidApi.warnPercent}% (${key.split(":")[0]})`,
            detail: { key },
          });
        }
      } else {
        await this.emit({
          type: "budget_denied",
          companyId: input.companyId,
          agentId: input.agentId,
          providerId: null,
          runId: null,
          summary: `Paid request denied: ${decision.reason}`,
          detail: { reason: decision.reason, estimatedUsd: input.estimatedUsd },
        });
      }
      return decision;
    });
  }

  async commitPaid(reservationId: string, actualUsd: number) {
    return this.mutex.run(async () => {
      const { budget } = await this.load();
      const ok = commitBudget(budget, reservationId, actualUsd);
      if (ok) await this.deps.store.set(KEYS.budget, budget);
      return ok;
    });
  }

  async releasePaid(reservationId: string) {
    return this.mutex.run(async () => {
      const { budget } = await this.load();
      const ok = releaseBudget(budget, reservationId);
      if (ok) await this.deps.store.set(KEYS.budget, budget);
      return ok;
    });
  }

  async budgetSummary() {
    const { config, budget } = await this.load();
    return { settings: config.paidApi, ...spend(budget, this.now()) };
  }
}
