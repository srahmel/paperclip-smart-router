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
import { agentId, COMPANY } from "./helpers.ts";

const ISSUE = "22222222-2222-4222-8222-222222222222";
const USER = { actor: { type: "user" as const, userId: "user-1" }, companyId: COMPANY };

async function setup() {
  const h = createTestHarness({ manifest });
  h.seed({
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
  it("declares only the capabilities it uses and never asks for agent or secret write access", () => {
    for (const forbidden of ["agents.managed", "agents.lifecycle.manage", "secrets.read-ref", "http.outbound", "ai.connections.route"]) {
      assert.equal(manifest.capabilities.includes(forbidden as never), false, forbidden);
    }
    assert.deepEqual(manifest.database?.coreReadTables, ["heartbeat_runs"]);
  });

  it("turns a quota failure event into a recommendation, activity entry and audit row", async () => {
    const h = await setup();
    await h.emit("agent.run.failed", failed("run-1", "provider_quota", "You've hit your usage limit"), { companyId: COMPANY });
    const overview = await h.getData<{ agents: Array<{ agentId: string; recommendation: { providerId: string } | null }> }>("overview", { companyId: COMPANY });
    assert.equal(overview.agents.find((a) => a.agentId === agentId(1))?.recommendation?.providerId, "claude");
    assert.ok(h.activity.some((a) => /Recommended fallback: claude/.test(a.message)));
    assert.ok(h.dbExecutes.some((q) => /INSERT INTO .*routing_events/.test(q.sql)));
    assert.ok(h.dbQueries.some((q) => /FROM public\.heartbeat_runs/.test(q.sql)), "reads reset facts from the run record");
  });

  it("plans a permission-neutral switch and records it for a board user only", async () => {
    const h = await setup();
    await h.emit("agent.run.failed", failed("run-1", "provider_quota", "usage limit"), { companyId: COMPANY });
    const plan = await h.performAction<{ patch: Record<string, unknown>; toProviderId: string }>("plan-switch", { agentId: agentId(1), kind: "failover" }, USER);
    assert.equal(plan.toProviderId, "claude");
    assert.deepEqual(Object.keys(plan.patch).sort(), ["adapterConfig", "adapterType"]);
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
});
