/**
 * Worker integration tests with the official Paperclip plugin test harness:
 * manifest capabilities, scheduled run processing, UI data/actions, agent tools and
 * fault isolation from the host.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import manifest from "../src/manifest.ts";
import plugin from "../src/worker.ts";
import { TERMINAL_RUNS, type RunResult } from "../src/run-feed.ts";
import { recoveryStatus, type RecoveryRow } from "../src/recovery.ts";
import { agentId, codexAgent, COMPANY } from "./helpers.ts";

const ISSUE = "22222222-2222-4222-8222-222222222222";
const USER = { actor: { type: "user" as const, userId: "user-1" }, companyId: COMPANY };

it("reports workspace, scheduled, process and progress evidence separately", () => {
  const row: RecoveryRow = { issueId: ISSUE, agentId: agentId(1), sourceRunId: "initial",
    sourceAt: "2026-12-16T10:00:00Z", runId: "successor", status: "failed", errorCode: "setup_failed",
    workspacePathFailure: true, providerWait: false, scheduledAt: null, processStartedAt: null, progressAt: null, nextStartAt: null };
  assert.equal(recoveryStatus(row, "blocked", null).state, "Windows workspace path too long");
  assert.equal(recoveryStatus(row, "blocked", null).secondsToStart, null);
  const waiting = { ...row, status: "scheduled_retry", errorCode: null, workspacePathFailure: false, providerWait: true };
  assert.equal(recoveryStatus(waiting, "in_progress", null).state, "Paperclip owns the scheduled retry");
  const running = { ...waiting, status: "running", providerWait: false,
    processStartedAt: "2026-12-16T10:00:13Z", nextStartAt: "2026-12-16T10:00:13Z" };
  assert.equal(recoveryStatus(running, "in_progress", null).state, "Continuation process started");
  const progressing = recoveryStatus({ ...running, progressAt: "2026-12-16T10:00:20Z" }, "in_progress", null);
  assert.equal(progressing.state, "Continuation producing output");
  assert.equal(progressing.secondsToStart, 13);
  assert.equal(recoveryStatus({ ...waiting, status: "failed", providerWait: false }, "todo", null, true).state, "Retry receipt missing");
});

async function setup() {
  const h = createTestHarness({ manifest });
  h.seed({
    companies: [{ id: COMPANY, name: "Test company" }] as never,
    agents: [
      { id: agentId(1), companyId: COMPANY, name: "Coder", status: "idle", adapterType: "codex_local", adapterConfig: { model: "gpt-6.2-sol", dangerouslyBypassApprovalsAndSandbox: false } },
      { id: agentId(2), companyId: COMPANY, name: "Writer", status: "idle", adapterType: "claude_local", adapterConfig: { model: "claude-sonnet-5-5" } },
    ] as never,
    issues: [{ id: ISSUE, companyId: COMPANY, title: "Send the quarterly report", status: "in_progress", assigneeAgentId: agentId(1) }] as never,
  });
  await plugin.definition.setup(h.ctx);
  const rows: RunResult[] = [];
  const query = h.ctx.db.query.bind(h.ctx.db);
  Object.assign(h.ctx.db, {
    query: async (sql: string, params: string[]) => {
      if (sql === TERMINAL_RUNS) {
        assert.equal(params[0], COMPANY);
        const seen = new Set(params[3].split(","));
        return rows.filter((row) => !seen.has(row.runId)).slice(0, 101);
      }
      if (sql.includes('retry_of_run_id AS "retryOfRunId"')) {
        const latest = [...rows].reverse().find((r) => r.issueId === params[1]);
        return latest ? [{ id: latest.runId, agentId: latest.agentId, status: latest.status,
          contextIssueId: latest.issueId, retryOfRunId: null }] : [];
      }
      return query(sql, params);
    },
  });
  const collect = async (...runs: Array<Partial<RunResult> & Pick<RunResult, "runId" | "agentId" | "status">>) => {
    rows.push(...runs.map((run) => ({ companyId: COMPANY, issueId: null, model: null, startedAt: new Date().toISOString(), ...run, finishedAt: new Date().toISOString() })));
    await h.runJob("maintenance");
  };
  return Object.assign(h, { collect, rows });
}

const failed = (runId: string, errorCode: string, error: string) => ({
  runId,
  agentId: agentId(1),
  status: "failed",
  invocationSource: "timer",
  triggerDetail: null,
  error,
  errorCode,
  issueId: ISSUE,
  startedAt: "2026-12-10T10:00:00.000Z",
  finishedAt: "2026-12-10T10:05:00.000Z",
});

describe("plugin worker", () => {
  it("declares only the capabilities it uses and never asks for agent management or outbound HTTP", () => {
    for (const forbidden of ["events.subscribe", "agents.managed", "agents.lifecycle.manage", "http.outbound", "ai.connections.route", "agents.invoke"]) {
      assert.equal(manifest.capabilities.includes(forbidden as never), false, forbidden);
    }
    // The API key for automatic switching is only ever read from Paperclip's secret store.
    assert.ok(manifest.capabilities.includes("secrets.read-ref"));
    const key = (manifest.instanceConfigSchema as { properties: Record<string, { format?: string }> }).properties.paperclipApiKey;
    assert.equal(key.format, "secret-ref");
    assert.deepEqual(manifest.database?.coreReadTables, ["heartbeat_runs"]);
  });

  it("turns a quota failure event into a recommendation, activity entry and audit row", async () => {
    const h = await setup();
    await h.collect(failed("run-1", "provider_quota", "Quota exceeded for this model"));
    const overview = await h.getData<{ agents: Array<{ agentId: string; recommendation: { providerId: string; model: string | null } | null }> }>("overview", { companyId: COMPANY });
    const rec = overview.agents.find((a) => a.agentId === agentId(1))?.recommendation;
    // Next model of the same CLI first.
    assert.deepEqual([rec?.providerId, rec?.model], ["codex", "gpt-5.6-sol"]);
    assert.ok(h.activity.some((a) => /Next target: codex \/ gpt-5\.6-sol\. Confirm the switch/.test(a.message)));
    assert.ok(h.dbExecutes.some((q) => /INSERT INTO .*routing_events/.test(q.sql)));
    assert.match(TERMINAL_RUNS, /FROM public\.heartbeat_runs/);
  });

  it("explains an ineligible fallback before the current provider fails", async () => {
    const h = await setup();
    const overview = await h.getData<{ agents: Array<{ agentId: string; fallbacks: Array<{ providerId: string; eligible: boolean; reasons: string[] }> }> }>("overview", { companyId: COMPANY });
    const coder = overview.agents.find((agent) => agent.agentId === agentId(1));
    assert.deepEqual(coder?.fallbacks, [
      { providerId: "claude", eligible: true, reasons: [] },
      { providerId: "gemini", eligible: false, reasons: [
        "missing capabilities: connector_tools",
        `connector_tools unverified for agent ${agentId(1)}: Gemini ACP assigned-gateway discovery, allowed read and denied-tool checks are required; the CLI engine drops runtimeMcp. No agent-scoped connector verification is available in this release.`,
      ] },
    ]);
  });

  it("plans a permission-neutral switch and records it for a board user only", async () => {
    const h = await setup();
    await h.collect(failed("run-1", "provider_quota", "usage limit"));
    const plan = await h.performAction<{ patch: { adapterType: string; adapterConfig: Record<string, unknown> }; toProviderId: string }>("plan-switch", { agentId: agentId(1), kind: "failover" }, USER);
    assert.equal(plan.toProviderId, "codex");
    assert.deepEqual(plan.patch, { adapterType: "codex_local", adapterConfig: { model: "gpt-5.6-sol" } });
    const explicit = await h.performAction<{ toProviderId: string; toModel: string }>("plan-switch", { agentId: agentId(1), kind: "failover", targetProviderId: "claude" }, USER);
    assert.deepEqual([explicit.toProviderId, explicit.toModel], ["claude", "claude-sonnet-5-5"]);
    await assert.rejects(h.performAction("plan-switch", { agentId: agentId(1), kind: "failover" }, { actor: { type: "agent", agentId: agentId(1) }, companyId: COMPANY }), /Board user access required/);
    await h.performAction("record-switch", { agentId: agentId(1), fromProviderId: "codex", toProviderId: "claude", kind: "failover", restoreRevisionId: null, reason: "quota" }, USER);
    const events = await h.getData<Array<{ type: string }>>("events", { companyId: COMPANY });
    assert.ok(events.some((e) => e.type === "switch_applied"));
  });

  it("lists running work with its task before a manual switch", async () => {
    const h = await setup();
    const row = { runId: "99999999-9999-4999-8999-999999999999", agentId: agentId(1), startedAt: "2026-12-10T10:00:00.000Z", adapterType: "codex_local", issueId: null };
    const query = h.ctx.db.query.bind(h.ctx.db);
    Object.assign(h.ctx.db, { query: (sql: string, params: unknown[]) => sql.includes("ORDER BY started_at") ? Promise.resolve([row]) : query(sql, params) });
    const runs = await h.getData<Array<Record<string, unknown>>>("running-runs", { companyId: COMPANY });
    assert.deepEqual(runs, [{ ...row, identifier: null, title: null, canRestart: false, externalAction: false }]);
    const plan = await h.performAction<{ kind: string; toModel: string }>("plan-switch", { agentId: agentId(1), kind: "manual", targetProviderId: "claude", targetModel: "claude-opus-5-5" }, USER);
    assert.deepEqual([plan.kind, plan.toModel], ["manual", "claude-opus-5-5"]);
  });

  it("rejects an invalid configuration with a clear message", async () => {
    const h = await setup();
    await assert.rejects(
      h.performAction("save-config", { config: { schemaVersion: 1, providers: [{ id: "x", authType: "local", adapterType: "codex_local", adapterConfig: { extraArgs: "--yolo" } }], defaultChain: ["x"] } }, USER),
      /not an allowed overlay key|permission-sensitive/,
    );
  });

  it("records external actions through agent tools and refuses foreign tasks", async () => {
    const h = await setup();
    const run = { agentId: agentId(1), runId: "run-1", companyId: COMPANY };
    const begin = await h.executeTool<{ data: { decision: string } }>("action_ledger_begin", { issueId: ISSUE, key: "send-report", kind: "email", summary: "Send report" }, run);
    assert.equal(begin.data.decision, "proceed");
    await h.executeTool("action_ledger_complete", { issueId: ISSUE, key: "send-report", outcome: "succeeded", reference: "msg-1" }, run);
    const again = await h.executeTool<{ data: { decision: string } }>("action_ledger_begin", { issueId: ISSUE, key: "send-report", kind: "email", summary: "Send report" }, { ...run, runId: "run-2" });
    assert.equal(again.data.decision, "already_completed");
    const foreign = await h.executeTool<{ error?: string }>("action_ledger_check", { issueId: ISSUE }, { ...run, agentId: agentId(2) });
    assert.match(foreign.error ?? "", /assigned to another agent/);
  });

  it("redacts maintenance failures and recovers on the next cycle", async () => {
    const h = await setup();
    const list = h.ctx.companies.list;
    h.ctx.companies.list = async () => { throw new Error("db down token=abc123secret"); };
    await assert.rejects(h.runJob("maintenance"), /db down token=\[REDACTED\]/);
    assert.equal((await plugin.definition.onHealth!()).status, "degraded");
    assert.ok(h.logs.every((l) => !JSON.stringify(l).includes("abc123secret")), "errors are redacted in logs");
    h.ctx.companies.list = list;
    await h.runJob("maintenance");
    assert.equal((await plugin.definition.onHealth!()).status, "ok");
  });

  describe("automatic mode", () => {
    const RUN = "33333333-3333-4333-8333-333333333333";
    const REV_BEFORE = "44444444-4444-4444-8444-444444444444";
    const CONFIG_REVISION = "a".repeat(64);
    const KEY = "pcp_board_test_only_value";

    async function autoSetup(withKey = true, discardAccess: false | true | "first" = false) {
      const h = await setup();
      const config = await h.getData<Record<string, unknown>>("config", {});
      await h.performAction("save-config", { config: { ...config, mode: "auto" } }, USER);
      if (withKey) h.setConfig({ paperclipApiBase: "http://127.0.0.1:3100", paperclipApiKey: { type: "secret_ref", secretId: "55555555-5555-4555-8555-555555555555" } });
      Object.assign(h.ctx.secrets, { resolve: async () => KEY });
      const calls: Array<{ method: string; url: string; auth: string | undefined; body: unknown }> = [];
      const revisionByAgent = new Map<string, string>();
      const original = globalThis.fetch;
      globalThis.fetch = (async (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
        const body = init.body ? JSON.parse(init.body) : null;
        calls.push({ method: init.method, url, auth: init.headers.Authorization, body });
        const json = (data: unknown) => ({ ok: true, status: 200, text: async () => JSON.stringify(data) });
        const id = new URL(url).pathname.split("/")[3];
        const revision = revisionByAgent.get(id) ?? CONFIG_REVISION;
        if (url.endsWith("/execution")) {
          const current = [...h.rows].reverse().find((row) => row.issueId === id);
          return json({ runId: current?.runId, agentId: current?.agentId, recoveryAction: null, execution: { phase: "failed" } });
        }
        if (url.endsWith("/configuration")) return json({ ...await h.ctx.agents.get(id, COMPANY), configurationRevision: revision });
        if (url.endsWith("/config-revisions")) return json([{ id: REV_BEFORE, createdAt: "2026-12-10T09:00:00.000Z" }]);
        if (url.endsWith("/wakeup")) return json({ id: "99999999-9999-4999-8999-999999999999", status: "queued", agentId: id, retryOfRunId: body.failedRunId });
        if (url.endsWith(`/companies/${COMPANY}/issues`)) return json({ id: "88888888-8888-4888-8888-888888888888", identifier: "TEST-2" });
        if (init.method === "PATCH") {
          const current = await h.ctx.agents.get(id, COMPANY);
          if (current) {
            assert.equal(body.expectedConfigurationRevision, revision);
            const adapterType = body.adapterType ?? current.adapterType;
            const adapterConfig = { ...(current.adapterType === adapterType ? current.adapterConfig : {}), ...body.adapterConfig };
            if (discardAccess === true || (discardAccess === "first" && !revisionByAgent.has(id))) delete adapterConfig["access.BILLING"];
            const updated = { ...current, adapterType, adapterConfig };
            const configurationRevision = (BigInt(`0x${revision}`) + 1n).toString(16);
            revisionByAgent.set(id, configurationRevision);
            h.seed({ agents: [updated] });
            return json({ ...updated, configurationRevision });
          }
        }
        return json({});
      }) as never;
      return { h, calls, restore: () => { globalThis.fetch = original; } };
    }

    it("exposes a persistent scope failure and clears it only after a full pass", async () => {
      const { h, calls, restore } = await autoSetup();
      const get = h.ctx.state.get.bind(h.ctx.state);
      let failures = 0;
      h.ctx.state.get = async (key) => {
        if (key.stateKey === "config") {
          failures++;
          throw new Error("Missing or unknown invocation scope");
        }
        return get(key);
      };
      try {
        await assert.rejects(h.runJob("maintenance"), /Missing or unknown invocation scope/);
        assert.equal(failures, 4);
        assert.equal(calls.length, 0);
        h.ctx.state.get = get;
        const status = () => h.getData<{ maintenanceError: string | null; lastMaintenance: string | null; mode: string }>("overview", { companyId: COMPANY });
        assert.match((await status()).maintenanceError!, /invocation scope/);
        assert.equal((await status()).mode, "auto");
        await h.runJob("maintenance");
        assert.equal((await status()).maintenanceError, null);
        assert.ok((await status()).lastMaintenance);
      } finally { restore(); }
    });

    it("warns about a stalled scheduler until a successful check", async () => {
      const h = await setup();
      const now = Date.now;
      try {
        await h.runJob("maintenance");
        const check = () => h.getData<{ maintenanceError: string | null }>("overview", { companyId: COMPANY });
        const later = now() + 181_000;
        Date.now = () => later;
        assert.match((await check()).maintenanceError!, /three minutes/);
        assert.equal((await plugin.definition.onHealth!()).status, "degraded");
      } finally { Date.now = now; }
      await h.runJob("maintenance");
      assert.equal((await plugin.definition.onHealth!()).status, "ok");
    });

    it("drains a backlog before switching, ignores duplicates and rejects foreign rows", async () => {
      const { h, calls, restore } = await autoSetup();
      try {
        const first = failed(RUN, "provider_quota", "Quota exceeded for this model");
        const rest = Array.from({ length: 100 }, (_, i) => ({ status: "succeeded", agentId: agentId(1), issueId: ISSUE, runId: `later-${i}` }));
        await assert.rejects(h.collect(first, ...rest), /backlog/);
        assert.equal(calls.length, 0);
        await h.runJob("maintenance");
        assert.ok(!calls.some((c) => c.method === "PATCH" || c.url.endsWith("/wakeup")));
        const events = await h.getData<{ type: string }[]>("events", { companyId: COMPANY });
        assert.equal(events.filter((e) => e.type === "provider_failure").length, 1);
        await assert.rejects(h.collect({ ...first, runId: "foreign", companyId: "another-company" }), /Invalid Paperclip run/);
      } finally { restore(); }
    });

    it("persists a lost audit acknowledgement without counting the same failure twice", async () => {
      const h = await setup();
      const execute = h.ctx.db.execute.bind(h.ctx.db);
      const ids: string[] = [];
      h.ctx.db.execute = async (sql, params) => {
        assert.match(sql, /ON CONFLICT \(id\) DO NOTHING/);
        ids.push(String(params?.[0]));
        if (ids.length === 1) throw new Error("audit unavailable");
        return execute(sql, params);
      };
      await assert.rejects(h.collect(failed(RUN, "provider_quota", "You've hit your usage limit")), /audit unavailable/);
      await h.runJob("maintenance");
      await h.runJob("maintenance");
      assert.equal(ids.length, 3);
      assert.equal(ids[0], ids[1]);
      const events = await h.getData<{ type: string }[]>("events", { companyId: COMPANY });
      assert.equal(events.filter((e) => e.type === "provider_failure").length, 1);
      assert.equal(events.filter((e) => e.type === "decision").length, 1);
    });

    it("audits provider waits without retrying a cancellation or inventing a reset", async () => {
      const { h, calls, restore } = await autoSetup();
      try {
        await h.collect({ ...failed(RUN, "provider_limit_wait", "held until the next check"), status: "cancelled" });
        const events = await h.getData<{ type: string; detail: { kind: string; resetKnown: boolean } }[]>("events", { companyId: COMPANY });
        const event = events.find((e) => e.type === "provider_failure")!;
        assert.equal(event.detail.kind, "provider_wait");
        assert.equal(event.detail.resetKnown, false);
        assert.ok(calls.every((c) => c.method === "GET"));
        assert.match(TERMINAL_RUNS, /providerLimitWait,resetReported/);
      } finally { restore(); }
    });

    it("audits a host wait without blocking the new connection when the waiting run has no model", async () => {
      const h = await setup();
      const sourceRunId = "44444444-4444-4444-8444-444444444444";
      await h.collect({ ...failed(RUN, "provider_limit_wait", "held by Paperclip"), agentId: agentId(2),
        status: "cancelled", model: null, sourceRunId, retryNotBefore: new Date(Date.now() + 3_600_000).toISOString() });
      const { providers } = await h.getData<{ providers: Array<{ id: string; eligible: boolean }> }>("overview", { companyId: COMPANY });
      assert.equal(providers.find((p) => p.id === "claude")?.eligible, true);
      const events = await h.getData<Array<{ type: string; providerId: string | null; detail: { sourceRunId: string; resetKnown: boolean } }>>("events", { companyId: COMPANY });
      const event = events.find((e) => e.type === "provider_failure")!;
      assert.equal(event.providerId, null);
      assert.equal(event.detail.sourceRunId, sourceRunId);
      assert.equal(event.detail.resetKnown, true);
    });

    it("cools down a single adapter 429 and lets a newer native attempt own the recovery", async () => {
      const { h, calls, restore } = await autoSetup();
      try {
        const rate = failed(RUN, "adapter_failed", "exceeded retry limit, last status: 429 Too Many Requests");
        await h.collect(rate, rate);
        assert.ok(calls.every((c) => c.method === "GET"));
        await h.collect({ ...rate, status: "succeeded", runId: "native-success", startedAt: new Date().toISOString() });
        await h.runJob("maintenance");
        assert.ok(calls.every((c) => c.method === "GET"));
        const events = await h.getData<{ type: string; detail: { kind: string } }[]>("events", { companyId: COMPANY });
        assert.equal(events.filter((e) => e.type === "provider_failure" && e.detail.kind === "rate_limited").length, 1);
      } finally { restore(); }
    });

    it("still checks access when a blocked task is waiting for recovery", async () => {
      const { h, calls, restore } = await authRecoverySetup(true);
      try {
        await h.ctx.issues.update(ISSUE, { status: "blocked" }, COMPANY);
        await h.collect(failed(RUN, "provider_quota", "Quota exceeded for this model"));
        calls.length = 0;
        await h.runJob("maintenance");
        assert.deepEqual(calls.map((c) => c.method), ["GET"]);
        const { autoSwitch } = await h.getData<{ autoSwitch: { detail: string } }>("overview", { companyId: COMPANY });
        assert.match(autoSwitch.detail, /API key works/);
        await h.runJob("maintenance");
        assert.equal(calls.length, 1);
      } finally { restore(); }
    });

    it("leaves a queued successor, blocked task, reassignment and private conversation alone", async () => {
      for (const change of ["queued", "blocked", "reassigned", "conversation", "retry", "missing-context", "earlier-scheduled", "host-hold", "completed-action"]) {
        const { h, calls, restore, latest } = await authRecoverySetup(true);
        try {
          if (change === "queued") Object.assign(latest, { id: "native", status: "queued" });
          if (change === "retry") Object.assign(latest, { retryOfRunId: "previous" });
          if (change === "missing-context") Object.assign(latest, { contextIssueId: null });
          if (change === "blocked") await h.ctx.issues.update(ISSUE, { status: "blocked" }, COMPANY);
          if (change === "reassigned") await h.ctx.issues.update(ISSUE, { assigneeAgentId: agentId(2) }, COMPANY);
          if (change === "conversation") h.seed({ issues: [{ ...await h.ctx.issues.get(ISSUE, COMPANY), conversationAgentId: agentId(1) }] as never });
          if (change === "earlier-scheduled") Object.assign(latest, { hasLiveRun: true });
          if (change === "host-hold") {
            const fetch = globalThis.fetch;
            globalThis.fetch = async (url, init) => String(url).endsWith("/execution")
              ? new Response(JSON.stringify({ runId: RUN, agentId: agentId(1), recoveryAction: { cause: "workspace_repair" }, execution: { phase: "recovery_needed" } }))
              : fetch(url, init);
          }
          if (change === "completed-action") {
            const context = { agentId: agentId(1), runId: RUN, companyId: COMPANY };
            await h.executeTool("action_ledger_begin", { issueId: ISSUE, key: "external", kind: "deployment", summary: "Test deployment" }, context);
            await h.executeTool("action_ledger_complete", { issueId: ISSUE, key: "external", outcome: "succeeded", reference: "fixture" }, context);
          }
          await h.collect(failed(RUN, "provider_quota", "Quota exceeded for this model"));
          await h.runJob("maintenance");
          assert.ok(!calls.some((c) => c.url.endsWith("/wakeup")), change);
        } finally { restore(); }
      }
    });

    it("detects the Claude alias and resumes a failed native retry once on a different adapter", async () => {
      const { h, calls, restore, latest } = await authRecoverySetup(true);
      try {
        h.seed({ agents: [{ ...codexAgent(1, { status: "idle" }), adapterType: "claude_local",
          adapterConfig: { model: "claude-sonnet-5-5" } }] as never });
        Object.assign(latest, { retryOfRunId: REV_BEFORE, boundedNativeRetry: true, adapterType: "claude_local", unsafeLineage: false });
        await h.collect({ ...failed(RUN, "acpx_turn_failed", "ACP agent reported a terminal limit failure.\nYou've hit your 5-hour limit"),
          model: "sonnet", adapterType: "claude_local" });
        await h.runJob("maintenance");
        assert.equal((await h.ctx.agents.get(agentId(1), COMPANY))?.adapterType, "codex_local");
        const wakes = calls.filter((c) => c.url.endsWith("/wakeup"));
        assert.equal(wakes.length, 1);
        assert.equal((wakes[0].body as { failedRunId: string }).failedRunId, RUN);
        const events = await h.getData<Array<{ type: string; providerId: string; detail: { successorRunId?: string } }>>("events", { companyId: COMPANY });
        assert.ok(events.some((e) => e.type === "provider_failure" && e.providerId === "claude"));
        assert.ok(events.some((e) => e.type === "run_retry_queued" && e.detail.successorRunId));
        const successor = "77777777-7777-4777-8777-777777777777";
        Object.assign(latest, { id: successor, retryOfRunId: RUN, adapterType: "codex_local", unsafeLineage: true });
        await h.collect(failed(successor, "provider_quota", "Quota exceeded for this model"));
        assert.equal(calls.filter((c) => c.url.endsWith("/wakeup")).length, 1);
      } finally { restore(); }
    });

    it("does not bypass reconciliation on an immediate failover", async () => {
      const { h, calls, restore } = await autoSetup();
      try {
        await h.executeTool("action_ledger_begin", { issueId: ISSUE, key: "external", kind: "deployment", summary: "Test deployment" },
          { agentId: agentId(1), runId: RUN, companyId: COMPANY });
        await h.collect(failed(RUN, "provider_quota", "Quota exceeded for this model"));
        await h.runJob("maintenance");
        assert.ok(calls.some((c) => c.method === "PATCH"));
        assert.ok(!calls.some((c) => c.url.endsWith("/wakeup")));
        assert.equal((await h.ctx.issues.get(ISSUE, COMPANY))?.status, "blocked");
      } finally { restore(); }
    });

    it("never resends an unconfirmed wake, even after another scheduled check", async () => {
      const { h, calls, restore } = await autoSetup();
      const fetch = globalThis.fetch;
      let attempts = 0;
      globalThis.fetch = async (url, init) => {
        if (String(url).endsWith("/wakeup")) { attempts++; throw new TypeError("response lost"); }
        return fetch(url, init);
      };
      try {
        await h.collect(failed(RUN, "provider_quota", "Quota exceeded for this model"));
        await h.runJob("maintenance");
        assert.equal(attempts, 1);
        assert.equal(calls.filter((c) => c.url.endsWith("/issues")).length, 1);
        const events = await h.getData<{ type: string }[]>("events", { companyId: COMPANY });
        assert.ok(!events.some((e) => e.type === "run_retry_queued"));
      } finally { restore(); }
    });

    it("retains the task's required capabilities during replanning and on retry", async () => {
      const { h, calls, restore } = await autoSetup();
      try {
        const config = await h.getData<Record<string, unknown>>("config", {});
        await h.performAction("save-config", { config: { ...config, taskRules: [{ match: "quarterly", requires: ["managed_mcp"] }] } }, USER);
        await h.collect(failed(RUN, "provider_quota", "You've hit your usage limit"));
        await h.runJob("maintenance");
        assert.ok(!calls.some((c) => c.method === "PATCH" || c.url.endsWith("/wakeup")));
      } finally { restore(); }
    });

    it("switches to the next model and retries the interrupted run without operator action", async () => {
      const { h, calls, restore } = await autoSetup();
      try {
        await h.collect({ ...failed(RUN, "provider_quota", "Quota exceeded for this model"), runId: RUN });
        const patch = calls.find((c) => c.method === "PATCH");
        assert.ok(patch, "the agent configuration was changed");
        assert.match(patch.url, new RegExp(`^http://127\\.0\\.0\\.1:3100/api/agents/${agentId(1)}$`));
        assert.deepEqual(patch.body, { adapterType: "codex_local", adapterConfig: { model: "gpt-5.6-sol" }, expectedConfigurationRevision: CONFIG_REVISION });
        assert.ok(calls.every((c) => c.auth === `Bearer ${KEY}`));
        const wake = calls.find((c) => c.url.endsWith("/wakeup"));
        assert.deepEqual(wake?.body, { source: "on_demand", triggerDetail: "manual", reason: "retry_failed_run", failedRunId: RUN, idempotencyKey: `smart-router:${RUN}` });
        const events = await h.getData<Array<{ type: string; summary: string }>>("events", { companyId: COMPANY });
        assert.ok(events.some((e) => e.type === "switch_applied" && /\(automatic\)/.test(e.summary)));
        assert.ok(h.activity.some((a) => /switched automatically from codex \/ gpt-6\.2-sol to codex \/ gpt-5\.6-sol/.test(a.message)));
        const everything = JSON.stringify([events, h.activity, h.logs, h.dbExecutes]);
        assert.ok(!everything.includes(KEY), "the API key never appears in events, activity, logs or the audit table");
      } finally {
        restore();
      }
    });

    for (const [discardAccess, testName] of [
      [false, "preserves API-only grants before retrying on a different CLI"],
      ["first", "repairs a committed omission before continuing the interrupted task"],
      [true, "escalates an unrecoverable omission without changing the original task"],
    ] as const) {
      it(testName, async () => {
        const { h, calls, restore } = await autoSetup(true, discardAccess);
        const ref = { type: "secret_ref", secretId: "55555555-5555-4555-8555-555555555555", version: 3 };
        h.seed({ agents: [codexAgent(1, { status: "idle", reportsTo: agentId(2), adapterConfig: { model: "gpt-6.2-sol",
          "access.BILLING": ref, env: { PROVIDER_AUTH: { type: "plain", value: "synthetic-credential" } } } })] as never });
        try {
          await h.collect(failed(RUN, "provider_quota", "You've hit your usage limit. Try again in 2 hours."));
          const write = calls.find((call) => call.method === "PATCH");
          assert.deepEqual(write?.body, { adapterType: "claude_local", adapterConfig: { model: "claude-sonnet-5-5", "access.BILLING": ref },
            expectedConfigurationRevision: CONFIG_REVISION });
          assert.ok(calls.slice(calls.indexOf(write!) + 1).some((call) => call.url.endsWith("/configuration")));
          const patches = calls.filter((call) => call.method === "PATCH");
          if (discardAccess) assert.deepEqual(patches[1]?.body, { adapterConfig: { "access.BILLING": ref },
            expectedConfigurationRevision: (BigInt(`0x${CONFIG_REVISION}`) + 1n).toString(16) });
          assert.equal(calls.some((call) => call.url.endsWith("/wakeup")), discardAccess !== true);
          assert.equal(h.activity.some((entry) => entry.message.includes("switched automatically")), discardAccess !== true);
          const incident = calls.find((call) => call.url.endsWith(`/companies/${COMPANY}/issues`));
          assert.equal(!!incident, discardAccess === true);
          if (incident) {
            assert.equal((incident.body as { assigneeAgentId?: string }).assigneeAgentId, agentId(2));
            assert.equal((incident.body as { priority?: string }).priority, "high");
          }
          assert.equal((await h.ctx.issues.get(ISSUE, COMPANY))?.status, "in_progress");
          assert.ok(!JSON.stringify([h.activity, h.logs, h.dbExecutes]).includes(ref.secretId));
        } finally {
          restore();
        }
      });
    }

    async function authRecoverySetup(withFallback = false, discardAccess = false) {
      const { h, calls, restore } = await autoSetup(true, discardAccess);
      const config = await h.getData<Record<string, unknown>>("config", {});
      await h.performAction("save-config", { config: { ...config, defaultChain: withFallback ? ["codex", "claude"] : ["codex"] } }, USER);
      if (!withFallback) h.seed({ agents: [codexAgent(2, { status: "idle" })] as never });
      const latest = { id: RUN, agentId: agentId(1), status: "failed", retryOfRunId: null, contextIssueId: ISSUE };
      const query = h.ctx.db.query.bind(h.ctx.db);
      Object.assign(h.ctx.db, {
        query: (sql: string, params: unknown[]) => {
          if (!sql.includes('retry_of_run_id AS "retryOfRunId"')) return query(sql, params);
          assert.deepEqual(params, [COMPANY, ISSUE]);
          return Promise.resolve([latest]);
        },
      });
      const fail = () => h.collect(failed(RUN, "refresh_token_invalidated", "OpenAI login expired"));
      const recover = () => h.collect({ status: "succeeded", runId: "recovery-probe", agentId: agentId(2) });
      return { h, calls, restore, latest, fail, recover };
    }

    it("does not queue a renamed routing incident even if its label is later removed", async () => {
      const { h, calls, restore, fail, recover } = await authRecoverySetup();
      try {
        const issue = await h.ctx.issues.get(ISSUE, COMPANY);
        h.seed({ issues: [{ ...issue, kvLabels: { "smart-router-incident": "true" } }] as never });
        await fail();
        h.seed({ issues: [{ ...issue, kvLabels: {} }] as never });
        await recover();
        await h.runJob("maintenance");
        assert.ok(!calls.some((c) => c.url.endsWith("/wakeup") || c.url.endsWith("/issues")));
      } finally { restore(); }
    });

    it("discards a previously queued incident retry before dispatch", async () => {
      const { h, calls, restore, fail, recover } = await authRecoverySetup();
      try {
        await fail();
        const issue = await h.ctx.issues.get(ISSUE, COMPANY);
        h.seed({ issues: [{ ...issue, title: "Smart Router needs help for Agent 1" }] as never });
        await recover();
        h.seed({ issues: [issue] as never });
        await h.runJob("maintenance");
        assert.ok(!calls.some((c) => c.url.endsWith("/wakeup")));
      } finally { restore(); }
    });

    it("does not consume a retry when the host refuses access before dispatch", async () => {
      const { h, calls, restore, fail, recover } = await authRecoverySetup();
      try {
        await fail();
        const resolve = h.ctx.secrets.resolve;
        h.ctx.secrets.resolve = async () => { throw new Error("Missing or unknown invocation scope"); };
        await assert.rejects(recover(), /invocation scope/);
        assert.ok(!calls.some((c) => c.url.endsWith("/wakeup")));
        h.ctx.secrets.resolve = resolve;
        await h.runJob("maintenance");
        await h.runJob("maintenance");
        assert.equal(calls.filter((c) => c.url.endsWith("/wakeup")).length, 1);
      } finally { restore(); }
    });

    it("retries once on the same connection when it recovers after no fallback was available", async () => {
      const { h, calls, restore, fail, recover } = await authRecoverySetup();
      try {
        await fail();
        assert.ok(!calls.some((call) => call.url.endsWith("/wakeup") || call.method === "PATCH"));
        assert.equal(calls.filter((call) => call.url.endsWith(`/companies/${COMPANY}/issues`)).length, 1);
        assert.ok(h.activity.some((event) => /No eligible fallback.*retry the task/.test(event.message)));
        await recover();
        await h.runJob("maintenance");
        await recover();
        const wakes = calls.filter((call) => call.url.endsWith("/wakeup"));
        assert.equal(wakes.length, 1);
        assert.ok(wakes[0].url.endsWith(`/api/agents/${agentId(1)}/wakeup`));
        assert.deepEqual(wakes[0].body, { source: "on_demand", triggerDetail: "manual", reason: "retry_failed_run", failedRunId: RUN, idempotencyKey: `smart-router:${RUN}` });
        assert.ok(!calls.some((call) => call.method === "PATCH"));
        const events = await h.getData<Array<{ type: string; runId: string }>>("events", { companyId: COMPANY });
        assert.ok(events.some((event) => event.type === "run_retry_queued" && event.runId === RUN));
      } finally {
        restore();
      }
    });

    it("escalates an unavailable fallback and resumes the same quota-blocked run when its provider returns", async () => {
      const { h, calls, restore } = await authRecoverySetup();
      try {
        await h.collect(failed(RUN, "provider_quota", "You've hit your usage limit. Try again in 2 hours."));
        assert.equal(calls.filter((call) => call.url.endsWith(`/companies/${COMPANY}/issues`)).length, 1);
        assert.ok(!calls.some((call) => call.url.endsWith("/wakeup")));
        await h.performAction("reset-provider", { providerId: "codex" }, USER);
        await h.runJob("maintenance");
        const wakes = calls.filter((call) => call.url.endsWith("/wakeup"));
        assert.equal(wakes.length, 1);
        assert.equal((wakes[0].body as { failedRunId?: string }).failedRunId, RUN);
        assert.equal(calls.filter((call) => call.url.endsWith(`/companies/${COMPANY}/issues`)).length, 1);
      } finally {
        restore();
      }
    });

    it("drops the old authentication failure when another run has already taken over", async () => {
      const { h, calls, restore, latest, fail, recover } = await authRecoverySetup();
      try {
        await fail();
        latest.id = "newer-run";
        await recover();
        await h.runJob("maintenance");
        assert.ok(!calls.some((call) => call.url.endsWith("/wakeup")));
      } finally {
        restore();
      }
    });

    it("switches and retries after a compatible fallback passes its login test", async () => {
      const { h, calls, restore, fail } = await authRecoverySetup(true);
      try {
        await h.performAction("record-cli-login", { adapterType: "claude_local", source: "full_test", signal: "absent" }, USER);
        await fail();
        assert.ok(!calls.some((call) => call.url.endsWith("/wakeup") || call.method === "PATCH"));
        await h.performAction("record-cli-login", { adapterType: "claude_local", source: "full_test", signal: "present" }, USER);
        const writes = calls.filter((call) => call.method === "PATCH" || call.url.endsWith("/wakeup"));
        assert.deepEqual(writes.map((call) => call.method), ["PATCH", "POST"]);
        assert.equal((writes[0].body as { adapterType?: string }).adapterType, "claude_local");
        assert.equal((writes[1].body as { failedRunId?: string }).failedRunId, RUN);
      } finally {
        restore();
      }
    });

    it("does not retry the same authentication failure in maintenance after an unverified switch", async () => {
      const { h, calls, restore, fail } = await authRecoverySetup(true, true);
      h.seed({ agents: [codexAgent(1, { status: "idle", adapterConfig: { model: "gpt-6.2-sol",
        "access.BILLING": { type: "secret_ref", secretId: "55555555-5555-4555-8555-555555555555" } } })] as never });
      try {
        await fail();
        await h.runJob("maintenance");
        assert.ok(calls.some((call) => call.method === "PATCH"));
        assert.ok(!calls.some((call) => call.url.endsWith("/wakeup")));
        assert.equal(calls.filter((call) => call.url.endsWith(`/companies/${COMPANY}/issues`)).length, 1);
        const events = await h.getData<Array<{ type: string; summary: string }>>("events", { companyId: COMPANY });
        assert.ok(events.some((event) => event.type === "auto_switch_skipped" && event.summary.includes("original API-only secret bindings")));
      } finally {
        restore();
      }
    });

    it("keeps a task with an unresolved external action out of the automatic retry", async () => {
      const { h, calls, restore, fail, recover } = await authRecoverySetup();
      try {
        await h.executeTool("action_ledger_begin", { issueId: ISSUE, key: "external-update", kind: "external_record", summary: "Update the external record" },
          { agentId: agentId(1), runId: RUN, companyId: COMPANY });
        await fail();
        await recover();
        assert.ok(!calls.some((call) => call.url.endsWith("/wakeup")));
        assert.equal((await h.ctx.issues.get(ISSUE, COMPANY))?.status, "blocked");
      } finally {
        restore();
      }
    });

    it("retries a transient host scope collision during maintenance", async () => {
      const { h, calls, restore } = await autoSetup();
      const list = h.ctx.companies.list.bind(h.ctx.companies);
      let attempts = 0;
      Object.assign(h.ctx.companies, { list: async () => {
        if (++attempts <= 2) throw new Error("Missing or unknown invocation scope");
        return list();
      } });
      try {
        await h.runJob("maintenance");
        assert.equal(attempts, 3);
        assert.ok(calls.some((call) => call.url.endsWith("/configuration")));
      } finally {
        restore();
      }
    });

    it("switches away from Claude when the recorded ACP terminal title confirms an account limit", async () => {
      const { h, calls, restore } = await autoSetup();
      try {
        await h.collect({
          ...failed(RUN, "acpx_turn_failed", "ACP agent reported a terminal limit failure."),
          terminalSessionFailure: { category: "limit", title: "You've hit your 5-hour limit" },
          agentId: agentId(2),
          issueId: null,
        });

        const patch = calls.find((call) => call.method === "PATCH");
        assert.ok(patch, "the agent configuration was changed");
        assert.ok(patch.url.endsWith(`/api/agents/${agentId(2)}`));
        assert.equal((patch.body as { adapterType: string }).adapterType, "codex_local");
        assert.ok(!calls.some((call) => call.url.endsWith("/wakeup")), "no automatic replay without a verifiable task");
      } finally {
        restore();
      }
    });

    it("repairs the active-run cache during maintenance and switches only the idle agent", async () => {
      const { h, calls, restore } = await autoSetup();
      const query = h.ctx.db.query.bind(h.ctx.db);
      const busyRun = { agentId: agentId(1), runId: "busy-run" };
      let running = [busyRun, { agentId: agentId(2), runId: "old-run" }];
      Object.assign(h.ctx.db, {
        query: (sql: string, params: unknown[]) => {
          if (!sql.includes("status = 'running'")) return query(sql, params);
          assert.equal(params[0], COMPANY);
          return Promise.resolve(running.filter((run) => String(params[1]).split(",").includes(run.agentId)));
        },
      });
      try {
        await h.runJob("maintenance");
        await h.collect({
          ...failed(RUN, "provider_quota", "Account quota exceeded"),
          agentId: agentId(2),
        });
        assert.ok(!calls.some((call) => call.method === "PATCH"));

        // Paperclip cancelled the old run, but its end event never reached the router.
        // The genuinely running agent has no start event in the router either.
        running = [busyRun];
        await h.runJob("maintenance");
        assert.deepEqual(calls.filter((call) => call.method === "PATCH").map((call) => call.url), [
          `http://127.0.0.1:3100/api/agents/${agentId(2)}`,
        ]);
        const overview = await h.getData<{ agents: Array<{ agentId: string; activeRuns: number }> }>("overview", { companyId: COMPANY });
        assert.equal(overview.agents.find((agent) => agent.agentId === agentId(2))?.activeRuns, 0);
        assert.equal(overview.agents.find((agent) => agent.agentId === agentId(1))?.activeRuns, 1);
        await assert.rejects(h.performAction("plan-switch", { agentId: agentId(1), kind: "failover" }, USER), /has an active run/);
      } finally {
        restore();
      }
    });

    it("rechecks before applying a switch when another run starts after planning", async () => {
      const { h, calls, restore } = await autoSetup();
      const query = h.ctx.db.query.bind(h.ctx.db);
      Object.assign(h.ctx.db, {
        query: (sql: string, params: unknown[]) => {
          if (!sql.includes("status = 'running'")) return query(sql, params);
          return Promise.resolve(params[1] === agentId(1) ? [{ agentId: agentId(1), runId: "new-run" }] : []);
        },
      });
      try {
        await h.collect(failed(RUN, "provider_quota", "Quota exceeded for this model"));
        assert.ok(calls.some((call) => call.method === "GET"), "an automatic switch was planned");
        assert.ok(!calls.some((call) => call.method === "PATCH" || call.method === "POST"));
      } finally {
        restore();
      }
    });

    it("checks the API key in the background and explains a rejected key", async () => {
      const { h, calls, restore } = await autoSetup();
      try {
        await h.runJob("maintenance");
        let overview = await h.getData<{ autoSwitch: { ready: boolean; detail: string } }>("overview", { companyId: COMPANY });
        assert.equal(overview.autoSwitch.ready, true);
        assert.match(overview.autoSwitch.detail, /API key works/);
        assert.ok(calls.every((c) => c.method === "GET"), "the key check only reads");
        const checks = calls.length;
        await h.runJob("maintenance");
        assert.equal(calls.length, checks, "the key is checked at most every ten minutes");
      } finally {
        restore();
      }
      const rejected = await autoSetup();
      try {
        globalThis.fetch = (async () => ({ ok: false, status: 401, text: async () => JSON.stringify({ error: "Unauthorized" }) })) as never;
        await rejected.h.runJob("maintenance");
        const overview = await rejected.h.getData<{ autoSwitch: { ready: boolean; detail: string } }>("overview", { companyId: COMPANY });
        assert.equal(overview.autoSwitch.ready, false);
        assert.match(overview.autoSwitch.detail, /rejected the API key \(HTTP 401\).*not an OpenAI/);
        assert.ok(!overview.autoSwitch.detail.includes(KEY));
      } finally {
        rejected.restore();
      }
    });

    it("explains a rejected key when a switch is pending", async () => {
      const { h, restore } = await autoSetup();
      try {
        globalThis.fetch = (async () => ({ ok: false, status: 401, text: async () => JSON.stringify({ error: "Agent token did not verify; obtain fresh credentials and retry" }) })) as never;
        await h.collect({ ...failed(RUN, "provider_quota", "usage limit"), runId: RUN });
        const overview = await h.getData<{ autoSwitch: { ready: boolean; detail: string } }>("overview", { companyId: COMPANY });
        assert.equal(overview.autoSwitch.ready, false);
        assert.match(overview.autoSwitch.detail, /rejected the API key \(HTTP 401\).*board API key/);
      } finally {
        restore();
      }
    });

    it("keeps switching manual and reports why when no API key is configured", async () => {
      const { h, calls, restore } = await autoSetup(false);
      try {
        await h.collect({ ...failed(RUN, "provider_quota", "usage limit"), runId: RUN });
        assert.equal(calls.length, 0);
        const overview = await h.getData<{ autoSwitch: { ready: boolean; detail: string } }>("overview", { companyId: COMPANY });
        assert.equal(overview.autoSwitch.ready, false);
        assert.match(overview.autoSwitch.detail, /No Paperclip API key/);
      } finally {
        restore();
      }
    });
  });
});
