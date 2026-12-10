import type {
  FailureClassification,
  FailureRecord,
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
  return {
    schemaVersion: 1,
    profiles: { ...(s.profiles ?? {}) },
    providers: { ...(s.providers ?? {}) },
    agents: { ...(s.agents ?? {}) },
  };
}

export function profileState(state: RouterState, profile: string): ProfileState {
  return (state.profiles[profile] ??= {
    profile,
    quota: "unknown",
    resetAt: null,
    cooldownUntil: null,
    cooldownSource: null,
    auth: "unknown",
    updatedAt: null,
  });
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
 * Applies a classified failure. Quota and authentication belong to the
 * subscription profile and are therefore shared by every agent and provider
 * that uses it; health and the circuit breaker belong to the provider.
 */
export function applyFailure(
  config: RouterConfig,
  state: RouterState,
  provider: ProviderConfig,
  failure: FailureClassification,
  record: Omit<FailureRecord, "kind" | "at">,
  now: Date,
): void {
  const nowIso = now.toISOString();
  const p = providerState(state, provider.id);
  const profile = profileState(state, provider.subscriptionProfile);
  const f = config.failover;

  if (failure.kind === "provider_wait") {
    // Paperclip is already waiting for a known reset; mirror it without counting a fault.
    if (failure.resetAt) {
      profile.quota = "exhausted";
      profile.resetAt = later(profile.resetAt, failure.resetAt);
      profile.cooldownUntil = later(profile.cooldownUntil, failure.resetAt);
      profile.cooldownSource = "provider";
      profile.updatedAt = nowIso;
    }
    return;
  }
  if (!failure.providerFault) return;

  p.lastFailure = { ...record, at: nowIso, kind: failure.kind };
  const windowStart = now.getTime() - f.circuitBreakerWindowSec * 1000;
  p.recentFaults = [...p.recentFaults.filter((t) => Date.parse(t) >= windowStart), nowIso].slice(-20);

  switch (failure.kind) {
    case "quota_exhausted":
    case "rate_limited": {
      profile.quota = failure.kind === "quota_exhausted" ? "exhausted" : "rate_limited";
      if (failure.resetAt) {
        profile.resetAt = failure.resetAt;
        profile.cooldownUntil = later(profile.cooldownUntil, failure.resetAt);
        profile.cooldownSource = "provider";
      } else {
        // Unknown reset stays unknown; only the router's own cooldown is set.
        profile.resetAt = null;
        const sec = failure.kind === "quota_exhausted" ? f.unknownResetCooldownSec : f.rateLimitCooldownSec;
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
      p.modelUnavailableUntil = later(p.modelUnavailableUntil, plus(now, f.modelUnavailableCooldownSec));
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
export function applySuccess(state: RouterState, provider: ProviderConfig, now: Date): void {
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
}

/**
 * Clears expired cooldowns. Returns the providers that became eligible
 * again. Quota becomes "unknown" (not "available") until a run succeeds.
 */
export function expireCooldowns(config: RouterConfig, state: RouterState, now: Date): string[] {
  const t = now.getTime();
  const recovered = new Set<string>();
  for (const profile of Object.values(state.profiles)) {
    if (profile.cooldownUntil && Date.parse(profile.cooldownUntil) <= t) {
      profile.cooldownUntil = null;
      profile.cooldownSource = null;
      profile.quota = "unknown";
      profile.updatedAt = now.toISOString();
      for (const p of config.providers) if (p.subscriptionProfile === profile.profile) recovered.add(p.id);
    }
  }
  for (const p of Object.values(state.providers)) {
    if (p.circuitOpenUntil && Date.parse(p.circuitOpenUntil) <= t) {
      p.circuitOpenUntil = null;
      p.recentFaults = [];
      if (p.health === "unavailable") p.health = "unknown";
      recovered.add(p.providerId);
    }
    if (p.modelUnavailableUntil && Date.parse(p.modelUnavailableUntil) <= t) p.modelUnavailableUntil = null;
  }
  return [...recovered].sort();
}

export type Unavailability =
  | { reason: "disabled" }
  | { reason: "auth_expired" }
  | { reason: "quota_cooldown"; until: string; resetKnown: boolean }
  | { reason: "circuit_open"; until: string }
  | { reason: "model_unavailable"; until: string };

/** Effective availability at `now`, without mutating state. */
export function unavailability(state: RouterState, provider: ProviderConfig, now: Date): Unavailability | null {
  if (!provider.enabled) return { reason: "disabled" };
  const t = now.getTime();
  const profile = state.profiles[provider.subscriptionProfile];
  const p = state.providers[provider.id];
  if (profile?.auth === "expired") return { reason: "auth_expired" };
  if (profile?.cooldownUntil && Date.parse(profile.cooldownUntil) > t) {
    return { reason: "quota_cooldown", until: profile.cooldownUntil, resetKnown: profile.cooldownSource === "provider" };
  }
  if (p?.circuitOpenUntil && Date.parse(p.circuitOpenUntil) > t) return { reason: "circuit_open", until: p.circuitOpenUntil };
  if (p?.modelUnavailableUntil && Date.parse(p.modelUnavailableUntil) > t) {
    return { reason: "model_unavailable", until: p.modelUnavailableUntil };
  }
  return null;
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
  profile.updatedAt = now.toISOString();
}
