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

/** Preserve the same agent's API-only grants in Paperclip's revision-checked configuration write. */
export async function applyAdapterTransition(
  request: Request,
  source: AdapterSource,
  patch: SwitchPlan["patch"],
  restoreRevisionId: string | null,
): Promise<void> {
  assertSafePatch(patch);
  const readConfiguration = async () => {
    const config = await request<AgentConfiguration | null>("GET", "/configuration");
    if (!config || config.id !== source.id || config.companyId !== source.companyId ||
        !isRecord(config.adapterConfig) || typeof config.configurationRevision !== "string" ||
        !REVISION.test(config.configurationRevision)) {
      throw new PlanError("Paperclip did not return the agent's current configuration revision.");
    }
    return config;
  };

  const before = await readConfiguration();
  if (before.adapterType !== source.adapterType || modelOf(before) !== source.model) {
    throw new PlanError("The agent's provider or model changed. Refresh the router before switching.");
  }
  const bindings = accessBindings(before.adapterConfig);
  let useRollback = false;
  if (restoreRevisionId) {
    if (!UUID.test(restoreRevisionId)) throw new PlanError("Invalid revision id.");
    const revision = await request<{ afterConfig?: { adapterConfig?: unknown } } | null>("GET", `/config-revisions/${restoreRevisionId}`);
    if (!isRecord(revision?.afterConfig?.adapterConfig)) {
      throw new PlanError("Paperclip did not return the configuration to restore.");
    }
    // The historical rollback endpoint has no revision precondition. When either
    // configuration has API access, restore via the guarded provider patch using
    // today's grants, so a historical snapshot cannot reintroduce a removed grant.
    useRollback = !Object.keys(bindings).length &&
      !Object.keys(revision.afterConfig.adapterConfig).some((key) => key.startsWith("access."));
  }

  if (useRollback) {
    await request("POST", `/config-revisions/${restoreRevisionId}/rollback`, {});
  } else {
    await request("PATCH", "", {
      adapterType: patch.adapterType,
      adapterConfig: { ...patch.adapterConfig, ...bindings },
      expectedConfigurationRevision: before.configurationRevision,
    });
  }

  try {
    const after = await readConfiguration();
    const targetMatches = useRollback || (after.adapterType === patch.adapterType && modelOf(after) === modelOf(patch));
    if (targetMatches && JSON.stringify(accessBindings(after.adapterConfig)) === JSON.stringify(bindings)) return;
  } catch {
    // Saving succeeded, but a failed read cannot establish which grants remain.
  }
  throw new AdapterVerificationError("Paperclip did not confirm the provider switch with the agent's original API-only secret bindings. Check the agent configuration before retrying.");
}
