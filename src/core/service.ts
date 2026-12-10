import { commit as commitBudget, parseBudget, pruneBudget, release as releaseBudget, reserve, spend, type BudgetState } from "./budget.ts";
import { classifyRunFailure, type RunFailureInput } from "./classify.ts";
import { ConfigError, parseConfig, providerForAgent } from "./config.ts";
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
import { decide, effectivePolicy, type RoutingDecision, type TaskContext } from "./select.ts";
import { applyFailure, applySuccess, expireCooldowns, parseState, profileState, providerState, resetProvider, unavailability } from "./state.ts";
import { Mutex, type DocumentStore } from "./store.ts";
import { buildSwitchPlan, PlanError, type SwitchPlan } from "./switch-plan.ts";
import type { AgentRoutingState, FailureClassification, ProviderConfig, RouterConfig, RouterState, RoutingEvent, SwitchRecord } from "./types.ts";

export interface AgentSnapshot {
  id: string;
  companyId: string;
  name?: string;
  adapterType: string;
  adapterConfig?: unknown;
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
    try {
      return parseConfig(await this.deps.store.get(KEYS.config));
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

  private async emit(partial: Omit<RoutingEvent, "id" | "at">): Promise<RoutingEvent> {
    const event: RoutingEvent = {
      id: this.newId(),
      at: this.now().toISOString(),
      ...partial,
      summary: redactText(partial.summary, 300),
      detail: redactValue(partial.detail) as Record<string, unknown>,
    };
    const events = ((await this.deps.store.get(KEYS.events)) as RoutingEvent[] | null) ?? [];
    events.push(event);
    await this.deps.store.set(KEYS.events, events.slice(-MAX_EVENTS));
    try {
      await this.deps.onEvent?.(event);
    } catch (err) {
      this.deps.log?.("warn", "routing event sink failed", { error: err instanceof Error ? err.message : String(err) });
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
      await this.deps.store.set(KEYS.config, config);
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

  // --------------------------------------------------------------- run events

  private agentState(state: RouterState, agentId: string, companyId: string): AgentRoutingState {
    return (state.agents[agentId] ??= {
      agentId,
      companyId,
      switches: [],
      activeRunIds: [],
      lastProviderId: null,
      lastFailedRunId: null,
      lastFailedIssueId: null,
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

  async recordRunSucceeded(input: { companyId: string; agentId: string; runId: string }, agent: AgentSnapshot | null): Promise<void> {
    await this.mutex.run(async () => {
      const { config, state } = await this.load();
      const a = this.agentState(state, input.agentId, input.companyId);
      a.activeRunIds = a.activeRunIds.filter((id) => id !== input.runId);
      const provider = agent ? providerForAgent(config, agent) : null;
      if (provider) {
        const before = providerState(state, provider.id).health;
        const profileBefore = profileState(state, provider.subscriptionProfile);
        const wasLimited = profileBefore.cooldownUntil !== null || profileBefore.auth === "expired";
        applySuccess(state, provider, this.now());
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
    input: { companyId: string; agentId: string; runId: string; issueId: string | null } & RunFailureInput,
    agent: AgentSnapshot | null,
    task?: TaskContext,
  ): Promise<{ classification: FailureClassification; provider: ProviderConfig | null; decision: RoutingDecision | null; reconcile: LedgerEntry[] }> {
    return this.mutex.run(async () => {
      const { config, state, budget, ledger } = await this.load();
      const now = this.now();
      const classification = classifyRunFailure(input);
      const a = this.agentState(state, input.agentId, input.companyId);
      a.activeRunIds = a.activeRunIds.filter((id) => id !== input.runId);
      const provider = agent ? providerForAgent(config, agent) : null;
      if (provider) {
        applyFailure(config, state, provider, classification, {
          errorCode: input.errorCode ?? null,
          message: redactText(input.error ?? "", 300),
          runId: input.runId,
          agentId: input.agentId,
        }, now);
        a.lastProviderId = provider.id;
      }
      if (classification.failoverEligible) {
        a.lastFailedRunId = input.runId;
        a.lastFailedIssueId = input.issueId;
      }

      // Any pending external action of this run now has an unverified outcome.
      const reconcile = markRunInterrupted(ledger, input.runId, now);

      let decision: RoutingDecision | null = null;
      if (provider && classification.failoverEligible) {
        decision = decide({ config, state, budget, agentId: input.agentId, now, task, exclude: [provider.id] });
      }
      await this.deps.store.set(KEYS.state, state);
      await this.deps.store.set(KEYS.ledger, ledger);

      if (classification.providerFault || classification.kind === "provider_wait") {
        await this.emit({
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
          },
        });
      }
      if (decision) {
        await this.emit({
          type: "decision",
          companyId: input.companyId,
          agentId: input.agentId,
          providerId: decision.selected,
          runId: input.runId,
          summary: decision.selected
            ? `Recommend ${decision.selected} for ${agent?.name ?? input.agentId}`
            : `No eligible fallback for ${agent?.name ?? input.agentId}`,
          detail: { ...decision, mode: config.mode },
        });
      }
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
      return { classification, provider, decision, reconcile };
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
      };
    });
    const agentRows = agents
      .filter((a) => a.companyId === companyId)
      .map((agent) => this.agentRow(config, state, budget, agent, now));
    const s = spend(budget, now);
    return {
      mode: config.mode,
      generatedAt: now.toISOString(),
      providers,
      agents: agentRows,
      budget: { ...config.paidApi, spentTodayUsd: s.daily, spentMonthUsd: s.monthly },
    };
  }

  private agentRow(config: RouterConfig, state: RouterState, budget: BudgetState, agent: AgentSnapshot, now: Date) {
    const current = providerForAgent(config, agent);
    const a = state.agents[agent.id];
    const activeRuns = a?.activeRunIds.length ?? 0;
    const hold = this.switchHold(config, a, now);
    let recommendation: { kind: "failover" | "restore"; providerId: string; reason: string } | null = null;
    let decision: RoutingDecision | null = null;
    // "Disabled" only removes a provider from fallback selection. An agent that
    // deliberately runs on it (e.g. a local model) is not failed over for that reason.
    const blockedNow = current ? unavailability(state, current, now) : null;
    const currentBlocked = blockedNow?.reason === "disabled" ? null : blockedNow;
    if (current && currentBlocked) {
      decision = decide({ config, state, budget, agentId: agent.id, now, exclude: [current.id] });
      if (decision.selected) recommendation = { kind: "failover", providerId: decision.selected, reason: `${current.displayName}: ${currentBlocked.reason.replace("_", " ")}` };
    } else if (current) {
      const preferred = this.preferredProvider(config, a, agent.id);
      const target = preferred ? config.providers.find((p) => p.id === preferred) : undefined;
      if (target && target.id !== current.id && !unavailability(state, target, now) && activeRuns === 0) {
        recommendation = { kind: "restore", providerId: target.id, reason: `${target.displayName} is available again` };
      }
    }
    const lastSwitch = a?.switches.at(-1) ?? null;
    return {
      agentId: agent.id,
      name: agent.name ?? agent.id,
      adapterType: agent.adapterType,
      model: typeof (agent.adapterConfig as Record<string, unknown> | undefined)?.model === "string"
        ? ((agent.adapterConfig as Record<string, unknown>).model as string)
        : null,
      currentProviderId: current?.id ?? null,
      currentBlocked: currentBlocked?.reason ?? null,
      activeRuns,
      recommendation,
      hold,
      decision,
      lastSwitch,
      lastFailedRunId: a?.lastFailedRunId ?? null,
      lastFailedIssueId: a?.lastFailedIssueId ?? null,
    };
  }

  private preferredProvider(config: RouterConfig, a: AgentRoutingState | undefined, agentId: string): string | null {
    const policy = config.agentPolicies[agentId];
    if (policy?.preferredProvider) return policy.preferredProvider;
    // Without an explicit preference, return to where the last failover started.
    const lastFailover = [...(a?.switches ?? [])].reverse().find((s) => s.kind === "failover");
    const lastRestore = [...(a?.switches ?? [])].reverse().find((s) => s.kind === "restore");
    if (lastFailover && (!lastRestore || Date.parse(lastRestore.at) < Date.parse(lastFailover.at))) return lastFailover.fromProviderId;
    return null;
  }

  private switchHold(config: RouterConfig, a: AgentRoutingState | undefined, now: Date): string | null {
    if (!a?.switches.length) return null;
    const t = now.getTime();
    const last = a.switches.at(-1)!;
    const sinceLast = (t - Date.parse(last.at)) / 1000;
    if (sinceLast < config.failover.minSwitchIntervalSec) {
      return `last switch ${Math.round(sinceLast)} s ago; minimum interval is ${config.failover.minSwitchIntervalSec} s`;
    }
    const lastHour = a.switches.filter((s) => t - Date.parse(s.at) < 3_600_000).length;
    if (lastHour >= config.failover.maxSwitchesPerAgentPerHour) return `${lastHour} switches in the last hour`;
    return null;
  }

  // ------------------------------------------------------------------ switch

  async planSwitch(input: { agent: AgentSnapshot; targetProviderId?: string; kind: "failover" | "restore" }): Promise<SwitchPlan & { kind: "failover" | "restore"; decision: RoutingDecision | null }> {
    const { config, state, budget } = await this.load();
    const now = this.now();
    if (config.mode !== "assist") throw new PlanError("The router is in observe mode; switching is disabled.");
    const a = state.agents[input.agent.id];
    if (a?.activeRunIds.length) throw new PlanError("The agent has an active run. A running task is never interrupted to switch providers.");
    const hold = this.switchHold(config, a, now);
    if (hold) throw new PlanError(`Switching is on hold to prevent flapping: ${hold}.`);
    const current = providerForAgent(config, input.agent);
    let decision: RoutingDecision | null = null;
    let targetId = input.targetProviderId;
    if (!targetId) {
      decision = decide({ config, state, budget, agentId: input.agent.id, now, exclude: current ? [current.id] : [] });
      if (!decision.selected) throw new PlanError(decision.reason);
      targetId = decision.selected;
    }
    const target = config.providers.find((p) => p.id === targetId);
    if (!target) throw new PlanError(`unknown provider ${targetId}`);
    if (current && target.id === current.id) throw new PlanError("The agent already uses this provider.");
    const blocked = unavailability(state, target, now);
    if (blocked) throw new PlanError(`${target.displayName} is not eligible: ${blocked.reason.replace("_", " ")}`);
    const { requires } = effectivePolicy(config, input.agent.id);
    const missing = requires.filter((c) => !target.capabilities.includes(c));
    if (missing.length) throw new PlanError(`${target.displayName} lacks required capabilities: ${missing.join(", ")}`);
    const plan = buildSwitchPlan({ agentId: input.agent.id, currentAdapterType: input.agent.adapterType, from: current, to: target });
    return { ...plan, kind: input.kind, decision };
  }

  async recordSwitch(input: {
    companyId: string;
    agent: AgentSnapshot;
    fromProviderId: string | null;
    toProviderId: string;
    kind: "failover" | "restore";
    restoreRevisionId: string | null;
    actorUserId: string | null;
    reason: string;
  }): Promise<SwitchRecord> {
    return this.mutex.run(async () => {
      const { state } = await this.load();
      const a = this.agentState(state, input.agent.id, input.companyId);
      const record: SwitchRecord = {
        at: this.now().toISOString(),
        fromProviderId: input.fromProviderId,
        toProviderId: input.toProviderId,
        reason: input.reason.slice(0, 300),
        actorUserId: input.actorUserId,
        restoreRevisionId: input.restoreRevisionId,
        kind: input.kind,
      };
      a.switches = [...a.switches, record].slice(-50);
      a.lastProviderId = input.toProviderId;
      await this.deps.store.set(KEYS.state, state);
      await this.emit({
        type: input.kind === "restore" ? "switch_restored" : "switch_applied",
        companyId: input.companyId,
        agentId: input.agent.id,
        providerId: input.toProviderId,
        runId: null,
        summary: `${input.agent.name ?? input.agent.id}: ${input.fromProviderId ?? "unknown"} → ${input.toProviderId}`,
        detail: { ...record },
      });
      return record;
    });
  }

  /** Revision recorded before the last failover, used for an exact restore. */
  async restoreRevision(agentId: string): Promise<string | null> {
    const { state } = await this.load();
    const lastFailover = [...(state.agents[agentId]?.switches ?? [])].reverse().find((s) => s.kind === "failover");
    return lastFailover?.restoreRevisionId ?? null;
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
