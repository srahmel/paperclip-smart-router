import { modelOf } from "./config.ts";
import { assertSafePatch, PlanError, type SwitchPlan } from "./switch-plan.ts";

type Json = Record<string, unknown>;
type Request = <T>(method: "GET" | "POST" | "PATCH", suffix: string, body?: Json) => Promise<T>;
type AgentConfiguration = {
  id: string;
  companyId: string;
  adapterType: string;
  adapterConfig: Json;
  configurationRevision: string;
};

export type AdapterSource = { id: string; companyId: string; adapterType: string; model: string | null };

export class AdapterVerificationError extends PlanError {}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REVISION = /^[a-f0-9]{64}$/;
const ACCESS_ALIAS = /^access\.[A-Za-z_][A-Za-z0-9_]*$/;
const ACCESS_FIELDS = new Set(["type", "secretId", "version", "projectionClass", "projectionAllowlistKey"]);

function isRecord(value: unknown): value is Json {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function accessBindings(config: Json): Json {
  const bindings: Json = {};
  for (const [path, ref] of Object.entries(config).sort(([a], [b]) => a.localeCompare(b))) {
    if (!path.startsWith("access.")) continue;
    if (!ACCESS_ALIAS.test(path) || !isRecord(ref) || ref.type !== "secret_ref" ||
        typeof ref.secretId !== "string" || !UUID.test(ref.secretId) ||
        Object.keys(ref).some((key) => !ACCESS_FIELDS.has(key)) ||
        (ref.version !== undefined && ref.version !== "latest" &&
          (typeof ref.version !== "number" || !Number.isInteger(ref.version) || ref.version < 1)) ||
        (ref.projectionClass !== undefined && ref.projectionClass !== "unclassified") ||
        (ref.projectionAllowlistKey !== undefined && ref.projectionAllowlistKey !== null)) {
      throw new PlanError("Paperclip did not return a usable API-only secret reference. The provider switch cannot be verified.");
    }
    bindings[path] = { type: "secret_ref", secretId: ref.secretId, version: ref.version ?? "latest" };
  }
  return bindings;
}

/** Fields Paperclip itself carries over, or that belong to the agent rather than to one CLI. */
const AGENT_FIELD = /^(access\..*|env|cwd|model|promptTemplate|bootstrapPromptTemplate|instructions.*|agentsMdPath|paperclipSkillSync|graceSec|timeoutSec)$/;
const hasRedaction = (value: unknown) => JSON.stringify(value)?.includes("***REDACTED***") ?? false;

type Snapshot = { adapterType?: unknown; adapterConfig?: unknown } | null | undefined;
type Revision = { createdAt?: unknown; beforeConfig?: Snapshot; afterConfig?: Snapshot };

/** The agent's own settings from the last time it used this CLI, newest first. */
function lastSettings(revisions: Revision[], adapterType: string): Json | null {
  const time = (r: Revision) => Date.parse(String(r.createdAt)) || 0;
  for (const revision of [...revisions].sort((a, b) => time(b) - time(a))) {
    for (const snapshot of [revision.afterConfig, revision.beforeConfig]) {
      if (snapshot?.adapterType === adapterType && isRecord(snapshot.adapterConfig)) return snapshot.adapterConfig;
    }
  }
  return null;
}

const CODEX_BYPASS = ["dangerouslyBypassApprovalsAndSandbox", "dangerouslyBypassSandbox"] as const;

/**
 * Paperclip drops CLI-specific settings when the adapter type changes, and for Codex it
 * then turns the sandbox bypass on. Send the agent's earlier settings for the target CLI
 * so a switch neither loses its tool limits nor loosens its sandbox. An explicit Claude
 * permission restriction follows the agent to every CLI, so it also survives a detour.
 */
export function carriedSettings(adapterType: string, current: Json, earlier: Json | null): Json {
  const carried = Object.fromEntries(Object.entries(earlier ?? {}).filter(([key, value]) => !AGENT_FIELD.test(key) && !hasRedaction(value)));
  const restricted = current.dangerouslySkipPermissions === false;
  if (restricted) carried.dangerouslySkipPermissions = false;
  if (adapterType === "codex_local") {
    const bypassed = CODEX_BYPASS.some((key) => carried[key] === true);
    if (restricted && (bypassed || !CODEX_BYPASS.some((key) => key in carried))) {
      delete carried.dangerouslyBypassSandbox;
      carried.dangerouslyBypassApprovalsAndSandbox = false;
    }
  }
  return carried;
}

const sameBindings = (left: Json, right: Json) => JSON.stringify(left) === JSON.stringify(right);

export function isTransientRequestError(error: unknown): boolean {
  if (error instanceof TypeError || (error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name))) return true;
  const status = (error as { status?: number } | null)?.status;
  return status === 408 || status === 429 || (typeof status === "number" && status >= 500);
}

/** Retry reads and requests with a server-side idempotency key. */
export async function retryTransient<T>(operation: () => Promise<T>): Promise<T> {
  for (const delayMs of [250, 750]) {
    try { return await operation(); } catch (error) {
      if (!isTransientRequestError(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  return operation();
}

/** Preserve the same agent's API-only grants in Paperclip's revision-checked configuration write. */
export async function applyAdapterTransition(
  request: Request,
  source: AdapterSource,
  patch: SwitchPlan["patch"],
  restoreRevisionId: string | null,
): Promise<void> {
  assertSafePatch(patch);
  const isConfiguration = (config: AgentConfiguration | null): config is AgentConfiguration => !!config &&
    config.id === source.id && config.companyId === source.companyId && isRecord(config.adapterConfig) &&
    typeof config.configurationRevision === "string" && REVISION.test(config.configurationRevision);
  const readConfiguration = async () => {
    const config = await retryTransient(() => request<AgentConfiguration | null>("GET", "/configuration"));
    if (!isConfiguration(config)) throw new PlanError("Paperclip did not return the agent's current configuration revision.");
    return config;
  };
  const sourceMatches = (config: AgentConfiguration) => config.adapterType === source.adapterType && modelOf(config) === source.model;
  const targetMatches = (config: AgentConfiguration) => config.adapterType === patch.adapterType && modelOf(config) === modelOf(patch);
  const unverified = () => new AdapterVerificationError("Paperclip did not confirm the provider switch with the agent's original API-only secret bindings. Check the agent configuration before retrying.");
  const savedBindings = (config: AgentConfiguration) => {
    try { return accessBindings(config.adapterConfig); } catch { throw unverified(); }
  };

  let historicalHasAccess = false;
  let earlier: Json | null | undefined;
  if (restoreRevisionId) {
    if (!UUID.test(restoreRevisionId)) throw new PlanError("Invalid revision id.");
    const revision = await retryTransient(() => request<{ afterConfig?: { adapterType?: unknown; adapterConfig?: unknown } } | null>("GET", `/config-revisions/${restoreRevisionId}`));
    if (!isRecord(revision?.afterConfig?.adapterConfig)) {
      throw new PlanError("Paperclip did not return the configuration to restore.");
    }
    if (revision.afterConfig.adapterType === patch.adapterType) earlier = revision.afterConfig.adapterConfig;
    historicalHasAccess = Object.keys(revision.afterConfig.adapterConfig).some((key) => key.startsWith("access."));
  }

  let before = await readConfiguration();
  for (let attempt = 0; attempt < 3; attempt++) {
    if (!sourceMatches(before)) throw new PlanError("The agent's provider or model changed. Refresh the router before switching.");
    const bindings = accessBindings(before.adapterConfig);
    const useRollback = !!restoreRevisionId && !historicalHasAccess && !Object.keys(bindings).length;
    let carried: Json = {};
    if (!useRollback && before.adapterType !== patch.adapterType) {
      if (earlier === undefined) {
        const revisions = await retryTransient(() => request<Revision[]>("GET", "/config-revisions"));
        if (!Array.isArray(revisions)) throw new PlanError("Paperclip did not return the agent's configuration history. The switch could lose its CLI settings.");
        earlier = lastSettings(revisions, patch.adapterType);
      }
      carried = carriedSettings(patch.adapterType, before.adapterConfig, earlier);
    }
    // Never report success when the stored permissions are looser than the ones requested.
    // With engine "cli", Claude skips permission prompts unless the setting is explicitly false.
    // The default ACP engine ignores this setting and uses permissionMode instead.
    const limitsKept = (config: AgentConfiguration) => CODEX_BYPASS.every((key) => carried[key] !== false || config.adapterConfig[key] !== true) &&
      (patch.adapterType !== "claude_local" || carried.dangerouslySkipPermissions !== false || config.adapterConfig.dangerouslySkipPermissions === false);
    let saved: AgentConfiguration | null;
    try {
      saved = useRollback
        ? await request<AgentConfiguration | null>("POST", `/config-revisions/${restoreRevisionId}/rollback`, {})
        : await request<AgentConfiguration | null>("PATCH", "", {
            adapterType: patch.adapterType,
            adapterConfig: { ...carried, ...patch.adapterConfig, ...bindings },
            expectedConfigurationRevision: before.configurationRevision,
          });
    } catch (error) {
      const conflict = (error as { status?: number } | null)?.status === 409;
      if (!conflict && !isTransientRequestError(error)) throw error;
      const current = await readConfiguration().catch(() => { throw unverified(); });
      // A transport failure can arrive after commit. Check the result before retrying the write.
      if (!conflict && targetMatches(current) && limitsKept(current) && sameBindings(savedBindings(current), bindings)) return;
      if (attempt === 2 || !sourceMatches(current) || (!conflict && current.configurationRevision !== before.configurationRevision)) {
        if (conflict) throw error;
        throw unverified();
      }
      before = current;
      continue;
    }

    const matches = (config: AgentConfiguration) => targetMatches(config) && limitsKept(config) &&
      sameBindings(savedBindings(config), bindings);
    const after = await readConfiguration().catch((error) => {
      if (isTransientRequestError(error) && isConfiguration(saved) && matches(saved)) return saved;
      throw unverified();
    });
    if (matches(after)) return;

    // Repair only omissions in the exact revision our PATCH committed. An edit or
    // revocation by another actor changes the revision and takes precedence.
    const actual = savedBindings(after);
    if (useRollback || !isConfiguration(saved) || saved.configurationRevision !== after.configurationRevision ||
        !targetMatches(after) || Object.entries(actual).some(([path, ref]) => JSON.stringify(bindings[path]) !== JSON.stringify(ref))) {
      throw unverified();
    }
    try {
      await request("PATCH", "", { adapterConfig: bindings, expectedConfigurationRevision: after.configurationRevision });
    } catch (error) {
      if (!isTransientRequestError(error) && (error as { status?: number } | null)?.status !== 409) throw unverified();
    }
    const repaired = await readConfiguration().catch(() => { throw unverified(); });
    if (matches(repaired)) return;
    throw unverified();
  }
  throw unverified();
}
