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
  if (restoreRevisionId) {
    if (!UUID.test(restoreRevisionId)) throw new PlanError("Invalid revision id.");
    const revision = await retryTransient(() => request<{ afterConfig?: { adapterConfig?: unknown } } | null>("GET", `/config-revisions/${restoreRevisionId}`));
    if (!isRecord(revision?.afterConfig?.adapterConfig)) {
      throw new PlanError("Paperclip did not return the configuration to restore.");
    }
    historicalHasAccess = Object.keys(revision.afterConfig.adapterConfig).some((key) => key.startsWith("access."));
  }

  let before = await readConfiguration();
  for (let attempt = 0; attempt < 3; attempt++) {
    if (!sourceMatches(before)) throw new PlanError("The agent's provider or model changed. Refresh the router before switching.");
    const bindings = accessBindings(before.adapterConfig);
    const useRollback = !!restoreRevisionId && !historicalHasAccess && !Object.keys(bindings).length;
    let saved: AgentConfiguration | null;
    try {
      saved = useRollback
        ? await request<AgentConfiguration | null>("POST", `/config-revisions/${restoreRevisionId}/rollback`, {})
        : await request<AgentConfiguration | null>("PATCH", "", {
            adapterType: patch.adapterType,
            adapterConfig: { ...patch.adapterConfig, ...bindings },
            expectedConfigurationRevision: before.configurationRevision,
          });
    } catch (error) {
      const conflict = (error as { status?: number } | null)?.status === 409;
      if (!conflict && !isTransientRequestError(error)) throw error;
      const current = await readConfiguration().catch(() => { throw unverified(); });
      // A transport failure can arrive after commit. Check the result before retrying the write.
      if (!conflict && targetMatches(current) && sameBindings(savedBindings(current), bindings)) return;
      if (attempt === 2 || !sourceMatches(current) || (!conflict && current.configurationRevision !== before.configurationRevision)) {
        if (conflict) throw error;
        throw unverified();
      }
      before = current;
      continue;
    }

    const matches = (config: AgentConfiguration) => (useRollback || targetMatches(config)) &&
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
