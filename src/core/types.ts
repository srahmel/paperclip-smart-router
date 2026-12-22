/**
 * Shared domain types for the smart router.
 *
 * Provider identity, quota and health are kept separate from agent identity:
 * an agent is always the same Paperclip agent record, a provider is only the
 * runtime (adapter type plus a small adapter configuration overlay) it uses.
 */

export const CAPABILITIES = [
  "tools",
  "images",
  "managed_mcp",
  "connector_tools",
  "long_context",
  "web_search",
] as const;
export type Capability = (typeof CAPABILITIES)[number];

export const ROUTING_STRATEGIES = [
  "subscription_first",
  "fixed_priority",
  "lowest_cost",
  "best_available",
  "task_based",
  "local_first",
  "manual",
] as const;
export type RoutingStrategy = (typeof ROUTING_STRATEGIES)[number];

export type AuthType = "cli_subscription" | "local" | "api_key";
/**
 * observe: record only. assist: an operator confirms each switch.
 * auto: the worker applies failover and restore itself through Paperclip's
 * revisioned agent configuration API.
 */
export type RouterMode = "observe" | "assist" | "auto";

export interface ProviderConfig {
  /** Stable identifier, e.g. "codex". */
  id: string;
  displayName: string;
  authType: AuthType;
  /** Paperclip adapter type that runs this provider, e.g. "codex_local". */
  adapterType: string;
  /**
   * Optional marker used to tell providers that share an adapter type apart,
   * matched against the serialized adapter configuration (e.g. "pc_ollama").
   */
  configIncludes?: string;
  /** Overlay applied to the agent's adapter configuration when switching. */
  adapterConfig: Record<string, unknown>;
  /** Ordered models. The first is used when switching to this provider. */
  models: string[];
  /**
   * When true (default), a quota, rate-limit or model error is first charged
   * to the model that reported it, and the agent moves to the next model of
   * the same CLI before it moves to another CLI.
   */
  modelFailover: boolean;
  /** Quota is shared by every provider and agent that uses this profile. */
  subscriptionProfile: string;
  /** Lower value = preferred. */
  priority: number;
  enabled: boolean;
  /** True when a request is billed per use (API key). Disabled by default. */
  paid: boolean;
  /** Relative cost ordering used by the lowest_cost strategy. 0 = included in a subscription. */
  costTier: number;
  /** Estimated cost of one run; required before a paid provider can be selected. */
  estimatedCostPerRunUsd?: number;
  /** Higher value = stronger model, used by best_available. */
  qualityRank: number;
  capabilities: Capability[];
}

export interface AgentPolicy {
  strategy?: RoutingStrategy;
  chain?: string[];
  requires?: Capability[];
  manualProvider?: string;
  /** Provider the agent should return to once it is available again. */
  preferredProvider?: string;
  /** Model to use on the preferred provider; defaults to its first model. */
  preferredModel?: string;
}

export interface TaskRule {
  /** Case-insensitive keyword matched against issue labels and title. */
  match: string;
  requires?: Capability[];
  preferProviders?: string[];
}

export interface FailoverSettings {
  rateLimitCooldownSec: number;
  /** Used when a provider reports exhaustion without a reset time. */
  unknownResetCooldownSec: number;
  unavailableCooldownSec: number;
  modelUnavailableCooldownSec: number;
  circuitBreakerFailures: number;
  circuitBreakerWindowSec: number;
  minSwitchIntervalSec: number;
  /** When the provider gave no reset time, wait this long after the failover before moving an agent back. */
  restoreAfterUnknownResetSec: number;
  maxSwitchesPerAgentPerHour: number;
}

export interface PaidApiSettings {
  enabled: boolean;
  dailyLimitUsd: number;
  monthlyLimitUsd: number;
  perAgentDailyLimitUsd: number;
  perTaskLimitUsd: number;
  warnPercent: number;
}

export interface RouterConfig {
  schemaVersion: 1;
  mode: RouterMode;
  defaultStrategy: RoutingStrategy;
  defaultChain: string[];
  defaultRequires: Capability[];
  providers: ProviderConfig[];
  agentPolicies: Record<string, AgentPolicy>;
  taskRules: TaskRule[];
  failover: FailoverSettings;
  paidApi: PaidApiSettings;
}

export type FailureKind =
  | "quota_exhausted"
  | "rate_limited"
  | "auth_expired"
  | "provider_unavailable"
  | "model_unavailable"
  | "provider_transient"
  | "provider_wait"
  | "task_failure"
  | "unknown";

export type ResetSource = "provider" | "configured_default";

export interface FailureClassification {
  kind: FailureKind;
  /** True when this failure alone makes the provider ineligible for new work. */
  failoverEligible: boolean;
  /** Counts toward the provider circuit breaker. */
  providerFault: boolean;
  /** Reset reported by the provider or Paperclip's adapter; never invented. */
  resetAt: string | null;
  /** The limit covers the whole subscription, not only the model that ran. */
  accountWide?: boolean;
  evidence: string;
}

export type QuotaStatus = "available" | "exhausted" | "rate_limited" | "unknown";
/** "missing": Paperclip found no login for the CLI on this host. */
export type AuthStatus = "ok" | "expired" | "missing" | "unknown";
export type HealthStatus = "healthy" | "degraded" | "unavailable" | "unknown";

export interface ModelLimit {
  model: string;
  recentRateLimits?: string[];
  status: "exhausted" | "rate_limited" | "unavailable";
  resetAt: string | null;
  cooldownUntil: string;
  cooldownSource: ResetSource;
  updatedAt: string;
}

export interface ProfileState {
  profile: string;
  quota: QuotaStatus;
  /** Reset reported by the provider; null when unknown. */
  resetAt: string | null;
  /** When the router will consider the profile again. */
  cooldownUntil: string | null;
  cooldownSource: ResetSource | null;
  auth: AuthStatus;
  updatedAt: string | null;
  /** Limits that apply to one model of this subscription only. */
  models: Record<string, ModelLimit>;
}

export interface FailureRecord {
  at: string;
  kind: FailureKind;
  errorCode: string | null;
  message: string;
  runId: string | null;
  agentId: string | null;
}

export interface ProviderState {
  providerId: string;
  health: HealthStatus;
  lastSuccessAt: string | null;
  lastFailure: FailureRecord | null;
  /** ISO timestamps of recent provider faults (bounded). */
  recentFaults: string[];
  circuitOpenUntil: string | null;
  modelUnavailableUntil: string | null;
}

export interface AgentRoutingState {
  agentId: string;
  companyId: string;
  /** Provider the agent ran on before the most recent switch. */
  switches: SwitchRecord[];
  activeRunIds: string[];
  lastProviderId: string | null;
  lastFailedRunId: string | null;
  lastFailedIssueId: string | null;
  pendingRecoveryRetries: Record<string, { runId: string; requires: Capability[]; attemptedAt?: string }>;
  /** Where the agent ran before its first failover; restored when available. */
  home: HomeTarget | null;
  /**
   * When a person last chose the agent's model by hand. While set, the
   * configured preferred provider no longer pulls the agent back. Cleared
   * when that preference is edited.
   */
  manualAt?: string | null;
}

export interface HomeTarget {
  providerId: string;
  model: string | null;
  /** Configuration revision from before the first failover (exact restore). */
  revisionId: string | null;
}

export interface Target {
  providerId: string;
  model: string | null;
}

/** "manual": a person chose the target; the router treats it as the agent's new home. */
export type SwitchKind = "failover" | "restore" | "manual";

export interface SwitchRecord {
  at: string;
  fromProviderId: string | null;
  toProviderId: string;
  fromModel: string | null;
  toModel: string | null;
  reason: string;
  actorUserId: string | null;
  /** Revision to roll back to for an exact restore, when one existed. */
  restoreRevisionId: string | null;
  /** Revision Paperclip created for this switch, when known. */
  appliedRevisionId: string | null;
  kind: SwitchKind;
  automatic: boolean;
  /** For a failover: whether the provider reported when the limit resets. */
  resetKnown?: boolean;
}

export interface RouterState {
  schemaVersion: 1;
  profiles: Record<string, ProfileState>;
  providers: Record<string, ProviderState>;
  agents: Record<string, AgentRoutingState>;
  feeds?: Record<string, RunFeed>;
  pendingAudit?: RoutingEvent[];
}

export interface RunFeed {
  since: string;
  seen: Record<string, string>;
}

export interface RoutingEvent {
  id: string;
  at: string;
  type:
    | "provider_failure"
    | "provider_success"
    | "provider_recovered"
    | "decision"
    | "switch_applied"
    | "switch_restored"
    | "budget_threshold"
    | "budget_denied"
    | "ledger_reconcile"
    | "config_changed"
    | "auto_switch_skipped"
    | "run_retry_queued"
    | "cli_login_checked"
    | "provider_reset";
  companyId: string | null;
  agentId: string | null;
  providerId: string | null;
  runId: string | null;
  summary: string;
  detail: Record<string, unknown>;
}
