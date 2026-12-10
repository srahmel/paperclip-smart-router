import { useHostContext, useHostNavigation, usePluginAction, usePluginData, usePluginToast } from "@paperclipai/plugin-sdk/ui";
import { useEffect, useState } from "react";
import { listSecrets, pluginSettings, savePluginSettings, adapterList, adapterModels, loginSignal, testEnvironment, configurationRevision, latestRevisionId, patchAdapter, rollback, wake } from "./api.ts";
import { isLocalCli, trustedLoginSignal, parseAdapterList, parseLoginSignal, summarizeEnvironmentTest, type AdapterInfo, type CliTestSummary, type LoginSignal } from "../core/cli.ts";
import { hasPreference, moveItem, setAgentOverride, setDefaultChain, setTaskRules, type AgentOverride, type TaskRuleInput } from "../core/priority.ts";
import { detectable, modelRows, moveUp, parseModelListing, toggleModel, withProviderModels } from "../core/models.ts";
import styles from "./ui.css";


type Provider = {
  id: string;
  displayName: string;
  adapterType: string;
  subscriptionProfile: string;
  enabled: boolean;
  paid: boolean;
  eligible: boolean;
  blockedReason: string | null;
  health: string;
  quota: string;
  auth: string;
  resetAt: string | null;
  cooldownUntil: string | null;
  cooldownSource: string | null;
  lastSuccessAt: string | null;
  lastFailure: { kind: string; at: string; message: string } | null;
  capabilities: string[];
  models: string[];
};
type AgentRow = {
  agentId: string;
  name: string;
  adapterType: string;
  model: string | null;
  currentProviderId: string | null;
  currentBlocked: string | null;
  activeRuns: number;
  recommendation: { kind: "failover" | "restore"; providerId: string; model: string | null; reason: string } | null;
  hold: string | null;
  lastSwitch: { at: string; fromProviderId: string | null; toProviderId: string; toModel: string | null; kind: string; automatic: boolean } | null;
  lastFailedIssueId: string | null;
};
type Overview = {
  mode: "observe" | "assist" | "auto";
  autoSwitch: { ready: boolean; detail: string };
  generatedAt: string;
  providers: Provider[];
  agents: AgentRow[];
  budget: { enabled: boolean; dailyLimitUsd: number; monthlyLimitUsd: number; spentTodayUsd: number; spentMonthUsd: number };
};
type RoutingEvent = { id: string; at: string; type: string; summary: string; providerId: string | null };
type LedgerEntry = { scopeKey: string; key: string; kind: string; summary: string; status: string; issueId: string | null; updatedAt: string; reference: string | null };
type Plan = {
  toProviderId: string;
  fromProviderId: string | null;
  toModel: string;
  fromModel: string | null;
  patch: { adapterType: string; adapterConfig: Record<string, unknown> };
  warnings: string[];
  kind: "failover" | "restore";
  restoreRevisionId: string | null;
};

const MODE_LABEL = { observe: "observe only", assist: "switch after confirmation", auto: "automatic switching" } as const;
const fmt = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : "—");
const label = (s: string | null) => (s ? s.replaceAll("_", " ") : "—");

function Status({ provider }: { provider: Provider }) {
  const tone = !provider.enabled ? "" : provider.eligible ? (provider.health === "degraded" ? "sr-warn" : "sr-ok") : "sr-bad";
  const text = !provider.enabled ? "disabled" : provider.eligible ? (provider.health === "unknown" ? "eligible" : provider.health) : label(provider.blockedReason);
  return <span className={`sr-pill ${tone}`}><span className="sr-dot" aria-hidden="true" />{text}</span>;
}

export function RouterWidget() {
  const { companyId } = useHostContext();
  const navigation = useHostNavigation();
  const { data, error } = usePluginData<Overview>("overview", companyId ? { companyId } : undefined);
  if (!companyId) return null;
  if (error) return <div className="sr-error">Smart Router status unavailable.</div>;
  if (!data) return <div className="sr-muted">Loading provider status…</div>;
  const pending = data.agents.filter((a) => a.recommendation).length;
  return (
    <div className="sr-widget">
      <style>{styles}</style>
      {data.providers.filter((p) => p.enabled).map((p) => (
        <div className="sr-widget-row" key={p.id}>
          <span>{p.displayName}</span>
          <Status provider={p} />
        </div>
      ))}
      <div className="sr-muted">{pending ? `${pending} agent(s) have a routing recommendation.` : "No routing action needed."}</div>
      <a {...navigation.linkProps("/company/settings/instance/plugins/srahmel.smart-router")} className="sr-muted">Open Smart Router settings</a>
    </div>
  );
}

export function RouterPage() {
  const { companyId } = useHostContext();
  const [tab, setTab] = useState<"providers" | "agents" | "activity" | "ledger" | "settings">("agents");
  const params = companyId ? { companyId } : undefined;
  const overview = usePluginData<Overview>("overview", params);
  const events = usePluginData<RoutingEvent[]>("events", params);
  const ledger = usePluginData<LedgerEntry[]>("ledger", params);
  const refreshAll = () => {
    overview.refresh();
    events.refresh();
    ledger.refresh();
  };
  useEffect(() => {
    const t = setInterval(refreshAll, 30_000);
    return () => clearInterval(t);
  });
  if (!companyId) return <div className="sr"><style>{styles}</style>Select a company.</div>;
  const data = overview.data;
  const tabs = [
    ["agents", "Agents"],
    ["providers", "Providers"],
    ["activity", "Activity"],
    ["ledger", "Action ledger"],
    ["settings", "Settings"],
  ] as const;
  return (
    <div className="sr">
      <style>{styles}</style>
      <div className="sr-head">
        <div>
          <h1>Smart Router</h1>
          <div className="sr-muted">
            {data ? `Mode: ${MODE_LABEL[data.mode]} · updated ${fmt(data.generatedAt)}` : "Loading…"}
          </div>
        </div>
        <button className="sr-btn" onClick={refreshAll}>Refresh</button>
      </div>
      {overview.error && <div className="sr-error">{overview.error.message}</div>}
      <div className="sr-tabs" role="tablist">
        {tabs.map(([id, text]) => (
          <button key={id} role="tab" className="sr-tab" aria-selected={tab === id} onClick={() => setTab(id)}>{text}</button>
        ))}
      </div>
      {tab === "agents" && data && <Agents data={data} onChanged={refreshAll} />}
      {tab === "providers" && data && <Providers data={data} onChanged={refreshAll} />}
      {tab === "activity" && <Activity events={events.data ?? []} />}
      {tab === "ledger" && <Ledger entries={ledger.data ?? []} onChanged={refreshAll} />}
      {tab === "settings" && <Settings agents={data?.agents ?? []} onChanged={refreshAll} />}
    </div>
  );
}

function Agents({ data, onChanged }: { data: Overview; onChanged: () => void }) {
  const planSwitch = usePluginAction("plan-switch");
  const recordSwitch = usePluginAction("record-switch");
  const toast = usePluginToast();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const providerName = (id: string | null) => data.providers.find((p) => p.id === id)?.displayName ?? id ?? "unknown";

  const target = (providerId: string | null, model: string | null) => `${providerName(providerId)}${model ? ` · ${model}` : ""}`;

  async function apply(agent: AgentRow, kind: "failover" | "restore", targetProviderId: string, targetModel: string | null) {
    setError(null);
    setBusy(agent.agentId);
    try {
      const plan = (await planSwitch({ agentId: agent.agentId, kind, targetProviderId, targetModel })) as Plan;
      const lines = [
        `${kind === "restore" ? "Restore" : "Switch"} ${agent.name} from ${target(plan.fromProviderId, plan.fromModel)} to ${target(plan.toProviderId, plan.toModel)}?`,
        "",
        `Adapter: ${plan.patch.adapterType}, model: ${String(plan.patch.adapterConfig.model ?? "unchanged")}`,
        ...plan.warnings,
        "",
        "Permissions, instructions, budgets and connector grants are not changed. Paperclip records this as an agent configuration revision.",
      ];
      if (!window.confirm(lines.join("\n"))) return;
      let restoreRevisionId: string | null = null;
      if (kind === "restore" && plan.restoreRevisionId) {
        // Exact restore of the configuration that existed before the failover.
        await rollback(agent.agentId, plan.restoreRevisionId);
      } else {
        restoreRevisionId = kind === "failover" ? await latestRevisionId(agent.agentId).catch(() => null) : null;
        await patchAdapter(agent.agentId, plan.patch, await configurationRevision(agent.agentId));
      }
      const appliedRevisionId = await latestRevisionId(agent.agentId).catch(() => null);
      await recordSwitch({
        agentId: agent.agentId,
        fromProviderId: plan.fromProviderId,
        toProviderId: plan.toProviderId,
        fromModel: plan.fromModel,
        toModel: plan.toModel,
        kind,
        restoreRevisionId,
        appliedRevisionId,
        reason: agent.recommendation?.reason ?? "operator decision",
      });
      if (kind === "failover" && agent.lastFailedIssueId && window.confirm("Wake the agent now so it continues its interrupted task on the new provider?")) {
        await wake(agent.agentId, "Smart Router: continue after provider switch");
      }
      toast({ title: `${agent.name} now uses ${target(plan.toProviderId, plan.toModel)}`, tone: "success" });
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Switch failed");
    } finally {
      setBusy(null);
    }
  }

  return (
    <section>
      {data.mode === "observe" && <p className="sr-notice">Observe mode: recommendations are shown but switching is disabled. Change the mode in Settings.</p>}
      {data.mode === "auto" && (
        <p className={data.autoSwitch.ready ? "sr-notice" : "sr-error"}>
          Automatic switching is on: when a model or CLI reaches a limit, idle agents move to the next model, then the next CLI, and return once the limit resets.
          {data.autoSwitch.ready ? "" : ` Status: ${data.autoSwitch.detail}`}
        </p>
      )}
      {error && <p className="sr-error" role="alert">{error}</p>}
      <div className="sr-table-wrap">
        <table>
          <thead>
            <tr><th>Agent</th><th>Provider</th><th>State</th><th>Recommendation</th><th /></tr>
          </thead>
          <tbody>
            {data.agents.map((a) => (
              <tr key={a.agentId}>
                <td>{a.name}</td>
                <td>{providerName(a.currentProviderId)}<div className="sr-muted">{a.adapterType}{a.model ? ` · ${a.model}` : ""}</div></td>
                <td>
                  {a.activeRuns ? <span className="sr-pill sr-ok"><span className="sr-dot" />running</span> : a.currentBlocked ? <span className="sr-pill sr-bad"><span className="sr-dot" />{label(a.currentBlocked)}</span> : <span className="sr-muted">ready</span>}
                  {a.lastSwitch && <div className="sr-muted">last switch {fmt(a.lastSwitch.at)}{a.lastSwitch.automatic ? " (automatic)" : ""}</div>}
                </td>
                <td>
                  {a.recommendation ? <>{a.recommendation.kind === "restore" ? "Restore" : "Switch to"} <strong>{target(a.recommendation.providerId, a.recommendation.model)}</strong><div className="sr-muted">{a.recommendation.reason}</div></> : <span className="sr-muted">—</span>}
                  {a.hold && <div className="sr-muted">On hold: {a.hold}</div>}
                </td>
                <td>
                  {a.recommendation && (
                    <button
                      className="sr-btn sr-btn-primary"
                      disabled={data.mode === "observe" || busy !== null || a.activeRuns > 0 || Boolean(a.hold)}
                      onClick={() => apply(a, a.recommendation!.kind, a.recommendation!.providerId, a.recommendation!.model)}
                    >
                      {busy === a.agentId ? "Applying…" : a.recommendation.kind === "restore" ? "Restore" : "Switch"}
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function Providers({ data, onChanged }: { data: Overview; onChanged: () => void }) {
  const setEnabled = usePluginAction("set-provider-enabled");
  const reset = usePluginAction("reset-provider");
  const [error, setError] = useState<string | null>(null);
  const run = async (fn: () => Promise<unknown>) => {
    setError(null);
    try {
      await fn();
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Request failed");
    }
  };
  return (
    <section>
      {error && <p className="sr-error" role="alert">{error}</p>}
      <div className="sr-table-wrap">
        <table>
          <thead>
            <tr><th>Provider</th><th>Status</th><th>Quota</th><th>Reset / cooldown</th><th>Last success</th><th>Last failure</th><th /></tr>
          </thead>
          <tbody>
            {data.providers.map((p) => (
              <tr key={p.id}>
                <td>{p.displayName}<div className="sr-muted">{p.adapterType} · {p.subscriptionProfile}{p.paid ? " · paid" : ""}</div><div className="sr-muted">{p.capabilities.join(", ")}</div></td>
                <td><Status provider={p} /><div className="sr-muted">auth: {p.auth}</div></td>
                <td>{label(p.quota)}</td>
                <td>
                  {p.resetAt ? `reset ${fmt(p.resetAt)}` : p.cooldownUntil ? "reset unknown" : "—"}
                  {p.cooldownUntil && <div className="sr-muted">eligible after {fmt(p.cooldownUntil)}{p.cooldownSource === "configured_default" ? " (configured cooldown)" : ""}</div>}
                </td>
                <td>{fmt(p.lastSuccessAt)}</td>
                <td>{p.lastFailure ? <>{label(p.lastFailure.kind)}<div className="sr-muted">{fmt(p.lastFailure.at)}</div></> : "—"}</td>
                <td>
                  <div className="sr-actions">
                    <button className="sr-btn" onClick={() => run(() => setEnabled({ providerId: p.id, enabled: !p.enabled }))}>{p.enabled ? "Disable" : "Enable"}</button>
                    {(p.auth === "expired" || !p.eligible) && p.enabled && (
                      <button className="sr-btn" title="Use after signing in again or fixing the provider" onClick={() => run(() => reset({ providerId: p.id }))}>Mark fixed</button>
                    )}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <CliPanel providers={data.providers} onChanged={onChanged} />
      <p className="sr-muted">
        Quota and reset times come only from what the provider CLI reported to Paperclip. The router sends no probe requests, so unknown values stay unknown.
        Paid API fallback: {data.budget.enabled ? `enabled, $${data.budget.spentTodayUsd.toFixed(2)} of $${data.budget.dailyLimitUsd} today` : "disabled"}.
      </p>
    </section>
  );
}

function Activity({ events }: { events: RoutingEvent[] }) {
  if (!events.length) return <p className="sr-muted">No routing activity yet.</p>;
  return (
    <ul className="sr-events">
      {events.map((e) => (
        <li key={e.id}><span className="sr-muted">{fmt(e.at)} · {label(e.type)}</span><div>{e.summary}</div></li>
      ))}
    </ul>
  );
}

function Ledger({ entries, onChanged }: { entries: LedgerEntry[]; onChanged: () => void }) {
  const resolve = usePluginAction("ledger-resolve");
  const [error, setError] = useState<string | null>(null);
  if (!entries.length) return <p className="sr-muted">No external actions recorded. Agents record them with the action_ledger tools.</p>;
  const act = async (scopeKey: string, decision: "done" | "retry") => {
    setError(null);
    try {
      await resolve({ scopeKey, decision });
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Request failed");
    }
  };
  return (
    <section>
      {error && <p className="sr-error" role="alert">{error}</p>}
      <div className="sr-table-wrap">
        <table>
          <thead><tr><th>Action</th><th>Kind</th><th>Status</th><th>Updated</th><th /></tr></thead>
          <tbody>
            {entries.map((e) => (
              <tr key={e.scopeKey}>
                <td>{e.summary}<div className="sr-muted">{e.key}{e.reference ? ` · ${e.reference}` : ""}</div></td>
                <td>{label(e.kind)}</td>
                <td>{e.status === "ambiguous" ? <span className="sr-pill sr-bad"><span className="sr-dot" />needs reconciliation</span> : label(e.status)}</td>
                <td>{fmt(e.updatedAt)}</td>
                <td>
                  {e.status === "ambiguous" && (
                    <div className="sr-actions">
                      <button className="sr-btn" onClick={() => act(e.scopeKey, "done")}>It happened</button>
                      <button className="sr-btn" onClick={() => act(e.scopeKey, "retry")}>Safe to retry</button>
                    </div>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function Settings({ agents, onChanged }: { agents: AgentRow[]; onChanged: () => void }) {
  const config = usePluginData<unknown>("config");
  const save = usePluginAction("save-config");
  const [text, setText] = useState<string | null>(null);
  const [message, setMessage] = useState<{ error: boolean; text: string } | null>(null);
  useEffect(() => {
    if (config.data && text === null) setText(JSON.stringify(config.data, null, 2));
  }, [config.data, text]);
  const submit = async () => {
    setMessage(null);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text ?? "");
    } catch {
      setMessage({ error: true, text: "The configuration is not valid JSON." });
      return;
    }
    try {
      const saved = await save({ config: parsed });
      setText(JSON.stringify(saved, null, 2));
      setMessage({ error: false, text: "Saved." });
      config.refresh();
      onChanged();
    } catch (err) {
      setMessage({ error: true, text: err instanceof Error ? err.message : "Save failed" });
    }
  };
  return (
    <section>
      <p className="sr-muted">
        Versioned configuration (schemaVersion 1): providers, fallback chain, per-agent policies (keyed by agent id), task rules, failover timings and the paid-API budget.
        Set "mode" to "auto" for automatic switching (needs the Paperclip API key in the plugin settings), "assist" to confirm each switch, or "observe". Each provider lists its models in fallback order; "modelFailover": false skips model-level fallback. Provider overlays may only set model and effort-style keys; permission, sandbox, command and environment keys are rejected.
      </p>
      <ApiKeySettings />
      {text !== null && <PriorityEditor text={text} onChange={setText} agents={agents} />}
      {text !== null && <ModelDetector text={text} onChange={setText} />}
      <textarea aria-label="Smart Router configuration" value={text ?? ""} onChange={(e) => setText(e.target.value)} spellCheck={false} />
      <div className="sr-actions">
        <button className="sr-btn sr-btn-primary" onClick={submit} disabled={text === null}>Save configuration</button>
        <button className="sr-btn" onClick={() => setText(config.data ? JSON.stringify(config.data, null, 2) : null)}>Discard changes</button>
      </div>
      {message && <p className={message.error ? "sr-error" : "sr-muted"} role="status">{message.text}</p>}
    </section>
  );
}

type ConfigProvider = { id: string; displayName?: string; enabled?: boolean; adapterType: string; configIncludes?: string; paid?: boolean; models?: string[] };

/**
 * Reads the models Paperclip reports for each provider's adapter and lets the
 * operator choose which ones the router may use, in fallback order. Changes
 * go into the configuration editor below and take effect only when saved.
 */
function ModelDetector({ text, onChange }: { text: string; onChange: (text: string) => void }) {
  const { companyId } = useHostContext();
  const [detected, setDetected] = useState<Record<string, string[] | { error: string }> | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  let providers: ConfigProvider[] = [];
  let parseError: string | null = null;
  try {
    const parsed = JSON.parse(text) as { providers?: ConfigProvider[] };
    providers = Array.isArray(parsed.providers) ? parsed.providers : [];
  } catch {
    parseError = "Fix the JSON below to edit models here.";
  }

  async function detect() {
    if (!companyId) return;
    setBusy(true);
    setError(null);
    const out: Record<string, string[] | { error: string }> = {};
    for (const adapterType of [...new Set(providers.filter(detectable).map((p) => p.adapterType))]) {
      try {
        out[adapterType] = parseModelListing(await adapterModels(companyId, adapterType));
      } catch (err) {
        out[adapterType] = { error: err instanceof Error ? err.message : "not available" };
      }
    }
    setDetected(out);
    setBusy(false);
  }

  function update(providerId: string, models: string[]) {
    try {
      onChange(withProviderModels(text, providerId, models));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update the configuration.");
    }
  }

  return (
    <div className="sr-card">
      <div className="sr-actions">
        <strong>Models</strong>
        <button className="sr-btn" onClick={detect} disabled={busy || Boolean(parseError) || !companyId}>{busy ? "Detecting…" : "Detect models"}</button>
      </div>
      <p className="sr-muted">
        Paperclip reports the models each CLI supports, not which ones your subscription includes or how much quota is left.
        Tick the models the router may use; the order is the fallback order. Click <strong>Save configuration</strong> to apply.
      </p>
      {parseError && <p className="sr-error">{parseError}</p>}
      {error && <p className="sr-error" role="alert">{error}</p>}
      {detected && !parseError && providers.map((p) => {
        const configured = Array.isArray(p.models) ? p.models : [];
        if (!detectable(p)) {
          return <div key={p.id} className="sr-muted">{p.displayName ?? p.id}: models are not detected for this provider ({configured.join(", ") || "none configured"}).</div>;
        }
        const result = detected[p.adapterType];
        if (!result || !Array.isArray(result)) {
          return <div key={p.id} className="sr-error">{p.displayName ?? p.id}: {result && "error" in result ? result.error : "no result"}</div>;
        }
        return (
          <fieldset key={p.id} className="sr-models">
            <legend>{p.displayName ?? p.id} <span className="sr-muted">({p.adapterType})</span></legend>
            {modelRows(configured, result).map((row) => (
              <label key={row.model} className="sr-model">
                <input type="checkbox" checked={row.position !== null} onChange={() => update(p.id, toggleModel(configured, row.model))} />
                <span>{row.position !== null ? `${row.position + 1}. ` : ""}{row.model}</span>
                {!row.detected && <span className="sr-muted"> (not reported by Paperclip)</span>}
                {row.position !== null && row.position > 0 && (
                  <button className="sr-btn" aria-label={`Move ${row.model} up`} onClick={(e) => { e.preventDefault(); update(p.id, moveUp(configured, row.model)); }}>↑</button>
                )}
              </label>
            ))}
          </fieldset>
        );
      })}
    </div>
  );
}

/**
 * Which CLIs Paperclip supports here, whether each is signed in, and an
 * on-demand full test. The login check reads local state only; the full test
 * sends one small request and therefore runs only on click.
 */
function CliPanel({ providers, onChanged }: { providers: Provider[]; onChanged: () => void }) {
  const { companyId } = useHostContext();
  const recordLogin = usePluginAction("record-cli-login");
  const [adapters, setAdapters] = useState<AdapterInfo[] | null>(null);
  const [logins, setLogins] = useState<Record<string, LoginSignal>>({});
  const [tests, setTests] = useState<Record<string, CliTestSummary | { error: string } | "running">>({});
  const [error, setError] = useState<string | null>(null);
  const routerTypes = [...new Set(providers.filter((p) => !p.paid && p.adapterType !== "http").map((p) => p.adapterType))];

  async function check() {
    if (!companyId) return;
    setError(null);
    try {
      const list = parseAdapterList(await adapterList(companyId)).filter((a) => isLocalCli(a.type));
      setAdapters(list);
      const next: Record<string, LoginSignal> = {};
      for (const type of routerTypes) next[type] = parseLoginSignal(await loginSignal(companyId, type).catch(() => null));
      setLogins(next);
      // Feed the results to the router so a CLI without a login is not chosen as a fallback.
      for (const type of routerTypes) await recordLogin({ adapterType: type, signal: trustedLoginSignal(type, next[type]) });
      onChanged();
    } catch (err) {
      setError(`Check incomplete: ${err instanceof Error ? err.message : "request failed"}`);
    }
  }

  useEffect(() => {
    void check();
    // Runs once per visit; the checks are local reads only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [companyId]);

  async function fullTest(type: string) {
    if (!companyId) return;
    if (!window.confirm(`Run Paperclip's full test for ${type}? It sends one small request to the provider, which counts toward its usage.`)) return;
    setTests((t) => ({ ...t, [type]: "running" }));
    try {
      const summary = summarizeEnvironmentTest(await testEnvironment(companyId, type));
      setTests((t) => ({ ...t, [type]: summary }));
      if (summary.signedIn !== null) {
        await recordLogin({ adapterType: type, signal: summary.signedIn ? "present" : "absent" });
        onChanged();
      }
    } catch (err) {
      setTests((t) => ({ ...t, [type]: { error: err instanceof Error ? err.message : "Test failed" } }));
    }
  }

  const yesNo = (v: boolean | null) => (v === null ? "unknown" : v ? "yes" : "no");
  const loginText = { present: "signed in", absent: "not signed in", unknown: "unknown" } as const;
  const others = (adapters ?? []).filter((a) => !routerTypes.includes(a.type) && !a.disabled);

  return (
    <div className="sr-card">
      <div className="sr-actions">
        <strong>CLIs on this Paperclip</strong>
        <button className="sr-btn" onClick={check}>Check again</button>
      </div>
      {error && <p className="sr-error" role="alert">{error}</p>}
      <div className="sr-table-wrap">
        <table>
          <thead>
            <tr><th>CLI</th><th>In Paperclip</th><th>Login</th><th>Full test</th><th /></tr>
          </thead>
          <tbody>
            {routerTypes.map((type) => {
              const info = adapters?.find((a) => a.type === type);
              const test = tests[type];
              return (
                <tr key={type}>
                  <td>{type}<div className="sr-muted">{providers.filter((p) => p.adapterType === type).map((p) => p.displayName).join(", ")}</div></td>
                  <td>{!adapters ? "…" : !info ? "not available" : info.disabled ? "disabled" : `available · ${info.modelsCount} models`}</td>
                  <td>{!logins[type] ? "…" : trustedLoginSignal(type, logins[type]) === logins[type]
                    ? <span className={logins[type] === "absent" ? "sr-pill sr-bad" : ""}>{loginText[logins[type]]}</span>
                    : <span className="sr-muted">no login stored in Paperclip; CLI login on this host not checked (use Full test)</span>}</td>
                  <td>
                    {test === "running" ? "running…" : !test ? <span className="sr-muted">not run</span> : "error" in test ? <span className="sr-error">{test.error}</span> : (
                      <>
                        installed: {yesNo(test.installed)} · signed in: {yesNo(test.signedIn)} · replied: {yesNo(test.replied)}{test.usageLimited ? " · usage limit reached" : ""}
                        {test.notes.map((n, i) => <div key={i} className="sr-muted">{n}</div>)}
                      </>
                    )}
                  </td>
                  <td><button className="sr-btn" disabled={test === "running" || !info || info.disabled} onClick={() => fullTest(type)}>Full test</button></td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="sr-muted">
        The login check reads Paperclip's local login state and sends nothing to a provider ("unknown" means Paperclip has no quick check for that CLI).
        A CLI without a login is not used as a fallback until a login is found again or a run succeeds on it. <strong>Full test</strong> sends one small request.
      </p>
      {others.length > 0 && (
        <p className="sr-muted">
          Also supported by Paperclip, not used by the router: {others.map((a) => a.type).join(", ")}. Add one as a provider in Settings to use it as a fallback.
        </p>
      )}
    </div>
  );
}

type PriorityConfig = {
  defaultChain?: string[];
  providers?: ConfigProvider[];
  agentPolicies?: Record<string, { chain?: string[]; preferredProvider?: string; preferredModel?: string }>;
  taskRules?: Array<{ match: string; preferProviders?: string[] }>;
};

/**
 * An ordered pick list: ticked items in priority order (drag or use the
 * arrows), unticked items below. Used for the CLI order, agent overrides and
 * task rules.
 */
function OrderList({ all, selected, label, onChange }: { all: string[]; selected: string[]; label: (id: string) => string; onChange: (next: string[]) => void }) {
  const [dragging, setDragging] = useState<number | null>(null);
  const rest = all.filter((id) => !selected.includes(id));
  return (
    <ol className="sr-order">
      {selected.map((id, i) => (
        <li
          key={id}
          draggable
          className={dragging === i ? "sr-dragging" : ""}
          onDragStart={() => setDragging(i)}
          onDragEnd={() => setDragging(null)}
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => { e.preventDefault(); if (dragging !== null) onChange(moveItem(selected, dragging, i)); setDragging(null); }}
        >
          <span className="sr-grip" aria-hidden="true">⋮⋮</span>
          <input type="checkbox" checked aria-label={`Use ${label(id)}`} onChange={() => onChange(selected.filter((x) => x !== id))} />
          <span className="sr-order-name">{i + 1}. {label(id)}</span>
          <button className="sr-btn" aria-label={`Move ${label(id)} up`} disabled={i === 0} onClick={() => onChange(moveItem(selected, i, i - 1))}>↑</button>
          <button className="sr-btn" aria-label={`Move ${label(id)} down`} disabled={i === selected.length - 1} onClick={() => onChange(moveItem(selected, i, i + 1))}>↓</button>
        </li>
      ))}
      {rest.map((id) => (
        <li key={id} className="sr-order-off">
          <span className="sr-grip" aria-hidden="true" />
          <input type="checkbox" checked={false} aria-label={`Use ${label(id)}`} onChange={() => onChange([...selected, id])} />
          <span className="sr-order-name sr-muted">{label(id)}</span>
        </li>
      ))}
    </ol>
  );
}

/**
 * Edits the routing priorities: the default CLI order, per-agent overrides
 * (picked by name) and task rules. Changes go into the configuration editor
 * below and apply only when saved.
 */
function PriorityEditor({ text, onChange, agents }: { text: string; onChange: (text: string) => void; agents: AgentRow[] }) {
  const [error, setError] = useState<string | null>(null);
  const [newAgent, setNewAgent] = useState("");
  let config: PriorityConfig;
  try {
    config = JSON.parse(text) as PriorityConfig;
  } catch {
    return <div className="sr-card"><strong>Priorities</strong><p className="sr-error">Fix the JSON below to edit priorities here.</p></div>;
  }
  const providers = Array.isArray(config.providers) ? config.providers : [];
  const ids = providers.map((p) => p.id);
  const label = (id: string) => {
    const p = providers.find((x) => x.id === id);
    return p ? `${p.displayName ?? id}${p.enabled === false ? " (disabled)" : ""}` : id;
  };
  const chain = (Array.isArray(config.defaultChain) ? config.defaultChain : []).filter((id) => ids.includes(id));
  const policies = config.agentPolicies && typeof config.agentPolicies === "object" ? config.agentPolicies : {};
  const overrides = Object.entries(policies).filter(([, p]) => p.chain?.length || p.preferredProvider);
  const agentName = (id: string) => agents.find((a) => a.agentId === id)?.name ?? `Unknown agent ${id.slice(0, 8)}`;
  const rules: TaskRuleInput[] = (Array.isArray(config.taskRules) ? config.taskRules : []).filter(hasPreference).map((r) => ({ match: r.match, preferProviders: r.preferProviders ?? [] }));

  const apply = (fn: () => string) => {
    setError(null);
    try {
      onChange(fn());
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update the configuration.");
    }
  };
  const setOverride = (agentId: string, override: AgentOverride | null) => apply(() => setAgentOverride(text, agentId, override));
  const current = (agentId: string): AgentOverride => {
    const p = policies[agentId] ?? {};
    return { chain: p.chain, preferredProvider: p.preferredProvider, preferredModel: p.preferredModel };
  };

  return (
    <div className="sr-card">
      <strong>Priorities</strong>
      <p className="sr-muted">Drag or use the arrows to set the order; untick to leave a CLI out. Changes go into the configuration below. Click <strong>Save configuration</strong> to apply.</p>
      {error && <p className="sr-error" role="alert">{error}</p>}

      <h4 className="sr-h">CLI order for all agents</h4>
      <OrderList all={ids} selected={chain} label={label} onChange={(next) => apply(() => setDefaultChain(text, next))} />

      <h4 className="sr-h">Agent overrides</h4>
      <p className="sr-muted">An agent with an override uses its own CLI order instead of the one above. "Return to" is the CLI and model the agent moves back to once it is available again.</p>
      {overrides.length === 0 && <p className="sr-muted">No overrides.</p>}
      {overrides.map(([agentId]) => {
        const o = current(agentId);
        const preferred = providers.find((p) => p.id === o.preferredProvider);
        return (
          <fieldset key={agentId} className="sr-models">
            <legend>{agentName(agentId)}</legend>
            <OrderList all={ids} selected={o.chain ?? []} label={label} onChange={(next) => setOverride(agentId, { ...o, chain: next })} />
            <div className="sr-actions">
              <label>Return to{" "}
                <select value={o.preferredProvider ?? ""} onChange={(e) => setOverride(agentId, { ...o, preferredProvider: e.target.value || undefined, preferredModel: undefined })}>
                  <option value="">automatic (where it started)</option>
                  {ids.map((id) => <option key={id} value={id}>{label(id)}</option>)}
                </select>
              </label>
              {preferred && (
                <label>model{" "}
                  <select value={o.preferredModel ?? ""} onChange={(e) => setOverride(agentId, { ...o, preferredModel: e.target.value || undefined })}>
                    <option value="">first in list</option>
                    {(preferred.models ?? []).map((m) => <option key={m} value={m}>{m}</option>)}
                  </select>
                </label>
              )}
              <button className="sr-btn" onClick={() => setOverride(agentId, null)}>Remove override</button>
            </div>
          </fieldset>
        );
      })}
      <div className="sr-actions">
        <select aria-label="Agent for a new override" value={newAgent} onChange={(e) => setNewAgent(e.target.value)}>
          <option value="">Choose an agent…</option>
          {agents.filter((a) => !overrides.some(([id]) => id === a.agentId)).sort((a, b) => a.name.localeCompare(b.name)).map((a) => <option key={a.agentId} value={a.agentId}>{a.name}</option>)}
        </select>
        <button className="sr-btn" disabled={!newAgent} onClick={() => { setOverride(newAgent, { chain: chain.length ? chain : ids }); setNewAgent(""); }}>Add override</button>
      </div>

      <h4 className="sr-h">Task rules</h4>
      <p className="sr-muted">When a task's title or labels contain the keyword, the ticked CLIs are tried first, in this order.</p>
      {rules.map((rule, i) => (
        <fieldset key={i} className="sr-models">
          <legend>
            <input aria-label="Keyword" value={rule.match} placeholder="keyword" onChange={(e) => apply(() => setTaskRules(text, rules.map((r, j) => (j === i ? { ...r, match: e.target.value } : r))))} />
          </legend>
          <OrderList all={ids} selected={rule.preferProviders} label={label} onChange={(next) => apply(() => setTaskRules(text, rules.map((r, j) => (j === i ? { ...r, preferProviders: next } : r))))} />
          <button className="sr-btn" onClick={() => apply(() => setTaskRules(text, rules.filter((_, j) => j !== i)))}>Remove rule</button>
        </fieldset>
      ))}
      <button className="sr-btn" onClick={() => apply(() => setTaskRules(text, [...rules, { match: `keyword ${rules.length + 1}`, preferProviders: chain.slice(0, 1) }]))}>Add task rule</button>
    </div>
  );
}

type SecretMeta = { id: string; name: string; status?: string; deletedAt?: string | null; description?: string | null };

/**
 * The automatic-switching key binding. Paperclip shows a plugin's own page in
 * place of its generated settings form, so the router offers the same choice
 * here: which company secret holds the Paperclip board API key, and the API
 * address. Only secret names and ids are read; values never reach the page.
 */
function ApiKeySettings() {
  const { companyId } = useHostContext();
  const [secrets, setSecrets] = useState<SecretMeta[] | null>(null);
  const [secretId, setSecretId] = useState("");
  const [apiBase, setApiBase] = useState("http://127.0.0.1:3100");
  const [saved, setSaved] = useState<{ secretId: string; apiBase: string } | null>(null);
  const [message, setMessage] = useState<{ error: boolean; text: string } | null>(null);

  useEffect(() => {
    if (!companyId) return;
    void (async () => {
      try {
        const [list, settings] = await Promise.all([listSecrets(companyId), pluginSettings(companyId)]);
        const rows = (Array.isArray(list) ? list : ((list as { secrets?: unknown[] })?.secrets ?? [])) as SecretMeta[];
        setSecrets(rows.filter((s) => !s.deletedAt && (s.status ?? "active") === "active").sort((a, b) => a.name.localeCompare(b.name)));
        const cfg = ((settings as { configJson?: unknown })?.configJson ?? settings ?? {}) as { paperclipApiBase?: string; paperclipApiKey?: { secretId?: string } };
        const current = { secretId: cfg.paperclipApiKey?.secretId ?? "", apiBase: cfg.paperclipApiBase ?? "http://127.0.0.1:3100" };
        setSecretId(current.secretId);
        setApiBase(current.apiBase);
        setSaved(current);
      } catch (err) {
        setMessage({ error: true, text: err instanceof Error ? err.message : "Could not read the key settings." });
      }
    })();
  }, [companyId]);

  async function save() {
    if (!companyId) return;
    setMessage(null);
    try {
      await savePluginSettings(companyId, {
        paperclipApiBase: apiBase.trim(),
        ...(secretId ? { paperclipApiKey: { type: "secret_ref", secretId } } : {}),
      });
      setSaved({ secretId, apiBase: apiBase.trim() });
      setMessage({ error: false, text: "Saved. The router checks the key within a minute." });
    } catch (err) {
      setMessage({ error: true, text: err instanceof Error ? err.message : "Save failed (only instance admins can change this)." });
    }
  }

  const changed = saved !== null && (saved.secretId !== secretId || saved.apiBase !== apiBase.trim());
  return (
    <div className="sr-card">
      <strong>Paperclip API key for automatic switching</strong>
      <p className="sr-muted">
        Required for "auto" mode. Choose the secret that holds a <strong>Paperclip board API key</strong>, not a provider key such as OpenAI or Anthropic.
        Create one with <code>node scripts/enable-auto-switch.mjs</code> (Windows: <code>scripts/enable-auto-switch.ps1</code>); it stores the key and selects it here.
      </p>
      <div className="sr-actions">
        <label>Secret{" "}
          <select value={secretId} onChange={(e) => setSecretId(e.target.value)} disabled={!secrets}>
            <option value="">— none (switching stays manual) —</option>
            {(secrets ?? []).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            {secretId && secrets && !secrets.some((s) => s.id === secretId) && <option value={secretId}>Unknown or deleted secret</option>}
          </select>
        </label>
        <label>API address{" "}
          <input value={apiBase} onChange={(e) => setApiBase(e.target.value)} aria-label="Paperclip API address" spellCheck={false} />
        </label>
        <button className="sr-btn sr-btn-primary" onClick={save} disabled={!changed}>Save key settings</button>
      </div>
      <p className="sr-muted">The API address is this Paperclip on the same machine (normally http://127.0.0.1:3100), even when you open Paperclip through another address.</p>
      {message && <p className={message.error ? "sr-error" : "sr-muted"} role="status">{message.text}</p>}
    </div>
  );
}

