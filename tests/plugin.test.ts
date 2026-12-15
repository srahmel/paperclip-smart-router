/**
 * Worker integration tests with the official Paperclip plugin test harness:
 * manifest capabilities, event handling, UI data/actions, agent tools and
 * fault isolation from the host.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import manifest from "../src/manifest.ts";
import plugin from "../src/worker.ts";
import { agentId, codexAgent, COMPANY } from "./helpers.ts";

const ISSUE = "22222222-2222-4222-8222-222222222222";
const USER = { actor: { type: "user" as const, userId: "user-1" }, companyId: COMPANY };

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
  return h;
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
    for (const forbidden of ["agents.managed", "agents.lifecycle.manage", "http.outbound", "ai.connections.route", "agents.invoke"]) {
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
    await h.emit("agent.run.failed", failed("run-1", "provider_quota", "Quota exceeded for this model"), { companyId: COMPANY });
    const overview = await h.getData<{ agents: Array<{ agentId: string; recommendation: { providerId: string; model: string | null } | null }> }>("overview", { companyId: COMPANY });
    const rec = overview.agents.find((a) => a.agentId === agentId(1))?.recommendation;
    // Next model of the same CLI first.
    assert.deepEqual([rec?.providerId, rec?.model], ["codex", "gpt-5.6-sol"]);
    assert.ok(h.activity.some((a) => /Next target: codex \/ gpt-5\.6-sol\. Confirm the switch/.test(a.message)));
    assert.ok(h.dbExecutes.some((q) => /INSERT INTO .*routing_events/.test(q.sql)));
    assert.ok(h.dbQueries.some((q) => /FROM public\.heartbeat_runs/.test(q.sql)), "reads reset facts from the run record");
  });

  it("explains an ineligible fallback before the current provider fails", async () => {
    const h = await setup();
    const overview = await h.getData<{ agents: Array<{ agentId: string; fallbacks: Array<{ providerId: string; eligible: boolean; reasons: string[] }> }> }>("overview", { companyId: COMPANY });
    const coder = overview.agents.find((agent) => agent.agentId === agentId(1));
    assert.deepEqual(coder?.fallbacks, [
      { providerId: "claude", eligible: true, reasons: [] },
      { providerId: "gemini", eligible: false, reasons: ["missing capabilities: connector_tools"] },
    ]);
  });

  it("plans a permission-neutral switch and records it for a board user only", async () => {
    const h = await setup();
    await h.emit("agent.run.failed", failed("run-1", "provider_quota", "usage limit"), { companyId: COMPANY });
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

  it("isolates handler failures so Paperclip keeps running", async () => {
    const h = await setup();
    const broken = { ...h.ctx.agents, get: async () => { throw new Error("db down token=abc123secret"); } };
    Object.assign(h.ctx.agents, broken);
    await h.emit("agent.run.failed", failed("run-9", "provider_quota", "usage limit"), { companyId: COMPANY });
    await h.emit("agent.run.started", { runId: "run-10", agentId: agentId(1) }, { companyId: COMPANY });
    assert.ok(h.logs.every((l) => !JSON.stringify(l).includes("abc123secret")), "errors are redacted in logs");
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
        if (url.endsWith("/configuration")) return json({ ...await h.ctx.agents.get(id, COMPANY), configurationRevision: revision });
        if (url.endsWith("/config-revisions")) return json([{ id: REV_BEFORE, createdAt: "2026-12-10T09:00:00.000Z" }]);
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

    it("switches to the next model and retries the interrupted run without operator action", async () => {
      const { h, calls, restore } = await autoSetup();
      try {
        await h.emit("agent.run.failed", { ...failed(RUN, "provider_quota", "Quota exceeded for this model"), runId: RUN }, { companyId: COMPANY });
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
          await h.emit("agent.run.failed", failed(RUN, "provider_quota", "You've hit your usage limit. Try again in 2 hours."), { companyId: COMPANY });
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
      const latest = { id: RUN, agentId: agentId(1), status: "failed", retryOfRunId: null };
      const query = h.ctx.db.query.bind(h.ctx.db);
      Object.assign(h.ctx.db, {
        query: (sql: string, params: unknown[]) => {
          if (!sql.includes('retry_of_run_id AS "retryOfRunId"')) return query(sql, params);
          assert.deepEqual(params, [COMPANY, ISSUE]);
          return Promise.resolve([latest]);
        },
      });
      const fail = () => h.emit("agent.run.failed", failed(RUN, "refresh_token_invalidated", "OpenAI login expired"), { companyId: COMPANY });
      const recover = () => h.emit("agent.run.finished", { status: "succeeded", runId: "recovery-probe", agentId: agentId(2) }, { companyId: COMPANY });
      return { h, calls, restore, latest, fail, recover };
    }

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
        await h.emit("agent.run.failed", failed(RUN, "provider_quota", "You've hit your usage limit. Try again in 2 hours."), { companyId: COMPANY });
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
      const query = h.ctx.db.query.bind(h.ctx.db);
      Object.assign(h.ctx.db, {
        query: (sql: string, params: unknown[]) => sql.startsWith("SELECT error_code")
          ? Promise.resolve([{
              error_code: "acpx_turn_failed",
              terminal_failure_category: "limit",
              terminal_failure_title: "You've hit your 5-hour limit",
            }])
          : query(sql, params),
      });
      try {
        await h.emit("agent.run.failed", {
          ...failed(RUN, "acpx_turn_failed", "ACP agent reported a terminal limit failure."),
          agentId: agentId(2),
          issueId: null,
        }, { companyId: COMPANY });

        const patch = calls.find((call) => call.method === "PATCH");
        assert.ok(patch, "the agent configuration was changed");
        assert.ok(patch.url.endsWith(`/api/agents/${agentId(2)}`));
        assert.equal((patch.body as { adapterType: string }).adapterType, "codex_local");
        assert.ok(calls.some((call) => call.url.endsWith(`/api/agents/${agentId(2)}/wakeup`)));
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
        await h.emit("agent.run.started", { runId: "old-run", agentId: agentId(2) }, { companyId: COMPANY });
        await h.emit("agent.run.failed", {
          ...failed(RUN, "provider_quota", "Account quota exceeded"),
          agentId: agentId(2),
        }, { companyId: COMPANY });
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
        await h.emit("agent.run.failed", failed(RUN, "provider_quota", "Quota exceeded for this model"), { companyId: COMPANY });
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
        await h.emit("agent.run.failed", { ...failed(RUN, "provider_quota", "usage limit"), runId: RUN }, { companyId: COMPANY });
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
        await h.emit("agent.run.failed", { ...failed(RUN, "provider_quota", "usage limit"), runId: RUN }, { companyId: COMPANY });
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
