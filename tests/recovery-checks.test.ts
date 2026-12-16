import assert from "node:assert/strict";
import { it } from "node:test";
import { taskEvidence } from "../src/core/task-evidence.ts";
import { MemoryStore } from "../src/core/store.ts";
import { HostApi } from "../src/host-api.ts";
import { matchesContinuation, RecoveryChecks } from "../src/recovery-checks.ts";
import { recoveryStatus, type RecoveryRow } from "../src/recovery.ts";
import { COMPANY, agentId } from "./helpers.ts";

const ISSUE = "22222222-2222-4222-8222-222222222222";
const SOURCE = "33333333-3333-4333-8333-333333333333";
const RUN = "44444444-4444-4444-8444-444444444444";
const iso = (m: number) => new Date(Date.UTC(2026, 11, 16, 10, m)).toISOString();
const scope = { companyId: COMPANY, issueId: ISSUE, agentId: agentId(1), runId: RUN,
  processStartedAt: iso(2), finishedAt: iso(4) };
const event = { ...scope, actorType: "agent", entityId: ISSUE, entityType: "issue", createdAt: iso(3),
  action: "issue.document_updated", details: { key: "report", title: "never return me" } };
const proof = { action: event.action, at: event.createdAt };
const success: RecoveryRow = { ...scope, sourceRunId: SOURCE, sourceAgentId: agentId(1), sourceAt: iso(0),
  contextIssueId: ISSUE, sourceContext: ISSUE, retryOfRunId: SOURCE, createdAt: iso(1),
  status: "succeeded", errorCode: null, workspacePathFailure: false, providerWait: false, scheduledAt: null,
  progressAt: iso(3), nextStartAt: iso(2), liveness: "advanced" };

it("returns only the first matching saved task change within this process", () => {
  const change = { ...event, action: "issue.updated", createdAt: iso(2),
    details: { status: "in_review", _previous: { status: "in_progress" } } };
  assert.deepEqual(taskEvidence(scope, [event, change]), { action: change.action, at: iso(2) });
  assert.deepEqual(taskEvidence(scope, [event]), proof);
  const product = { ...event, action: "issue.work_product_created", details: { workProductId: "product" }, createdAt: iso(4) };
  assert.deepEqual(taskEvidence(scope, [product]), { action: product.action, at: iso(4) });
});

it("rejects foreign, late, administrative and output-only evidence", () => {
  const changes = [
    { entityId: "another" }, { companyId: "another" }, { agentId: agentId(2) }, { actorType: "user" },
    { runId: SOURCE }, { entityType: "project" }, { createdAt: iso(1) }, { createdAt: iso(5) },
    { createdAt: "invalid" }, { action: "issue.comment_added" }, { action: "tool_gateway.call_completed" },
    { details: { key: "continuation-summary" } }, { details: { key: " " } }, { action: "issue.checked_out" },
    { action: "issue.updated", details: { status: "done" } },
    { action: "issue.updated", details: { status: "done", _previous: { status: "done" } } },
    { action: "issue.updated", details: { status: "in_progress", _previous: { status: "todo" } } },
    { action: "issue.work_product_updated", details: {} },
  ];
  for (const change of changes) assert.equal(taskEvidence(scope, [null, 1, [], { ...event, ...change }]), null, JSON.stringify(change));
  assert.equal(taskEvidence({ ...scope, finishedAt: iso(1) }, [event]), null);
});

it("reads bounded issue activity only and rejects malformed results", async () => {
  const paths: string[] = [];
  const host = new HostApi("http://127.0.0.1:3100", async () => "test-only", async (url, init) => {
    paths.push(init.method + " " + new URL(url).pathname + new URL(url).search);
    return { ok: true, status: 200, text: async () => JSON.stringify(paths.length === 1 ? [event] : {}) };
  });
  assert.deepEqual(await host.taskEvidence(scope), proof);
  await assert.rejects(host.taskEvidence(scope), /Invalid Paperclip activity/);
  await assert.rejects(host.taskEvidence({ ...scope, issueId: "../other" }), /invalid task evidence scope/);
  assert.deepEqual(paths, Array(2).fill(`GET /api/issues/${ISSUE}/activity?view=recent`));
});

it("keeps the original source, context, actor, time and exact receipt together", () => {
  assert.ok(matchesContinuation(success, RUN));
  assert.ok(matchesContinuation({ ...success, retryOfRunId: null }));
  for (const change of [
    { sourceAgentId: agentId(2) }, { sourceContext: null }, { contextIssueId: "foreign" },
    { runId: SOURCE }, { retryOfRunId: null }, { retryOfRunId: "wrong" }, { createdAt: iso(-1) },
    { processStartedAt: iso(0) }, { runId: "other" },
  ]) assert.equal(matchesContinuation({ ...success, ...change }, RUN), false);
});

it("never labels an exit code, output, a blocker or a closed task as proof", () => {
  assert.equal(recoveryStatus(success, "in_progress", null).state, "Task progress unverified");
  assert.equal(recoveryStatus({ ...success, liveness: "blocked" }, "in_progress", null).state, "Run reported a blocker");
  assert.equal(recoveryStatus(success, "done", null).state, "Task closed");
  assert.equal(recoveryStatus({ ...success, evidence: proof }, "blocked", null).state, "Task blocked");
  assert.equal(recoveryStatus({ ...success, evidence: proof }, "in_progress", "pending").state, "External action recorded");
  assert.equal(recoveryStatus({ ...success, evidence: proof }, "in_progress", null).state, "Task progress verified");
});

async function fixture(exact = true) {
  const store = new MemoryStore();
  let time = Date.parse(iso(5));
  const open = () => new RecoveryChecks(store, () => time);
  await open().track(COMPANY, ISSUE, agentId(1), SOURCE);
  if (exact) await open().track(COMPANY, ISSUE, agentId(1), SOURCE, RUN);
  let reads = 0;
  const notices: string[] = [];
  const inspect = async (rows: RecoveryRow[], result: typeof proof | null | "error" = null) =>
    open().inspect(COMPANY, {
      rows: async batch => {
        assert.deepEqual(batch, { [SOURCE]: exact ? RUN : null });
        return rows;
      },
      evidence: async () => {
        reads++;
        if (result === "error") throw new Error("sensitive diagnostic");
        return result;
      },
      notify: async (_check, reason) => { notices.push(reason); },
    });
  const state = async () => (await open().load(COMPANY))[SOURCE];
  return { inspect, state, notices, reads: () => reads, advance: (m: number) => { time += m * 60_000; }, store, open };
}

it("persists a queued receipt across restarts, then confirms only the saved change", async () => {
  const h = await fixture();
  await h.inspect([{ ...success, status: "queued", processStartedAt: null }]);
  await h.inspect([{ ...success, status: "running" }]);
  assert.equal(h.reads(), 0);
  await h.inspect([success], proof);
  await h.inspect([success]);
  assert.deepEqual((await h.state()).evidence, proof);
  assert.equal(h.reads(), 1);
  assert.deepEqual(h.notices, []);
  assert.deepEqual(await h.open().load("other-company"), {});
  h.advance(7 * 24 * 60 + 1);
  await h.inspect([]);
  assert.equal(await h.state(), undefined);
});

it("bounds verification to two reads and one notice without retrying the agent", async () => {
  for (const result of [null, "error"] as const) {
    const h = await fixture();
    await h.inspect([success], result);
    h.advance(4);
    await h.inspect([success], result);
    assert.equal(h.reads(), 1);
    h.advance(1);
    await h.inspect([success], result);
    h.advance(30);
    await h.inspect([success], result);
    assert.equal(h.reads(), 2);
    assert.equal(h.notices.length, 1);
    assert.doesNotMatch(JSON.stringify(await h.state()), /sensitive diagnostic/);
  }
});

it("allows delayed native evidence but never credits another process or agent", async () => {
  const h = await fixture(false);
  await h.inspect([success]);
  h.advance(5);
  await h.inspect([success], proof);
  assert.deepEqual((await h.state()).evidence, proof);
  assert.deepEqual(h.notices, []);
  const foreign = await fixture();
  await foreign.inspect([{ ...success, agentId: agentId(2) }], proof);
  assert.equal(foreign.reads(), 0);
  assert.equal(foreign.notices.length, 1);
});

it("reports an overdue queue once, continues observing, and respects holds", async () => {
  const h = await fixture();
  const queued = { ...success, status: "queued", processStartedAt: null };
  h.advance(20);
  await h.inspect([queued]);
  await h.inspect([queued]);
  assert.equal(h.notices.length, 1);
  await h.inspect([success], proof);
  assert.equal((await h.state()).review, undefined);
  assert.deepEqual((await h.state()).evidence, proof);
  for (const change of [{ liveness: "blocked" }, { status: "cancelled" }, { status: "scheduled_retry", scheduledAt: iso(30) }]) {
    const held = await fixture();
    await held.inspect([{ ...success, ...change }], proof);
    assert.equal(held.reads(), 0);
    assert.deepEqual(held.notices, []);
  }
});

it("keeps watching silent processes, absent starts and overdue schedules without a provider request", async () => {
  for (const [row, reason] of [
    [{ ...success, status: "running" }, "No recent process output"],
    [{ ...success, runId: SOURCE, processStartedAt: null, status: "failed" }, "No successor process observed"],
    [{ ...success, status: "scheduled_retry", scheduledAt: iso(2) }, "Scheduled retry overdue"],
  ] as const) {
    const h = await fixture(false);
    h.advance(31);
    await h.inspect([row]);
    await h.inspect([row]);
    assert.deepEqual(h.notices, [reason]);
    assert.equal(h.reads(), 0);
    await h.inspect([success], proof);
    assert.deepEqual((await h.state()).evidence, proof);
  }
});

it("keeps a failed exact dispatch visible even when a new native attempt appears", async () => {
  const h = await fixture();
  await h.inspect([{ ...success, status: "failed", errorCode: "provider_quota" }]);
  await h.inspect([success], proof);
  assert.equal(h.reads(), 0);
  assert.deepEqual(h.notices, ["Continuation failed or never started"]);
  assert.equal((await h.state()).evidence, undefined);
});

it("ignores stale pool-wait metadata once the native retry has started", async () => {
  for (const status of ["succeeded", "failed"]) {
    const h = await fixture(false);
    h.advance(60);
    await h.inspect([{ ...success, status, providerWait: true, scheduledAt: iso(1) }], proof);
    assert.equal((await h.state()).settled, true);
    if (status === "succeeded") assert.deepEqual((await h.state()).evidence, proof);
    else assert.deepEqual(h.notices, ["Continuation failed or never started"]);
  }
});
