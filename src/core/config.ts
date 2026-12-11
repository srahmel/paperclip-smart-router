import {
  CAPABILITIES,
  ROUTING_STRATEGIES,
  type AgentPolicy,
  type Capability,
  type ProviderConfig,
  type RouterConfig,
} from "./types.ts";

export const CONFIG_SCHEMA_VERSION = 1 as const;

/**
 * Adapter configuration keys a provider overlay may set when an operator
 * switches an agent. Everything else (commands, arguments, environment,
 * working directories, permission and sandbox flags) is rejected so that a
 * switch can neither run arbitrary binaries nor widen an agent's permissions.
 */
export const OVERLAY_ALLOWED_KEYS = [
  "model",
  "effort",
  "modelReasoningEffort",
  "reasoningEffort",
  "search",
  "fastMode",
  "engine",
  "timeoutSec",
  "graceSec",
  "maxTurnsPerRun",
] as const;

const SENSITIVE_KEY = /danger|bypass|skip.?perm|sandbox|approv|permission|yolo|trust/i;
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const ADAPTER_RE = /^[a-z0-9][a-z0-9_]{0,63}$/;
const MODEL_RE = /^[A-Za-z0-9._:/-]{1,100}$/;

export function defaultProviders(): ProviderConfig[] {
  return [
    {
      id: "codex",
      displayName: "OpenAI Codex CLI",
      authType: "cli_subscription",
      adapterType: "codex_local",
      adapterConfig: {},
      models: ["gpt-6.2-sol", "gpt-5.6-sol"],
      modelFailover: true,
      subscriptionProfile: "chatgpt",
      priority: 10,
      enabled: true,
      paid: false,
      costTier: 0,
      qualityRank: 90,
      capabilities: ["tools", "images", "managed_mcp", "connector_tools", "long_context", "web_search"],
    },
    {
      id: "claude",
      displayName: "Anthropic Claude Code",
      authType: "cli_subscription",
      adapterType: "claude_local",
      adapterConfig: {},
      models: ["claude-sonnet-5-5", "claude-opus-5-5"],
      modelFailover: true,
      subscriptionProfile: "claude",
      priority: 20,
      enabled: true,
      paid: false,
      costTier: 0,
      qualityRank: 90,
      capabilities: ["tools", "images", "connector_tools", "long_context", "web_search"],
    },
    {
      id: "gemini",
      displayName: "Google Gemini CLI",
      authType: "cli_subscription",
      adapterType: "gemini_local",
      adapterConfig: {},
      models: ["auto"],
      modelFailover: true,
      subscriptionProfile: "google",
      priority: 30,
      enabled: true,
      paid: false,
      costTier: 0,
      qualityRank: 80,
      capabilities: ["tools", "images", "long_context", "web_search"],
    },
    {
      id: "ollama",
      displayName: "Local Ollama (via Codex CLI)",
      authType: "local",
      adapterType: "codex_local",
      configIncludes: "ollama",
      adapterConfig: {},
      models: [],
      modelFailover: true,
      subscriptionProfile: "local-ollama",
      priority: 40,
      // Requires a host-specific, reviewed Codex provider configuration that a
      // switch overlay may not create. Runs are still observed when enabled.
      enabled: false,
      paid: false,
      costTier: 0,
      qualityRank: 40,
      capabilities: ["tools", "managed_mcp", "connector_tools"],
    },
    {
      id: "paid_api",
      displayName: "Paid API (optional)",
      authType: "api_key",
      adapterType: "http",
      adapterConfig: {},
      models: [],
      modelFailover: false,
      subscriptionProfile: "paid-api",
      priority: 90,
      enabled: false,
      paid: true,
      costTier: 10,
      qualityRank: 70,
      capabilities: ["tools"],
    },
  ];
}

export function defaultConfig(): RouterConfig {
  return {
    schemaVersion: CONFIG_SCHEMA_VERSION,
    mode: "assist",
    defaultStrategy: "subscription_first",
    defaultChain: ["codex", "claude", "gemini", "ollama", "paid_api"],
    defaultRequires: ["tools", "connector_tools"],
    providers: defaultProviders(),
    agentPolicies: {},
    taskRules: [],
    failover: {
      rateLimitCooldownSec: 300,
      unknownResetCooldownSec: 3600,
      unavailableCooldownSec: 600,
      modelUnavailableCooldownSec: 3600,
      circuitBreakerFailures: 3,
      circuitBreakerWindowSec: 900,
      minSwitchIntervalSec: 900,
      restoreAfterUnknownResetSec: 14400,
      maxSwitchesPerAgentPerHour: 4,
    },
    paidApi: {
      enabled: false,
      dailyLimitUsd: 0,
      monthlyLimitUsd: 0,
      perAgentDailyLimitUsd: 0,
      perTaskLimitUsd: 0,
      warnPercent: 80,
    },
  };
}

export class ConfigError extends Error {
  readonly issues: string[];
  constructor(issues: string[]) {
    super(`Invalid smart router configuration: ${issues.join("; ")}`);
    this.issues = issues;
  }
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function finiteNonNegative(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0;
}

function capabilityList(v: unknown, path: string, issues: string[]): Capability[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) {
    issues.push(`${path} must be an array`);
    return [];
  }
  const out: Capability[] = [];
  for (const c of v) {
    if (typeof c === "string" && (CAPABILITIES as readonly string[]).includes(c)) out.push(c as Capability);
    else issues.push(`${path} contains unknown capability ${JSON.stringify(c)}`);
  }
  return [...new Set(out)];
}

/** Validates an overlay and returns problems; used for config and switch plans. */
export function overlayIssues(overlay: Record<string, unknown>, path: string): string[] {
  const issues: string[] = [];
  for (const [key, value] of Object.entries(overlay)) {
    if (SENSITIVE_KEY.test(key)) {
      issues.push(`${path}.${key} is permission-sensitive and cannot be set by the router`);
      continue;
    }
    if (!(OVERLAY_ALLOWED_KEYS as readonly string[]).includes(key)) {
      issues.push(`${path}.${key} is not an allowed overlay key (${OVERLAY_ALLOWED_KEYS.join(", ")})`);
      continue;
    }
    const scalar = typeof value === "string" || typeof value === "number" || typeof value === "boolean";
    if (!scalar) issues.push(`${path}.${key} must be a string, number or boolean`);
    if (typeof value === "string" && value.length > 100) issues.push(`${path}.${key} is too long`);
    if (key === "model" && (typeof value !== "string" || !MODEL_RE.test(value))) {
      issues.push(`${path}.model has an invalid format`);
    }
  }
  return issues;
}

function validateProvider(raw: unknown, index: number, issues: string[]): ProviderConfig | null {
  const path = `providers[${index}]`;
  if (!isObject(raw)) {
    issues.push(`${path} must be an object`);
    return null;
  }
  const id = raw.id;
  if (typeof id !== "string" || !ID_RE.test(id)) issues.push(`${path}.id is invalid`);
  if (typeof raw.adapterType !== "string" || !ADAPTER_RE.test(raw.adapterType)) issues.push(`${path}.adapterType is invalid`);
  const authType = raw.authType;
  if (authType !== "cli_subscription" && authType !== "local" && authType !== "api_key") issues.push(`${path}.authType is invalid`);
  const overlay = isObject(raw.adapterConfig) ? raw.adapterConfig : {};
  if (raw.adapterConfig !== undefined && !isObject(raw.adapterConfig)) issues.push(`${path}.adapterConfig must be an object`);
  issues.push(...overlayIssues(overlay, `${path}.adapterConfig`));
  const models = Array.isArray(raw.models) ? raw.models : [];
  for (const m of models) if (typeof m !== "string" || !MODEL_RE.test(m)) issues.push(`${path}.models contains an invalid model`);
  if (raw.modelFailover !== undefined && typeof raw.modelFailover !== "boolean") issues.push(`${path}.modelFailover must be a boolean`);
  if (raw.configIncludes !== undefined && (typeof raw.configIncludes !== "string" || raw.configIncludes.length > 80 || !raw.configIncludes)) {
    issues.push(`${path}.configIncludes is invalid`);
  }
  for (const k of ["priority", "costTier", "qualityRank"] as const) {
    if (raw[k] !== undefined && !finiteNonNegative(raw[k])) issues.push(`${path}.${k} must be a non-negative number`);
  }
  if (raw.estimatedCostPerRunUsd !== undefined && !finiteNonNegative(raw.estimatedCostPerRunUsd)) {
    issues.push(`${path}.estimatedCostPerRunUsd must be a non-negative number`);
  }
  const profile = raw.subscriptionProfile ?? id;
  if (typeof profile !== "string" || !ID_RE.test(profile)) issues.push(`${path}.subscriptionProfile is invalid`);
  return {
    id: String(id),
    displayName: typeof raw.displayName === "string" && raw.displayName.trim() ? raw.displayName.slice(0, 80) : String(id),
    authType: authType as ProviderConfig["authType"],
    adapterType: String(raw.adapterType),
    ...(typeof raw.configIncludes === "string" ? { configIncludes: raw.configIncludes } : {}),
    adapterConfig: { ...overlay },
    models: [...new Set(models.filter((m): m is string => typeof m === "string"))],
    modelFailover: raw.modelFailover !== false,
    subscriptionProfile: String(profile),
    priority: finiteNonNegative(raw.priority) ? raw.priority : 50,
    enabled: raw.enabled !== false,
    paid: raw.paid === true || authType === "api_key",
    costTier: finiteNonNegative(raw.costTier) ? raw.costTier : 0,
    ...(finiteNonNegative(raw.estimatedCostPerRunUsd) ? { estimatedCostPerRunUsd: raw.estimatedCostPerRunUsd } : {}),
    qualityRank: finiteNonNegative(raw.qualityRank) ? raw.qualityRank : 50,
    capabilities: capabilityList(raw.capabilities, `${path}.capabilities`, issues),
  };
}

/**
 * Parses a stored or submitted configuration. Unknown schema versions are
 * rejected rather than guessed; missing sections fall back to defaults.
 */
export function parseConfig(input: unknown): RouterConfig {
  const defaults = defaultConfig();
  if (input === null || input === undefined) return defaults;
  if (!isObject(input)) throw new ConfigError(["configuration must be an object"]);
  const issues: string[] = [];
  const version = input.schemaVersion ?? CONFIG_SCHEMA_VERSION;
  if (version !== CONFIG_SCHEMA_VERSION) throw new ConfigError([`unsupported schemaVersion ${String(version)}`]);

  const providers = Array.isArray(input.providers)
    ? input.providers.map((p, i) => validateProvider(p, i, issues)).filter((p): p is ProviderConfig => p !== null)
    : defaults.providers;
  const ids = new Set<string>();
  for (const p of providers) {
    if (ids.has(p.id)) issues.push(`duplicate provider id ${p.id}`);
    ids.add(p.id);
  }

  const strategy = input.defaultStrategy ?? defaults.defaultStrategy;
  if (!(ROUTING_STRATEGIES as readonly unknown[]).includes(strategy)) issues.push("defaultStrategy is invalid");
  const chain = Array.isArray(input.defaultChain) ? input.defaultChain : defaults.defaultChain;
  for (const id of chain) if (typeof id !== "string" || !ids.has(id)) issues.push(`defaultChain references unknown provider ${String(id)}`);

  const mode = input.mode ?? defaults.mode;
  if (mode !== "observe" && mode !== "assist" && mode !== "auto") issues.push("mode must be observe, assist or auto");

  const agentPolicies: Record<string, AgentPolicy> = {};
  if (input.agentPolicies !== undefined) {
    if (!isObject(input.agentPolicies)) issues.push("agentPolicies must be an object");
    else {
      for (const [agentId, raw] of Object.entries(input.agentPolicies)) {
        const path = `agentPolicies.${agentId}`;
        if (!/^[0-9a-f-]{36}$/i.test(agentId)) issues.push(`${path} key must be an agent UUID`);
        if (!isObject(raw)) {
          issues.push(`${path} must be an object`);
          continue;
        }
        const policy: AgentPolicy = {};
        if (raw.strategy !== undefined) {
          if (!(ROUTING_STRATEGIES as readonly unknown[]).includes(raw.strategy)) issues.push(`${path}.strategy is invalid`);
          else policy.strategy = raw.strategy as AgentPolicy["strategy"];
        }
        if (raw.chain !== undefined) {
          if (!Array.isArray(raw.chain)) issues.push(`${path}.chain must be an array`);
          else {
            for (const id of raw.chain) if (typeof id !== "string" || !ids.has(id)) issues.push(`${path}.chain references unknown provider ${String(id)}`);
            policy.chain = raw.chain.filter((id): id is string => typeof id === "string");
          }
        }
        if (raw.requires !== undefined) policy.requires = capabilityList(raw.requires, `${path}.requires`, issues);
        for (const key of ["manualProvider", "preferredProvider"] as const) {
          if (raw[key] === undefined) continue;
          if (typeof raw[key] !== "string" || !ids.has(raw[key] as string)) issues.push(`${path}.${key} references unknown provider`);
          else policy[key] = raw[key] as string;
        }
        if (raw.preferredModel !== undefined) {
          if (typeof raw.preferredModel !== "string" || !MODEL_RE.test(raw.preferredModel)) issues.push(`${path}.preferredModel is invalid`);
          else if (!policy.preferredProvider) issues.push(`${path}.preferredModel requires preferredProvider`);
          else policy.preferredModel = raw.preferredModel;
        }
        if (policy.strategy === "manual" && !policy.manualProvider) issues.push(`${path}.manualProvider is required for the manual strategy`);
        agentPolicies[agentId] = policy;
      }
    }
  }

  const taskRules = Array.isArray(input.taskRules)
    ? input.taskRules.flatMap((raw, i) => {
        const path = `taskRules[${i}]`;
        if (!isObject(raw) || typeof raw.match !== "string" || !raw.match.trim() || raw.match.length > 60) {
          issues.push(`${path}.match must be a short non-empty string`);
          return [];
        }
        const prefer = Array.isArray(raw.preferProviders) ? raw.preferProviders.filter((id): id is string => typeof id === "string") : [];
        for (const id of prefer) if (!ids.has(id)) issues.push(`${path}.preferProviders references unknown provider ${id}`);
        return [{ match: raw.match.trim(), requires: capabilityList(raw.requires, `${path}.requires`, issues), preferProviders: prefer }];
      })
    : [];

  const failover = { ...defaults.failover };
  if (input.failover !== undefined) {
    if (!isObject(input.failover)) issues.push("failover must be an object");
    else
      for (const key of Object.keys(failover) as (keyof typeof failover)[]) {
        const v = input.failover[key];
        if (v === undefined) continue;
        if (!finiteNonNegative(v) || !Number.isInteger(v)) issues.push(`failover.${key} must be a non-negative integer`);
        else failover[key] = v;
      }
    if (failover.circuitBreakerFailures < 1) issues.push("failover.circuitBreakerFailures must be at least 1");
  }

  const paidApi = { ...defaults.paidApi };
  if (input.paidApi !== undefined) {
    if (!isObject(input.paidApi)) issues.push("paidApi must be an object");
    else {
      if (input.paidApi.enabled !== undefined) paidApi.enabled = input.paidApi.enabled === true;
      for (const key of ["dailyLimitUsd", "monthlyLimitUsd", "perAgentDailyLimitUsd", "perTaskLimitUsd", "warnPercent"] as const) {
        const v = input.paidApi[key];
        if (v === undefined) continue;
        if (!finiteNonNegative(v)) issues.push(`paidApi.${key} must be a non-negative number`);
        else paidApi[key] = v;
      }
      if (paidApi.warnPercent > 100) issues.push("paidApi.warnPercent must be at most 100");
    }
  }

  const defaultRequires = input.defaultRequires === undefined
    ? defaults.defaultRequires
    : capabilityList(input.defaultRequires, "defaultRequires", issues);

  if (issues.length) throw new ConfigError(issues);
  return {
    schemaVersion: CONFIG_SCHEMA_VERSION,
    mode: mode as RouterConfig["mode"],
    defaultStrategy: strategy as RouterConfig["defaultStrategy"],
    defaultChain: chain as string[],
    defaultRequires,
    providers,
    agentPolicies,
    taskRules,
    failover,
    paidApi,
  };
}

/** Finds the provider an agent currently runs on, preferring the most specific match. */
export function providerForAgent(
  config: RouterConfig,
  agent: { adapterType: string; adapterConfig?: unknown },
): ProviderConfig | null {
  let serialized = "";
  try {
    serialized = JSON.stringify(agent.adapterConfig ?? {});
  } catch {
    serialized = "";
  }
  const candidates = config.providers.filter((p) => p.adapterType === agent.adapterType);
  const specific = candidates.find((p) => p.configIncludes && serialized.includes(p.configIncludes));
  if (specific) return specific;
  return candidates.filter((p) => !p.configIncludes).sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id))[0] ?? null;
}

/** The model an agent is configured to use, when its adapter configuration names one. */
export function modelOf(agent: { adapterConfig?: unknown }): string | null {
  const cfg = agent.adapterConfig;
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) return null;
  const model = (cfg as Record<string, unknown>).model;
  return typeof model === "string" && MODEL_RE.test(model) ? model : null;
}

export { MODEL_RE };
