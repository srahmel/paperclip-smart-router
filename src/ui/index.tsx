import { useHostContext, useHostLocation, useHostNavigation, usePluginAction, usePluginData, usePluginToast } from "@paperclipai/plugin-sdk/ui";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { listSecrets, pluginSettings, savePluginSettings, adapterList, adapterModels, loginSignal, testEnvironment, latestRevisionId, resumeTask, stopRun, switchAdapter } from "./api.ts";
import type { AdapterSource } from "../core/adapter-transition.ts";
import { isLocalCli, loginCheckReliable, parseAdapterList, parseLoginSignal, summarizeEnvironmentTest, type AdapterInfo, type CliTestSummary, type LoginSignal } from "../core/cli.ts";
import { setField, setProviderField, toMinutes, toSeconds, toggleListItem } from "../core/form.ts";
import { CAPABILITIES } from "../core/types.ts";
import { hasPreference, moveItem, setAgentOverride, setDefaultChain, setTaskRules, type AgentOverride, type TaskRuleInput } from "../core/priority.ts";
import { detectable, modelRows, moveUp, parseModelListing, toggleModel, withProviderModels } from "../core/models.ts";
import styles from "./ui.css";


type Provider = {
  id: string;
  displayName: string;
  adapterType: string;
  subscriptionProfile: string;
  authType: string;
  sharedAdapter: boolean;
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
  fallbacks: Array<{ providerId: string; eligible: boolean; reasons: string[] }>;
  targets: Array<{ providerId: string; model: string; reason: string | null }>;
  recommendation: { kind: "failover" | "restore"; providerId: string; model: string | null; reason: string } | null;
  hold: string | null;
  lastSwitch: { at: string; fromProviderId: string | null; toProviderId: string; toModel: string | null; kind: string; automatic: boolean } | null;
  lastFailedIssueId: string | null;
};
type Overview = {
  mode: "observe" | "assist" | "auto";
  autoSwitch: { ready: boolean; detail: string };
  maintenanceError: string | null;
  lastMaintenance: string | null;
  version: string;
  generatedAt: string;
  providers: Provider[];
  agents: AgentRow[];
  budget: { enabled: boolean; dailyLimitUsd: number; monthlyLimitUsd: number; spentTodayUsd: number; spentMonthUsd: number };
};
type RoutingEvent = { id: string; at: string; type: string; summary: string; providerId: string | null };
type RecoveryStatus = {
  issueId: string; identifier: string; agent: string; state: string; owner: string; nextStep: string;
  adapterType: string | null; model: string | null;
  sourceAt: string; processStartedAt: string | null; progressAt: string | null;
  runId: string; evidence?: { action: string; at: string } | null;
  scheduledAt: string | null; secondsToStart: number | null; nextStartAt: string | null; nextProgressAt: string | null;
};
type RunningRun = {
  runId: string; agentId: string; startedAt: string | null; adapterType: string | null;
  issueId: string | null; identifier: string | null; title: string | null; canRestart: boolean; externalAction: boolean;
};
type LedgerEntry = { scopeKey: string; key: string; kind: string; summary: string; status: string; issueId: string | null; updatedAt: string; reference: string | null };
type Plan = {
  toProviderId: string;
  fromProviderId: string | null;
  toModel: string;
  fromModel: string | null;
  patch: { adapterType: string; adapterConfig: Record<string, unknown> };
  source: AdapterSource;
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
  const { companyId, companyPrefix } = useHostContext();
  const { pathname } = useHostLocation();
  // Dashboard widgets can receive a company ID without its prefix in the host context.
  const prefix = companyPrefix ?? /^\/([a-z0-9_-]+)\/dashboard(?:\/|$)/i.exec(pathname)?.[1];
  const navigation = useHostNavigation();
  const { data, error, refresh } = usePluginData<Overview>("overview", companyId ? { companyId } : undefined);
  useEffect(() => {
    const timer = setInterval(() => refresh(), 60_000);
    return () => clearInterval(timer);
  }, [refresh]);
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
      {data.maintenanceError ? <p className="sr-error" role="alert">Routing check failed. {data.maintenanceError}</p>
        : <div className="sr-muted">{pending ? `${pending} agent(s) have a routing recommendation.` : "No routing action needed."}</div>}
      {prefix && <a {...navigation.linkProps(`/${prefix}/company/settings/instance/plugins/srahmel.smart-router`)} className="sr-muted">Open Smart Router settings</a>}
    </div>
  );
}

export function RouterPage() {
  const { companyId } = useHostContext();
  const [tab, setTab] = useState<"providers" | "agents" | "recovery" | "activity" | "ledger" | "settings">("agents");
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
    ["recovery", "Recovery"],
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
            {data ? `v${data.version} · ${MODE_LABEL[data.mode]} · Last successful check: ${fmt(data.lastMaintenance)}` : "Loading…"}
          </div>
        </div>
        <button className="sr-btn" onClick={refreshAll}>Refresh</button>
      </div>
      {overview.error && <div className="sr-error">{overview.error.message}</div>}
      {data?.maintenanceError && <p className="sr-error" role="alert">Scheduled routing check failed. {data.maintenanceError}</p>}
      <div className="sr-tabs" role="tablist">
        {tabs.map(([id, text]) => (
          <button key={id} role="tab" className="sr-tab" aria-selected={tab === id} onClick={() => setTab(id)}>{text}</button>
        ))}
      </div>
      {tab === "agents" && data && <Agents companyId={companyId} data={data} onChanged={refreshAll} />}
      {tab === "providers" && data && <Providers data={data} onChanged={refreshAll} />}
      {tab === "recovery" && <Recovery companyId={companyId} />}
      {tab === "activity" && <Activity events={events.data ?? []} />}
      {tab === "ledger" && <Ledger entries={ledger.data ?? []} onChanged={refreshAll} />}
      {tab === "settings" && <Settings agents={data?.agents ?? []} onChanged={refreshAll} />}
    </div>
  );
}

/** Lets a person move agents to a model, after showing which running work it affects. */
function SwitchDialog({ companyId, data, initial, onClose, onChanged }: { companyId: string; data: Overview; initial: string[]; onClose: () => void; onChanged: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const navigation = useHostNavigation();
  const planSwitch = usePluginAction("plan-switch");
  const recordSwitch = usePluginAction("record-switch");
  const running = usePluginData<RunningRun[]>("running-runs", { companyId });
  const [picked, setPicked] = useState<string[]>(initial);
  const [value, setValue] = useState("");
  const [stop, setStop] = useState(false);
  const [stopIds, setStopIds] = useState<string[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [results, setResults] = useState<Array<{ name: string; ok: boolean; text: string }> | null>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);
  // Runs start and end while the dialog is open, so keep the list current until the person confirms.
  const refreshRunning = useRef(running.refresh);
  refreshRunning.current = running.refresh;
  const polling = busy === null && results === null;
  useEffect(() => {
    if (!polling) return;
    const timer = setInterval(() => refreshRunning.current(), 4_000);
    return () => clearInterval(timer);
  }, [polling]);

  const agents = data.agents.filter((a) => picked.includes(a.agentId));
  const [providerId, model] = value ? [value.slice(0, value.indexOf("|")), value.slice(value.indexOf("|") + 1)] : ["", ""];
  const reasonFor = (a: AgentRow, p: string, m: string) => {
    const option = a.targets.find((t) => t.providerId === p && t.model === m);
    return option ? option.reason : "not available";
  };
  const optionReason = (p: string, m: string) => {
    const reasons = agents.map((a) => reasonFor(a, p, m));
    return reasons.length && reasons.every(Boolean) ? reasons[0] : null;
  };
  const movable = value ? agents.filter((a) => !reasonFor(a, providerId, model)) : [];
  const skipped = value ? agents.filter((a) => reasonFor(a, providerId, model)) : [];
  const affected = (running.data ?? []).filter((r) => (value ? movable : agents).some((a) => a.agentId === r.agentId));
  // "Stop" covers only the runs that were listed when it was chosen, never one that appeared since.
  const affectedIds = affected.map((r) => r.runId).join(",");
  useEffect(() => {
    if (stop && affected.some((r) => !stopIds.includes(r.runId))) setStop(false);
  }, [affectedIds, stop]);
  const unsafe = affected.some((r) => r.externalAction);
  const stopping = stop && !unsafe && affected.length > 0;
  const agentName = (id: string) => data.agents.find((a) => a.agentId === id)?.name ?? id;
  const providerName = data.providers.find((p) => p.id === providerId)?.displayName ?? providerId;

  async function move(agent: AgentRow): Promise<string> {
    const request = { agentId: agent.agentId, kind: "manual", targetProviderId: providerId, targetModel: model };
    // Check the target before any run is stopped.
    let plan = (await planSwitch(request)) as Plan;
    const stopped: RunningRun[] = [];
    let failure: unknown = null;
    try {
      if (stopping) {
        for (const run of affected.filter((r) => r.agentId === agent.agentId)) {
          await stopRun(run.runId);
          stopped.push(run);
        }
        if (stopped.length) plan = (await planSwitch(request)) as Plan;
      }
      const restoreRevisionId = await latestRevisionId(agent.agentId).catch(() => null);
      await switchAdapter(plan.source, plan.patch, null);
      await recordSwitch({
        agentId: agent.agentId, kind: "manual",
        fromProviderId: plan.fromProviderId, toProviderId: plan.toProviderId, fromModel: plan.fromModel, toModel: plan.toModel,
        restoreRevisionId, appliedRevisionId: await latestRevisionId(agent.agentId).catch(() => null),
        reason: "chosen by hand",
      });
    } catch (err) {
      failure = err;
    }
    // Resume stopped tasks even when the switch failed, so no work is left behind.
    const notes: string[] = [];
    for (const run of stopped) {
      const task = run.identifier ?? run.title ?? "the stopped run";
      if (!run.canRestart || !run.issueId) notes.push(`${task} was stopped and not restarted`);
      else {
        try {
          await resumeTask(run.issueId, run.runId);
          notes.push(`${task} restarted`);
        } catch (err) {
          notes.push(`${task} was stopped but could not be restarted (${err instanceof Error ? err.message : "error"}); use Retry on the task`);
        }
      }
    }
    if (failure) throw new Error([failure instanceof Error ? failure.message : "Switch failed", ...notes].join(". "));
    const open = affected.filter((r) => r.agentId === agent.agentId).length - stopped.length;
    if (open > 0) notes.push("the running task finishes on the old model first");
    return [`now uses ${providerName} · ${plan.toModel}`, ...notes].join("; ");
  }

  async function confirm() {
    const done: Array<{ name: string; ok: boolean; text: string }> = [];
    for (const agent of movable) {
      setBusy(agent.name);
      try {
        done.push({ name: agent.name, ok: true, text: await move(agent) });
      } catch (err) {
        done.push({ name: agent.name, ok: false, text: err instanceof Error ? err.message : "Switch failed" });
      }
    }
    setBusy(null);
    setResults(done);
    onChanged();
  }

  return (
    <dialog ref={ref} className="sr-dialog" aria-labelledby="sr-switch-title" onCancel={(e) => { if (busy) e.preventDefault(); }} onClose={onClose}>
      <div className="sr-settings">
        <h2 id="sr-switch-title">{results ? "Result" : "Switch model"}</h2>
        {results ? (
          <ul className="sr-plain">
            {results.map((r) => <li key={r.name} className={r.ok ? "" : "sr-error"}><strong>{r.name}</strong> {r.ok ? r.text : `was not switched: ${r.text}`}</li>)}
          </ul>
        ) : <>
          <fieldset className="sr-plain" disabled={busy !== null}>
            <legend className="sr-label">Agents</legend>
            <div className="sr-chips">
              <button type="button" className="sr-btn" onClick={() => setPicked(picked.length === data.agents.length ? [] : data.agents.map((a) => a.agentId))}>{picked.length === data.agents.length ? "None" : "All"}</button>
              {data.agents.map((a) => (
                <label key={a.agentId} className="sr-chip" title={a.model ?? a.adapterType}>
                  <input type="checkbox" checked={picked.includes(a.agentId)} onChange={(e) => setPicked(toggleListItem(picked, a.agentId, e.target.checked))} />{a.name}
                </label>
              ))}
            </div>
          </fieldset>
          <label className="sr-field">
            <span className="sr-label">New model</span>
            <select value={value} disabled={busy !== null || !agents.length} onChange={(e) => setValue(e.target.value)}>
              <option value="">Choose a model…</option>
              {data.providers.filter((p) => p.enabled && !p.paid && p.models.length).map((p) => (
                <optgroup key={p.id} label={p.displayName}>
                  {p.models.map((m) => {
                    const reason = optionReason(p.id, m);
                    return <option key={m} value={`${p.id}|${m}`} disabled={Boolean(reason)}>{m}{reason ? ` (${reason.slice(0, 70)})` : ""}</option>;
                  })}
                </optgroup>
              ))}
            </select>
          </label>
          {skipped.length > 0 && (
            <div className="sr-muted">Not switched:
              <ul className="sr-plain">{skipped.map((a) => <li key={a.agentId}>{a.name}: {reasonFor(a, providerId, model)}</li>)}</ul>
            </div>
          )}
          <div>
            <div className="sr-label">Running now</div>
            {running.error ? <p className="sr-error" role="alert">Running tasks could not be loaded. {running.error.message}</p>
              : !running.data ? <p className="sr-muted">Loading…</p>
              : !affected.length ? <p className="sr-muted">No running tasks are affected.</p>
              : <ul className="sr-plain sr-running">
                  {affected.map((r) => (
                    <li key={r.runId}>
                      <strong>{agentName(r.agentId)}</strong>{" "}
                      {r.issueId && r.identifier ? <a {...navigation.linkProps(`/issues/${r.issueId}`)}>{r.identifier} · {r.title}</a> : r.title ?? "Run without a task"}
                      <div className="sr-muted">
                        since {fmt(r.startedAt)}{r.adapterType ? ` on ${r.adapterType}` : ""}
                        {r.externalAction ? " · external action in progress" : stopping && !r.canRestart ? " · will not restart by itself" : ""}
                      </div>
                    </li>
                  ))}
                </ul>}
          </div>
          {affected.length > 0 && (
            <div className="sr-choices" role="radiogroup" aria-label="Running tasks">
              <label className={`sr-choice ${stopping ? "" : "sr-choice-on"}`}>
                <input type="radio" name="sr-running" checked={!stopping} disabled={busy !== null} onChange={() => setStop(false)} />
                <span><strong>Let them finish</strong><span className="sr-muted">They end on the old model. The next run uses the new one.</span></span>
              </label>
              <label className={`sr-choice ${stopping ? "sr-choice-on" : ""}`}>
                <input type="radio" name="sr-running" checked={stopping} disabled={busy !== null || unsafe} onChange={() => { setStopIds(affected.map((r) => r.runId)); setStop(true); }} />
                <span><strong>Stop and continue on the new model</strong><span className="sr-muted">{unsafe ? "Not possible while an external action is in progress." : "Unsaved work can be lost. Check the list first: a deployment, email or other external action may be cut off halfway, and only actions the agent recorded are detected here."}</span></span>
              </label>
            </div>
          )}
          <p className="sr-muted">The router keeps your choice. It moves an agent away only when the new model hits a limit, and back afterwards.</p>
        </>}
        <div className="sr-actions sr-dialog-actions">
          {busy && <span className="sr-muted" role="status">Switching {busy}…{stopping ? " Stopping a task can take a few minutes. Keep this page open." : ""}</span>}
          <button type="button" className="sr-btn" disabled={busy !== null} onClick={() => ref.current?.close()}>{results ? "Close" : "Cancel"}</button>
          {!results && (
            <button type="button" className="sr-btn sr-btn-primary" disabled={busy !== null || !movable.length || !running.data} onClick={confirm}>
              {stopping ? `Stop ${affected.length} and switch ${movable.length}` : `Switch ${movable.length} agent${movable.length === 1 ? "" : "s"}`}
            </button>
          )}
        </div>
      </div>
    </dialog>
  );
}

function Agents({ companyId, data, onChanged }: { companyId: string; data: Overview; onChanged: () => void }) {
  const planSwitch = usePluginAction("plan-switch");
  const recordSwitch = usePluginAction("record-switch");
  const toast = usePluginToast();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [switching, setSwitching] = useState<string[] | null>(null);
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
      const restoreRevisionId = kind === "failover" ? await latestRevisionId(agent.agentId).catch(() => null) : null;
      await switchAdapter(plan.source, plan.patch, kind === "restore" ? plan.restoreRevisionId : null);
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
      const reminder = kind === "failover" && agent.lastFailedIssueId && data.mode === "assist"
        ? " Review the task and any external actions before retrying its failed run in Paperclip." : "";
      toast({ title: `${agent.name} now uses ${target(plan.toProviderId, plan.toModel)}.${reminder}`, tone: "success" });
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
      <div className="sr-row sr-toolbar">
        <p className="sr-muted">Choose a model yourself for one or more agents.</p>
        <button className="sr-btn sr-btn-primary" disabled={data.mode === "observe"} onClick={() => setSwitching(data.agents.map((a) => a.agentId))}>Switch all agents…</button>
      </div>
      {switching && <SwitchDialog companyId={companyId} data={data} initial={switching} onClose={() => setSwitching(null)} onChanged={onChanged} />}
      <div className="sr-table-wrap">
        <table>
          <thead>
            <tr><th>Agent</th><th>Provider</th><th>State</th><th>Other providers</th><th>Recommendation</th><th /></tr>
          </thead>
          <tbody>
            {data.agents.map((a) => (
              <tr key={a.agentId}>
                <td>{a.name}</td>
                <td>{providerName(a.currentProviderId)}<div className="sr-muted">{a.adapterType}{a.model ? ` · ${a.model}` : ""}</div></td>
                <td>
                  {a.activeRuns ? <span className="sr-pill sr-ok"><span className="sr-dot" />running</span> : a.currentBlocked ? <span className="sr-pill sr-bad"><span className="sr-dot" />{label(a.currentBlocked)}</span> : <span className="sr-muted">ready</span>}
                  {a.lastSwitch && <div className="sr-muted">last switch {fmt(a.lastSwitch.at)}{a.lastSwitch.automatic ? " (automatic)" : a.lastSwitch.kind === "manual" ? " (chosen by hand)" : ""}</div>}
                </td>
                <td>
                  {a.fallbacks.length ? (
                    <details>
                      <summary>{a.fallbacks.filter((option) => option.eligible).length} of {a.fallbacks.length} eligible</summary>
                      <ul>
                        {a.fallbacks.map((option) => <li key={option.providerId}>
                          {providerName(option.providerId)} <span className="sr-muted">{option.reasons.map((reason) => label(reason)).join(", ") || "eligible"}</span>
                        </li>)}
                      </ul>
                    </details>
                  ) : <span className="sr-muted">None configured</span>}
                </td>
                <td>
                  {a.recommendation ? <>{a.recommendation.kind === "restore" ? "Restore" : "Switch to"} <strong>{target(a.recommendation.providerId, a.recommendation.model)}</strong><div className="sr-muted">{a.recommendation.reason}</div></> : <span className="sr-muted">—</span>}
                  {a.hold && <div className="sr-muted">On hold: {a.hold}</div>}
                </td>
                <td><div className="sr-actions">
                  <button className="sr-btn" disabled={data.mode === "observe" || busy !== null} onClick={() => setSwitching([a.agentId])}>Change model…</button>
                  {a.recommendation && (
                    <button
                      className="sr-btn sr-btn-primary"
                      disabled={data.mode === "observe" || busy !== null || a.activeRuns > 0 || Boolean(a.hold)}
                      onClick={() => apply(a, a.recommendation!.kind, a.recommendation!.providerId, a.recommendation!.model)}
                    >
                      {busy === a.agentId ? "Applying…" : a.recommendation.kind === "restore" ? "Restore" : "Switch"}
                    </button>
                  )}
                </div></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function Providers({ data, onChanged }: { data: Overview; onChanged: () => void }) {
  const reset = usePluginAction("reset-provider");
  const cli = useCliChecks(data.providers, onChanged);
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
  const yesNo = (v: boolean | null) => (v === null ? "unknown" : v ? "yes" : "no");
  const others = (cli.adapters ?? []).filter((a) => !data.providers.some((p) => p.adapterType === a.type) && !a.disabled);

  return (
    <section className="sr-settings">
      {(error || cli.error) && <p className="sr-error" role="alert">{error ?? cli.error}</p>}
      <div className="sr-row">
        <p className="sr-muted">Live state of each CLI. To turn one on or off, or change its models, use the Settings tab.</p>
        <button className="sr-btn" onClick={cli.check}>Check logins again</button>
      </div>
      <div className="sr-table-wrap">
        <table>
          <thead>
            <tr><th>CLI</th><th>Status</th><th>Login</th><th>Limit</th><th>Last failure</th><th /></tr>
          </thead>
          <tbody>
            {data.providers.map((p) => {
              const info = cli.adapters?.find((a) => a.type === p.adapterType);
              const loginApplies = p.authType === "cli_subscription" && !p.sharedAdapter;
              const signal = cli.logins[p.adapterType];
              const test = cli.tests[p.adapterType];
              return (
                <tr key={p.id}>
                  <td>
                    <strong>{p.displayName}</strong>
                    <div className="sr-muted">{p.adapterType}{info ? ` · ${info.modelsCount} models in Paperclip` : cli.adapters && !info && p.adapterType !== "http" ? " · not available in Paperclip" : ""}</div>
                  </td>
                  <td><Status provider={p} />{p.lastSuccessAt && <div className="sr-muted">Last accepted run {fmt(p.lastSuccessAt)}</div>}</td>
                  <td>
                    {!loginApplies ? <span className="sr-muted">—</span>
                      : !signal ? "…"
                      : !loginCheckReliable(p.adapterType) && signal !== "present" ? <span className="sr-muted" title="Agent runs use the Claude CLI login of this computer's user. Paperclip's quick check cannot see it; Full test and real runs can.">checked by agent runs</span>
                      : <span className={signal === "absent" ? "sr-error" : ""}>{({ present: "signed in", absent: "not signed in", unknown: "unknown" } as const)[signal]}</span>}
                    {test === "running" && <div className="sr-muted">testing…</div>}
                    {test && test !== "running" && ("error" in test
                      ? <div className="sr-error">{test.error}</div>
                      : <div className="sr-muted">test: installed {yesNo(test.installed)}, signed in {yesNo(test.signedIn)}, replied {test.replied === null ? "not tested" : yesNo(test.replied)}{test.usageLimited ? ", usage limit reached" : ""}{test.notes.map((n, i) => <div key={i}>{n}</div>)}</div>)}
                  </td>
                  <td className="sr-nowrap">
                    {p.resetAt ? `until ${fmt(p.resetAt)}` : p.cooldownUntil ? `skipped until ${fmt(p.cooldownUntil)}` : p.quota === "exhausted" ? "exhausted" : "—"}
                    {p.cooldownUntil && !p.resetAt && p.cooldownSource === "configured_default" && <div className="sr-muted">reset time unknown</div>}
                  </td>
                  <td>{p.lastFailure ? <>{label(p.lastFailure.kind)}<div className="sr-muted">{fmt(p.lastFailure.at)}</div></> : "—"}</td>
                  <td>
                    <div className="sr-actions">
                      {loginApplies && info && !info.disabled && (
                        <button className="sr-btn" disabled={test === "running"} title="Sends one small request to the provider" onClick={() => cli.fullTest(p.adapterType)}>Full test</button>
                      )}
                      {(p.auth === "expired" || p.auth === "missing" || !p.eligible) && p.enabled && (
                        <button className="sr-btn" title="Use after signing in again or fixing the provider" onClick={() => run(() => reset({ providerId: p.id }))}>Mark fixed</button>
                      )}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="sr-muted">
        Limits and reset times come only from what the CLIs reported to Paperclip; the router sends no probe requests. The login check reads local state only. <strong>Full test</strong> sends one small request.
        {others.length > 0 && <> Also available in Paperclip, not used by the router: {others.map((a) => a.type).join(", ")}.</>}
        {" "}Paid API fallback: {data.budget.enabled ? `on, $${data.budget.spentTodayUsd.toFixed(2)} of $${data.budget.dailyLimitUsd} today` : "off"}.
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

function Recovery({ companyId }: { companyId: string }) {
  const navigation = useHostNavigation();
  const { data, error, refresh } = usePluginData<RecoveryStatus[]>("recovery-status", { companyId });
  useEffect(() => {
    const timer = setInterval(() => refresh(), 60_000);
    return () => clearInterval(timer);
  }, [refresh]);
  if (error) return <p role="alert" className="sr-error">Recovery status unavailable. {error.message}</p>;
  if (!data) return <p>Loading recovery status…</p>;
  if (!data.length) return <p>No provider interruptions recorded on tasks in the last seven days.</p>;
  return (
    <div className="sr-table-wrap">
      <table>
        <caption>Last seven days · Up to 30 recent tasks. Process output alone does not verify progress.</caption>
        <thead><tr><th>Task</th><th>Recovery</th><th>Execution evidence</th><th>Owner and next step</th></tr></thead>
        <tbody>
          {data.map((r) => (
            <tr key={r.issueId}>
              <td><a {...navigation.linkProps(`/issues/${r.issueId}`)}>{r.identifier ?? r.issueId}</a><div className="sr-muted">{r.agent}</div></td>
              <td>{r.state}<div className="sr-muted">Interruption {fmt(r.sourceAt)}</div></td>
              <td>
                {r.adapterType && <div>{r.adapterType}{r.model ? ` · ${r.model}` : ""}</div>}
                {r.scheduledAt && !r.processStartedAt && <div>Scheduled {fmt(r.scheduledAt)}</div>}
                {r.processStartedAt && <div>Process started {fmt(r.processStartedAt)}</div>}
                {r.progressAt && <div>Last output {fmt(r.progressAt)}</div>}
                {r.evidence && <div><strong>{label(r.evidence.action.replace(/^issue\./, ""))}</strong> {fmt(r.evidence.at)}</div>}
                <div className="sr-muted" title={r.runId}>Run {r.runId.slice(0, 8)}</div>
                {r.secondsToStart === null ? <div className="sr-muted">No successor process observed</div>
                  : <div className="sr-muted">First process after interruption {fmt(r.nextStartAt)} ({r.secondsToStart} s)
                    {r.nextProgressAt && <div>Output {fmt(r.nextProgressAt)}</div>}</div>}
              </td>
              <td><strong>{r.owner}</strong><div>{r.nextStep}</div></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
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

const MODE_OPTIONS = [
  { value: "observe", title: "Observe only", text: "Detect limits and show recommendations. Nothing is switched." },
  { value: "assist", title: "Switch after confirmation", text: "Show the next CLI or model; a person clicks Switch." },
  { value: "auto", title: "Switch automatically", text: "Move idle agents to the next model or CLI and back again. Needs the Paperclip API key below." },
] as const;

const TIMING_FIELDS = [
  { key: "unknownResetCooldownSec", label: "Wait after a quota limit without a reset time", unit: "min" },
  { key: "rateLimitCooldownSec", label: "Wait after a rate limit", unit: "min" },
  { key: "unavailableCooldownSec", label: "Wait after a provider outage", unit: "min" },
  { key: "modelUnavailableCooldownSec", label: "Wait after a model is unavailable", unit: "min" },
  { key: "minSwitchIntervalSec", label: "Minimum time before moving an agent back", unit: "min" },
  { key: "restoreAfterUnknownResetSec", label: "Wait before moving back when no reset time was reported", unit: "min" },
  { key: "maxSwitchesPerAgentPerHour", label: "Maximum switches per agent per hour", unit: "count" },
  { key: "circuitBreakerFailures", label: "Failures before a provider is paused", unit: "count" },
  { key: "circuitBreakerWindowSec", label: "…counted within", unit: "min" },
] as const;

const BUDGET_FIELDS = [
  { key: "dailyLimitUsd", label: "Daily limit", unit: "USD" },
  { key: "monthlyLimitUsd", label: "Monthly limit", unit: "USD" },
  { key: "perAgentDailyLimitUsd", label: "Per agent per day", unit: "USD" },
  { key: "perTaskLimitUsd", label: "Per task", unit: "USD" },
  { key: "warnPercent", label: "Warn at", unit: "%" },
] as const;

type FormConfig = {
  mode?: string;
  defaultRequires?: string[];
  providers?: Array<ConfigProvider & { capabilities?: string[]; modelFailover?: boolean; paid?: boolean }>;
  failover?: Record<string, number>;
  paidApi?: Record<string, number | boolean>;
};

function Section({ title, description, children }: { title: string; description?: ReactNode; children: ReactNode }) {
  return (
    <section className="sr-section">
      <div className="sr-section-head">
        <h2>{title}</h2>
        {description && <p className="sr-muted">{description}</p>}
      </div>
      {children}
    </section>
  );
}

function Settings({ agents, onChanged }: { agents: AgentRow[]; onChanged: () => void }) {
  const config = usePluginData<unknown>("config");
  const save = usePluginAction("save-config");
  const [text, setText] = useState<string | null>(null);
  const [savedText, setSavedText] = useState<string | null>(null);
  const [message, setMessage] = useState<{ error: boolean; text: string } | null>(null);
  useEffect(() => {
    if (config.data && text === null) {
      const initial = JSON.stringify(config.data, null, 2);
      setText(initial);
      setSavedText(initial);
    }
  }, [config.data, text]);
  const submit = async () => {
    setMessage(null);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text ?? "");
    } catch {
      setMessage({ error: true, text: "The advanced JSON is not valid. Fix it or discard the changes." });
      return;
    }
    try {
      const saved = await save({ config: parsed });
      const next = JSON.stringify(saved, null, 2);
      setText(next);
      setSavedText(next);
      setMessage({ error: false, text: "Saved." });
      config.refresh();
      onChanged();
    } catch (err) {
      setMessage({ error: true, text: err instanceof Error ? err.message : "Save failed" });
    }
  };
  const edit = (fn: (t: string) => string) => {
    if (text === null) return;
    try {
      setText(fn(text));
      setMessage(null);
    } catch (err) {
      setMessage({ error: true, text: err instanceof Error ? err.message : "Could not apply the change." });
    }
  };

  let form: FormConfig | null = null;
  try {
    form = text ? (JSON.parse(text) as FormConfig) : null;
  } catch {
    form = null;
  }
  const dirty = text !== null && text !== savedText;
  const providers = form?.providers ?? [];
  const requires = form?.defaultRequires ?? [];

  return (
    <div className="sr-settings">
      {text !== null && !form && <p className="sr-error">The advanced JSON below is not valid, so the form is hidden. Fix it or discard the changes.</p>}

      {form && (
        <Section title="Switching mode">
          <div className="sr-choices" role="radiogroup" aria-label="Switching mode">
            {MODE_OPTIONS.map((m) => (
              <label key={m.value} className={`sr-choice${form!.mode === m.value ? " sr-choice-on" : ""}`}>
                <input type="radio" name="sr-mode" checked={form!.mode === m.value} onChange={() => edit((t) => setField(t, ["mode"], m.value))} />
                <span><strong>{m.title}</strong><span className="sr-muted">{m.text}</span></span>
              </label>
            ))}
          </div>
        </Section>
      )}

      <ApiKeySettings />

      {text !== null && form && <PriorityEditor text={text} onChange={setText} agents={agents} />}

      {form && (
        <Section title="CLIs" description="Which CLIs the router may use, and what each one can do. A fallback must offer every capability ticked under “Every fallback needs”.">
          <div className="sr-field">
            <span className="sr-label">Every fallback needs</span>
            <div className="sr-chips">
              {CAPABILITIES.map((c) => (
                <label key={c} className="sr-chip">
                  <input type="checkbox" checked={requires.includes(c)} onChange={(e) => edit((t) => setField(t, ["defaultRequires"], toggleListItem(requires, c, e.target.checked)))} />
                  {label(c)}
                </label>
              ))}
            </div>
          </div>
          <div className="sr-list">
            {providers.map((p) => (
              <div key={p.id} className="sr-list-row">
                <div className="sr-list-main">
                  <strong>{p.displayName ?? p.id}</strong>
                  <span className="sr-muted">{p.adapterType}{p.paid ? " · paid" : ""}</span>
                </div>
                <div className="sr-list-controls">
                  <label className="sr-switch"><input type="checkbox" checked={p.enabled !== false} onChange={(e) => edit((t) => setProviderField(t, p.id, "enabled", e.target.checked))} /> Enabled</label>
                  {!p.paid && <label className="sr-switch"><input type="checkbox" checked={p.modelFailover !== false} onChange={(e) => edit((t) => setProviderField(t, p.id, "modelFailover", e.target.checked))} /> Try its other models first</label>}
                </div>
                <div className="sr-chips">
                  {CAPABILITIES.map((c) => (
                    <label key={c} className="sr-chip">
                      <input type="checkbox" checked={(p.capabilities ?? []).includes(c)} onChange={(e) => edit((t) => setProviderField(t, p.id, "capabilities", toggleListItem(p.capabilities ?? [], c, e.target.checked)))} />
                      {label(c)}
                    </label>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </Section>
      )}

      {text !== null && form && <ModelDetector text={text} onChange={setText} />}

      {form && (
        <Section title="Timing and limits" description="How long a limited CLI or model is skipped, and how often an agent may be moved.">
          <div className="sr-grid">
            {TIMING_FIELDS.map((f) => {
              const raw = form!.failover?.[f.key];
              const shown = f.unit === "min" ? toMinutes(raw) : (raw ?? 0);
              return (
                <label key={f.key} className="sr-field">
                  <span className="sr-label">{f.label}</span>
                  <span className="sr-input-unit">
                    <input type="number" min={0} step={f.unit === "min" ? 1 : 1} value={shown} onChange={(e) => {
                      const n = Number(e.target.value);
                      if (!Number.isFinite(n)) return;
                      edit((t) => setField(t, ["failover", f.key], f.unit === "min" ? toSeconds(n) : Math.max(0, Math.round(n))));
                    }} />
                    <span className="sr-muted">{f.unit === "min" ? "minutes" : ""}</span>
                  </span>
                </label>
              );
            })}
          </div>
        </Section>
      )}

      {form && (
        <Section title="Paid API fallback" description="Off by default. When on, paid API use stops at these limits.">
          <label className="sr-switch"><input type="checkbox" checked={form.paidApi?.enabled === true} onChange={(e) => edit((t) => setField(t, ["paidApi", "enabled"], e.target.checked))} /> Allow paid API fallback</label>
          {form.paidApi?.enabled === true && (
            <div className="sr-grid">
              {BUDGET_FIELDS.map((f) => (
                <label key={f.key} className="sr-field">
                  <span className="sr-label">{f.label}</span>
                  <span className="sr-input-unit">
                    <input type="number" min={0} step="any" value={Number(form!.paidApi?.[f.key] ?? 0)} onChange={(e) => {
                      const n = Number(e.target.value);
                      if (Number.isFinite(n)) edit((t) => setField(t, ["paidApi", f.key], Math.max(0, n)));
                    }} />
                    <span className="sr-muted">{f.unit}</span>
                  </span>
                </label>
              ))}
            </div>
          )}
        </Section>
      )}

      <details className="sr-section sr-advanced">
        <summary><h2>Advanced: edit as JSON</h2></summary>
        <p className="sr-muted">
          The full configuration, including fields the form does not show. Provider overlays may only set model and effort-style keys; permission, sandbox, command and environment keys are rejected.
        </p>
        <textarea aria-label="Smart Router configuration" value={text ?? ""} onChange={(e) => setText(e.target.value)} spellCheck={false} />
      </details>

      <div className="sr-savebar">
        <span className={message?.error ? "sr-error" : "sr-muted"} role="status">{message?.text ?? (dirty ? "Unsaved changes" : "All changes saved")}</span>
        <div className="sr-actions">
          <button className="sr-btn" disabled={!dirty} onClick={() => { setText(savedText); setMessage(null); }}>Discard changes</button>
          <button className="sr-btn sr-btn-primary" onClick={submit} disabled={!dirty}>Save configuration</button>
        </div>
      </div>
    </div>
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
        Tick the models the router may use, in fallback order. Paperclip lists what each CLI supports, not what your subscription includes.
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
function useCliChecks(providers: Provider[], onChanged: () => void) {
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
      for (const type of routerTypes) await recordLogin({ adapterType: type, signal: next[type] });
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
        await recordLogin({ adapterType: type, signal: summary.signedIn ? "present" : "absent", source: "full_test" });
        onChanged();
      }
    } catch (err) {
      setTests((t) => ({ ...t, [type]: { error: err instanceof Error ? err.message : "Test failed" } }));
    }
  }

  return { adapters, logins, tests, error, check, fullTest };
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
      <p className="sr-muted">Drag or use the arrows to set the order. Untick a CLI to leave it out.</p>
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
    <Section title="Paperclip API key" description="Needed only for automatic switching.">
      <div className="sr-grid">
        <label className="sr-field">
          <span className="sr-label">Secret with the key</span>
          <select value={secretId} onChange={(e) => setSecretId(e.target.value)} disabled={!secrets}>
            <option value="">None (switching stays manual)</option>
            {(secrets ?? []).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            {secretId && secrets && !secrets.some((s) => s.id === secretId) && <option value={secretId}>Unknown or deleted secret</option>}
          </select>
        </label>
        <label className="sr-field">
          <span className="sr-label">Paperclip API address</span>
          <input value={apiBase} onChange={(e) => setApiBase(e.target.value)} spellCheck={false} />
        </label>
      </div>
      <div className="sr-row">
        <details className="sr-help">
          <summary>Which key is needed?</summary>
          <p className="sr-muted">A <strong>Paperclip board API key</strong>, not a provider key such as OpenAI or Anthropic. Create one with <code>node scripts/enable-auto-switch.mjs</code> (Windows: <code>scripts/enable-auto-switch.ps1</code>); it stores the key as a secret and selects it here.</p>
          <p className="sr-muted">The address is this Paperclip on the same machine, normally <code>http://127.0.0.1:3100</code>, even when you open Paperclip through another address.</p>
        </details>
        <button className="sr-btn sr-btn-primary" onClick={save} disabled={!changed}>Save key</button>
      </div>
      {message && <p className={message.error ? "sr-error" : "sr-muted"} role="status">{message.text}</p>}
    </Section>
  );
}

