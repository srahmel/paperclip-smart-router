import type {
  FailureClassification,
  FailureRecord,
  ModelLimit,
  ProfileState,
  ProviderConfig,
  ProviderState,
  RouterConfig,
  RouterState,
} from "./types.ts";

export function emptyState(): RouterState {
  return { schemaVersion: 1, profiles: {}, providers: {}, agents: {} };
}

export function parseState(raw: unknown): RouterState {
  if (!raw || typeof raw !== "object" || (raw as RouterState).schemaVersion !== 1) return emptyState();
  const s = raw as RouterState;
  const profiles: RouterState["profiles"] = {};
  for (const [key, profile] of Object.entries(s.profiles ?? {})) profiles[key] = { ...profile, models: { ...(profile.models ?? {}) } };
  const agents: RouterState["agents"] = {};
  for (const [key, agent] of Object.entries(s.agents ?? {})) {
    const { pendingAuthRetries, ...saved } = agent as typeof agent & { pendingAuthRetries?: typeof agent.pendingRecoveryRetries };
    agents[key] = {
      ...saved,
      home: agent.home ?? null,
      pendingRecoveryRetries: { ...(agent.pendingRecoveryRetries ?? pendingAuthRetries) },
      switches: (agent.switches ?? []).map((sw) => ({
        ...sw,
        fromModel: sw.fromModel ?? null,
        toModel: sw.toModel ?? null,
        appliedRevisionId: sw.appliedRevisionId ?? null,
        automatic: sw.automatic ?? false,
      })),
    };
  }
  return { schemaVersion: 1, profiles, providers: { ...(s.providers ?? {}) }, agents,
    feeds: s.feeds ?? {}, pendingAudit: s.pendingAudit ?? [] };
}

export function profileState(state: RouterState, profile: string): ProfileState {
  const p = (state.profiles[profile] ??= {
    profile,
    quota: "unknown",
    resetAt: null,
    cooldownUntil: null,
    cooldownSource: null,
    auth: "unknown",
    updatedAt: null,
    models: {},
  });
  p.models ??= {};
  return p;
}

export function providerState(state: RouterState, providerId: string): ProviderState {
  return (state.providers[providerId] ??= {
    providerId,
    health: "unknown",
    lastSuccessAt: null,
    lastFailure: null,
    recentFaults: [],
    circuitOpenUntil: null,
    modelUnavailableUntil: null,
  });
}

const later = (a: string | null, b: string | null): string | null => {
  if (!a) return b;
  if (!b) return a;
  return Date.parse(a) >= Date.parse(b) ? a : b;
};

const plus = (now: Date, sec: number) => new Date(now.getTime() + sec * 1000).toISOString();

/**
 * A failure is charged to one model when the provider allows model failover
 * and another configured model could still be tried. Otherwise it applies to
 * the whole subscription. Nothing about the provider's real quota scope is
 * assumed: if the next model fails the same way, it is charged as well.
 */
export function modelScope(provider: ProviderConfig, model: string | null | undefined): string | null {
  if (!model || !provider.modelFailover) return null;
  return provider.models.some((m) => m !== model) ? model : null;
}

/**
 * Applies a classified failure. Quota and authentication belong to the
 * subscription profile (or one of its models) and are therefore shared by
 * every agent and provider that uses it; health and the circuit breaker
 * belong to the provider.
 */
export function applyFailure(
  config: RouterConfig,
  state: RouterState,
  provider: ProviderConfig,
  failure: FailureClassification,
  record: Omit<FailureRecord, "kind" | "at">,
  now: Date,
  model: string | null = null,
): void {
  const nowIso = now.toISOString();
  const p = providerState(state, provider.id);
  const profile = profileState(state, provider.subscriptionProfile);
  const f = config.failover;
  const scoped = failure.accountWide ? null : modelScope(provider, model);

  const limitModel = (m: string, status: ModelLimit["status"], resetAt: string | null, fallbackSec: number) => {
    const existing = profile.models[m];
    const until = resetAt ?? plus(now, fallbackSec);
    profile.models[m] = {
      model: m,
      status,
      resetAt: resetAt ?? null,
      cooldownUntil: later(existing?.cooldownUntil ?? null, until)!,
      cooldownSource: resetAt ? "provider" : "configured_default",
      updatedAt: nowIso,
    };
  };

  if (failure.kind === "provider_wait") {
    // Paperclip is already waiting for a known reset; mirror it without counting a fault.
    if (failure.resetAt) {
      if (scoped) limitModel(scoped, "exhausted", failure.resetAt, 0);
      else {
        profile.quota = "exhausted";
        profile.resetAt = later(profile.resetAt, failure.resetAt);
        profile.cooldownUntil = later(profile.cooldownUntil, failure.resetAt);
        profile.cooldownSource = "provider";
        profile.updatedAt = nowIso;
      }
    }
    return;
  }
  if (!failure.providerFault) return;

  p.lastFailure = { ...record, at: nowIso, kind: failure.kind };
  const windowStart = now.getTime() - f.circuitBreakerWindowSec * 1000;
  // A single model's limits must not open the circuit for working models.
  const countsAsFault = !(scoped && (failure.kind === "quota_exhausted" || failure.kind === "rate_limited")) &&
    !(model && failure.kind === "model_unavailable");
  p.recentFaults = p.recentFaults.filter((t) => Date.parse(t) >= windowStart);
  if (countsAsFault) p.recentFaults = [...p.recentFaults, nowIso].slice(-20);

  switch (failure.kind) {
    case "quota_exhausted":
    case "rate_limited": {
      const sec = failure.kind === "quota_exhausted" ? f.unknownResetCooldownSec : f.rateLimitCooldownSec;
      if (scoped) {
        const recent = profile.models[scoped]?.recentRateLimits ?? [];
        limitModel(scoped, failure.kind === "quota_exhausted" ? "exhausted" : "rate_limited", failure.resetAt, sec);
        if (failure.kind === "rate_limited") {
          profile.models[scoped].recentRateLimits = [...recent.filter((at) => Date.parse(at) >= windowStart), nowIso].slice(-20);
        }
        p.health = "degraded";
        break;
      }
      profile.quota = failure.kind === "quota_exhausted" ? "exhausted" : "rate_limited";
      if (failure.resetAt) {
        profile.resetAt = failure.resetAt;
        profile.cooldownUntil = later(profile.cooldownUntil, failure.resetAt);
        profile.cooldownSource = "provider";
      } else {
        // Unknown reset stays unknown; only the router's own cooldown is set.
        profile.resetAt = null;
        profile.cooldownUntil = later(profile.cooldownUntil, plus(now, sec));
        profile.cooldownSource = "configured_default";
      }
      profile.updatedAt = nowIso;
      p.health = failure.kind === "quota_exhausted" ? "unavailable" : "degraded";
      break;
    }
    case "auth_expired":
      // Requires a person to sign in again; never cleared by time alone.
      profile.auth = "expired";
      profile.updatedAt = nowIso;
      p.health = "unavailable";
      break;
    case "provider_unavailable":
      p.health = "unavailable";
      p.circuitOpenUntil = later(p.circuitOpenUntil, failure.resetAt ?? plus(now, f.unavailableCooldownSec));
      break;
    case "model_unavailable":
      p.health = "degraded";
      if (model) limitModel(model, "unavailable", null, f.modelUnavailableCooldownSec);
      else p.modelUnavailableUntil = later(p.modelUnavailableUntil, plus(now, f.modelUnavailableCooldownSec));
      break;
    case "provider_transient":
      p.health = "degraded";
      break;
  }

  // Circuit breaker: repeated provider faults (including persisting rate
  // limits that outlast Paperclip's own bounded retries) open the circuit.
  if (p.recentFaults.length >= f.circuitBreakerFailures) {
    p.circuitOpenUntil = later(p.circuitOpenUntil, plus(now, f.unavailableCooldownSec));
    p.health = "unavailable";
  }
}

/** A provider accepted work, so its allowance and health are restored. */
export function applySuccess(state: RouterState, provider: ProviderConfig, now: Date, model: string | null = null): void {
  const nowIso = now.toISOString();
  const p = providerState(state, provider.id);
  const profile = profileState(state, provider.subscriptionProfile);
  p.health = "healthy";
  p.lastSuccessAt = nowIso;
  p.recentFaults = [];
  p.circuitOpenUntil = null;
  p.modelUnavailableUntil = null;
  profile.quota = "available";
  profile.resetAt = null;
  profile.cooldownUntil = null;
  profile.cooldownSource = null;
  profile.auth = "ok";
  profile.updatedAt = nowIso;
  // Success on one model says nothing about the limits of the others.
  if (model) delete profile.models[model];
}

/**
 * Clears expired cooldowns. Reports only providers with a usable target
 * after all remaining limits are considered. Quota stays unknown until success.
 */
export function expireCooldowns(config: RouterConfig, state: RouterState, now: Date): string[] {
  const t = now.getTime();
  const recovered = new Set<string>();
  const providersOf = (profile: string) => config.providers.filter((p) => p.subscriptionProfile === profile).map((p) => p.id);
  for (const profile of Object.values(state.profiles)) {
    if (profile.cooldownUntil && Date.parse(profile.cooldownUntil) <= t) {
      profile.cooldownUntil = null;
      profile.cooldownSource = null;
      profile.quota = "unknown";
      profile.updatedAt = now.toISOString();
      for (const id of providersOf(profile.profile)) recovered.add(id);
    }
    for (const [model, limit] of Object.entries(profile.models ?? {})) {
      if (Date.parse(limit.cooldownUntil) <= t) {
        delete profile.models[model];
        for (const id of providersOf(profile.profile)) recovered.add(id);
      }
    }
  }
  for (const p of Object.values(state.providers)) {
    if (p.circuitOpenUntil && Date.parse(p.circuitOpenUntil) <= t) {
      p.circuitOpenUntil = null;
      p.recentFaults = [];
      if (p.health === "unavailable") p.health = "unknown";
      recovered.add(p.providerId);
    }
    if (p.modelUnavailableUntil && Date.parse(p.modelUnavailableUntil) <= t) {
      p.modelUnavailableUntil = null;
      recovered.add(p.providerId);
    }
  }
  return config.providers.filter((p) => recovered.has(p.id) && !unavailability(state, p, now))
    .map((p) => p.id).sort();
}

export type Unavailability =
  | { reason: "disabled" }
  | { reason: "auth_expired" }
  | { reason: "not_signed_in" }
  | { reason: "quota_cooldown"; until: string; resetKnown: boolean }
  | { reason: "circuit_open"; until: string }
  | { reason: "model_unavailable"; until: string }
  | { reason: "model_cooldown"; model: string; until: string; resetKnown: boolean }
  | { reason: "all_models_limited"; until: string };

/** Limit on one model of a provider at `now`, if any. */
export function modelLimit(state: RouterState, provider: ProviderConfig, model: string, now: Date): ModelLimit | null {
  const limit = state.profiles[provider.subscriptionProfile]?.models?.[model];
  return limit && Date.parse(limit.cooldownUntil) > now.getTime() ? limit : null;
}

/** First configured model of the provider that is not limited, skipping `exclude`. */
export function pickModel(state: RouterState, provider: ProviderConfig, now: Date, exclude: (string | null)[] = []): string | null {
  return provider.models.find((m) => !exclude.includes(m) && !modelLimit(state, provider, m, now)) ?? null;
}

/**
 * Effective availability at `now`, without mutating state. With `model`, the
 * limits of that model are included; without it, the provider counts as
 * limited only when every configured model is limited.
 */
export function unavailability(state: RouterState, provider: ProviderConfig, now: Date, model?: string | null): Unavailability | null {
  if (!provider.enabled) return { reason: "disabled" };
  return providerBlock(state, provider, now, model);
}

/** Like unavailability, but ignores the "disabled" flag (selection only). */
export function providerBlock(state: RouterState, provider: ProviderConfig, now: Date, model?: string | null): Unavailability | null {
  const t = now.getTime();
  const profile = state.profiles[provider.subscriptionProfile];
  const p = state.providers[provider.id];
  if (profile?.auth === "expired") return { reason: "auth_expired" };
  if (profile?.auth === "missing") return { reason: "not_signed_in" };
  if (profile?.cooldownUntil && Date.parse(profile.cooldownUntil) > t) {
    return { reason: "quota_cooldown", until: profile.cooldownUntil, resetKnown: profile.cooldownSource === "provider" };
  }
  if (p?.circuitOpenUntil && Date.parse(p.circuitOpenUntil) > t) return { reason: "circuit_open", until: p.circuitOpenUntil };
  if (p?.modelUnavailableUntil && Date.parse(p.modelUnavailableUntil) > t) {
    return { reason: "model_unavailable", until: p.modelUnavailableUntil };
  }
  if (model) {
    const limit = modelLimit(state, provider, model, now);
    if (limit) return { reason: "model_cooldown", model, until: limit.cooldownUntil, resetKnown: limit.cooldownSource === "provider" };
  } else if (provider.models.length) {
    const limits = provider.models.map((m) => modelLimit(state, provider, m, now));
    if (limits.every((l) => l !== null)) {
      const until = limits.map((l) => l!.cooldownUntil).sort()[0];
      return { reason: "all_models_limited", until };
    }
  }
  return null;
}

export function describeBlock(blocked: Unavailability): string {
  switch (blocked.reason) {
    case "quota_cooldown":
      return `quota cooldown until ${blocked.until}${blocked.resetKnown ? "" : " (provider reset unknown)"}`;
    case "model_cooldown":
      return `${blocked.model} limited until ${blocked.until}${blocked.resetKnown ? "" : " (provider reset unknown)"}`;
    case "circuit_open":
    case "model_unavailable":
    case "all_models_limited":
      return `${blocked.reason.replaceAll("_", " ")} until ${blocked.until}`;
    case "not_signed_in":
      return "not signed in on this host";
    default:
      return blocked.reason.replaceAll("_", " ");
  }
}

/** Manual reset after an operator signed in again or fixed a provider. */
export function resetProvider(state: RouterState, provider: ProviderConfig, now: Date): void {
  const p = providerState(state, provider.id);
  const profile = profileState(state, provider.subscriptionProfile);
  p.health = "unknown";
  p.recentFaults = [];
  p.circuitOpenUntil = null;
  p.modelUnavailableUntil = null;
  profile.auth = "unknown";
  profile.cooldownUntil = null;
  profile.cooldownSource = null;
  profile.quota = "unknown";
  profile.resetAt = null;
  profile.models = {};
  profile.updatedAt = now.toISOString();
}
