import assert from "node:assert/strict";
import { it } from "node:test";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import { defaultConfig } from "../src/core/config.ts";
import manifest from "../src/manifest.ts";
import plugin from "../src/worker.ts";
import { TERMINAL_RUNS } from "../src/run-feed.ts";
import { agentId, codexAgent, COMPANY } from "./helpers.ts";

const issueId = "22222222-2222-4222-8222-222222222222";
const sourceRunId = "33333333-3333-4333-8333-333333333333";
const runId = "44444444-4444-4444-8444-444444444444";
const agent = codexAgent(1, { status: "idle" });
const when = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const key = { scopeKind: "instance" as const, namespace: "smart-router", stateKey: "task-checks-" + COMPANY };

async function setup(phase = "completed") {
  const h = createTestHarness({ manifest });
  h.seed({ companies: [{ id: COMPANY, name: "Test" }], agents: [agent], issues: [
    { id: issueId, companyId: COMPANY, title: "Test task", status: "in_progress", assigneeAgentId: agent.id },
  ] } as never);
  h.setConfig({ paperclipApiBase: "http://127.0.0.1:3100", paperclipApiKey: { type: "secret_ref", secretId: sourceRunId } });
  h.ctx.secrets.resolve = async () => "fake-test-value";
  await plugin.definition.setup(h.ctx);
  await h.performAction("save-config", { config: { ...defaultConfig(), mode: "auto" } },
    { actor: { type: "user", userId: "test" }, companyId: COMPANY });
  const row = { issueId, agentId: agent.id, sourceAgentId: agent.id, sourceRunId, runId,
    retryOfRunId: sourceRunId, sourceContext: issueId, contextIssueId: issueId,
    sourceAt: when(12), createdAt: when(11), processStartedAt: when(10), finishedAt: when(8),
    status: "succeeded", liveness: "advanced", errorCode: null };
  const events: unknown[] = [];
  const feed: unknown[] = [];
  const calls: string[] = [];
  const incidents: string[] = [];
  const prior = { identifier: "TEST-99", status: "in_progress", companyId: COMPANY };
  const original = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    calls.push(init?.method + " " + url.pathname + url.search);
    if (url.pathname.endsWith("/activity")) return Response.json(events);
    if (url.pathname.endsWith("/execution")) return Response.json({ runId, agentId: agent.id, recoveryAction: null, execution: { phase } });
    if (url.pathname.endsWith("/issues/TEST-99")) return Response.json(prior);
    if (url.pathname.endsWith("/issues")) {
      incidents.push(JSON.parse(String(init?.body)).idempotencyKey);
      return Response.json({ id: runId, identifier: "TEST-99" });
    }
    return Response.json({});
  };
  Object.assign(h.ctx.db, { query: async (sql: string, params: string[]) => {
    if (sql === TERMINAL_RUNS) return feed.splice(0);
    if (sql.includes("WITH recent AS")) {
      assert.equal(params[0], COMPANY);
      if (params.length > 1 && params[1] !== sourceRunId) {
        assert.deepEqual(JSON.parse(params[2]), { [params[1]]: null });
        return [{ ...row, sourceRunId: params[1], runId: params[1], status: "failed" }];
      }
      return [row];
    }
    if (sql.includes("WITH RECURSIVE latest")) return [{ ...row, id: runId, hasLiveRun: false }];
    return [];
  } });
  const progress = async () => (await h.getData<Array<{state: string; evidence?: unknown}>>("recovery-status", { companyId: COMPANY }))[0];
  const pending = async () => h.ctx.state.set(key, { [sourceRunId]: {
    issueId, agentId: agent.id, sourceRunId, expected: runId, runId, since: Date.now() - 720_000,
    reads: 1, checkedAt: Date.now() - 360_000,
  } });
  return { h, row, feed, calls, pending, progress, events, incidents, prior, restore: () => { globalThis.fetch = original; } };
}

it("checks a host-owned wait after resumption and exposes only the matching change", async () => {
  const { h, feed, calls, events, progress, restore } = await setup();
  try {
    feed.push({ issueId, sourceRunId, agentId: agent.id, companyId: COMPANY, runId: "55555555-5555-4555-8555-555555555555",
      status: "cancelled", contextIssueId: issueId, errorCode: "provider_limit_wait", model: null, finishedAt: when(1) });
    const createdAt = when(9);
    events.push({ companyId: COMPANY, agentId: agent.id, actorType: "agent", entityId: issueId, entityType: "issue",
      runId, createdAt, action: "issue.document_created", details: { key: "result", title: "private" } });
    await h.runJob("maintenance");
    await h.runJob("maintenance");
    const result = await progress();
    assert.equal(result.state, "Task progress verified");
    assert.deepEqual(result.evidence, { action: "issue.document_created", at: createdAt });
    assert.equal(calls.filter(c => c.endsWith("/activity?view=recent")).length, 1);
    assert.ok(calls.every(c => c.startsWith("GET ")));
    assert.doesNotMatch(JSON.stringify(await h.ctx.state.get(key)), /private/);
  } finally { restore(); }
});

it("escalates missing proof once without a new wake, and leaves blocked work alone", async () => {
  for (const blocked of [false, true]) {
    const { h, calls, pending, progress, restore } = await setup();
    try {
      await pending();
      if (blocked) await h.ctx.issues.update(issueId, { status: "blocked" }, COMPANY);
      await h.runJob("maintenance");
      await h.runJob("maintenance");
      assert.equal(calls.filter(c => c.startsWith("POST ") && c.endsWith("/issues")).length, blocked ? 0 : 1);
      assert.ok(!calls.some(c => c.includes("/wakeup") || c.startsWith("PATCH ")));
      assert.match((await progress()).state, /without verified task progress|Task blocked/);
    } finally { restore(); }
  }
});

it("does not switch or retry on a conflicting execution context", async () => {
  const { h, feed, calls, restore } = await setup();
  try {
    feed.push({ issueId, agentId: agent.id, companyId: COMPANY, runId: sourceRunId, status: "failed",
      contextIssueId: runId, errorCode: "refresh_token_invalidated", model: "gpt-6.2-sol", finishedAt: when(1) });
    await h.runJob("maintenance");
    assert.ok(calls.every(c => c.startsWith("GET ")));
    assert.equal(await h.ctx.state.get(key), null);
  } finally { restore(); }
});

it("preserves the host's access and recovery holds even after a successful exit", async () => {
  for (const phase of ["waiting_for_access", "waiting_for_answer", "recovery_needed"]) {
    const { h, calls, pending, restore } = await setup(phase);
    try {
      await pending();
      await h.runJob("maintenance");
      assert.ok(calls.some(c => c.endsWith("/execution")));
      assert.ok(calls.every(c => c.startsWith("GET ")));
    } finally { restore(); }
  }
});

it("reuses one incident across native retry IDs until that same company confirms closure", async () => {
  const { h, feed, calls, incidents, prior, restore } = await setup();
  try {
    await h.performAction("save-config", { config: { ...defaultConfig(), mode: "auto", defaultChain: ["codex"] } },
      { actor: { type: "user", userId: "test" }, companyId: COMPANY });
    const fail = async (n: number) => {
      feed.push({ issueId, agentId: agent.id, companyId: COMPANY, runId: agentId(n),
        status: "failed", errorCode: "refresh_token_invalidated", contextIssueId: issueId,
        adapterType: "codex_local", model: "gpt-6.2-sol", finishedAt: when(0) });
      await h.runJob("maintenance");
    };
    for (let n = 10; n < 16; n++) await fail(n);
    assert.deepEqual(incidents, [`smart-router:incident:${issueId}:first`]);
    prior.status = "done";
    prior.companyId = "foreign";
    await fail(16);
    assert.equal(incidents.length, 1);
    prior.companyId = COMPANY;
    await fail(17);
    assert.deepEqual(incidents, [`smart-router:incident:${issueId}:first`, `smart-router:incident:${issueId}:TEST-99`]);
    assert.ok(!calls.some(c => c.includes("/wakeup")));
  } finally { restore(); }
});
