/**
 * Simulation-only regression tests: Codex and Claude are exhausted, Gemini is
 * available for tools-only policies. These tests do not claim that Gemini can
 * use Paperclip connectors; the default policy that requires connector_tools
 * must still never select Gemini. No live provider is called.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AgentSnapshot } from "../src/core/service.ts";
import type { RouterConfig } from "../src/core/types.ts";
import { agentId, claudeAgent, codexAgent, COMPANY, makeService, quotaFailure } from "./helpers.ts";

const ISSUE = "issue-1";
const REV_HOME = "66666666-6666-4666-8666-666666666666";
const REV_APPLIED = "77777777-7777-4777-8777-777777777777";
const RUN_ID = "11111111-aaaa-4aaa-8aaa-111111111111";

const toolsOnly = (c: RouterConfig): RouterConfig => ({ ...c, mode: "auto", defaultRequires: ["tools"] });
const withConnectors = (c: RouterConfig): RouterConfig => ({ ...c, mode: "auto" });
const geminiAgent = (n: number): AgentSnapshot => ({
  id: agentId(n), companyId: COMPANY, name: `Agent ${n}`, adapterType: "gemini_local", adapterConfig: { model: "auto" },
});

async function exhausted(patch: (c: RouterConfig) => RouterConfig = toolsOnly) {
  const ctx = await makeService(patch);
  const codex = codexAgent(1);
  await ctx.service.recordRunFailed({ ...quotaFailure(RUN_ID), agentId: codex.id, issueId: ISSUE }, codex);
  const claude = claudeAgent(2);
  await ctx.service.recordRunFailed({ ...quotaFailure("claude-limited"), agentId: claude.id, issueId: "claude-issue" }, claude);
  return { ...ctx, codex, claude };
}

/** Moves the Codex agent to Gemini the way the plugin would, and returns its new snapshot. */
async function switchToGemini(ctx: Awaited<ReturnType<typeof exhausted>>) {
  const [action] = await ctx.service.autoActions(COMPANY, [ctx.codex]);
  assert.equal(action.toProviderId, "gemini");
  await ctx.service.recordSwitch({
    companyId: COMPANY, agent: ctx.codex, fromProviderId: "codex", toProviderId: "gemini", fromModel: "gpt-6.2-sol", toModel: action.toModel,
    kind: "failover", restoreRevisionId: REV_HOME, appliedRevisionId: REV_APPLIED, actorUserId: null, automatic: true, reason: action.reason,
  });
  return geminiAgent(1);
}

describe("Gemini fallback for tools-only policies", () => {
  it("selects Gemini when Codex and Claude are exhausted", async () => {
    const ctx = await exhausted();
    const [action] = await ctx.service.autoActions(COMPANY, [ctx.codex]);
    assert.deepEqual([action.kind, action.toProviderId, action.patch.adapterType], ["failover", "gemini", "gemini_local"]);
    assert.equal(action.interruptedRunId, RUN_ID);
  });

  it("never selects Gemini when the policy requires connector_tools", async () => {
    const ctx = await exhausted(withConnectors);
    assert.deepEqual(await ctx.service.autoActions(COMPANY, [ctx.codex]), []);
    const decision = await ctx.service.recordRunFailed({ ...quotaFailure("again"), agentId: ctx.codex.id, issueId: ISSUE }, ctx.codex);
    assert.equal(decision.decision?.selected ?? null, null);
    const gemini = decision.decision?.evaluated.find((e) => e.providerId === "gemini");
    assert.match(gemini?.reasons.join(" ") ?? "", /missing capabilities: connector_tools/);
  });

  it("does not move agents that were switched manually to a manual policy", async () => {
    const ctx = await exhausted((c) => ({ ...toolsOnly(c), agentPolicies: { [agentId(1)]: { strategy: "manual", manualProvider: "claude" } } }));
    assert.deepEqual(await ctx.service.autoActions(COMPANY, [ctx.codex]), []);
  });
});

describe("Gemini service switch and recovery", () => {
  it("recovers the interrupted issue on Gemini exactly once", async () => {
    const ctx = await exhausted();
    const gemini = await switchToGemini(ctx);
    const ready = await ctx.service.readyRecoveryRetries(COMPANY, [gemini]);
    assert.deepEqual(ready.map((r) => [r.agent.id, r.issueId, r.runId, r.providerId]), [[gemini.id, ISSUE, RUN_ID, "gemini"]]);
    assert.equal(await ctx.service.claimRetry(ready[0]), true);
    assert.equal(await ctx.service.claimRetry(ready[0]), false, "a second claim must not start another attempt");
    assert.deepEqual(await ctx.service.readyRecoveryRetries(COMPANY, [gemini]), [], "claimed retries are no longer offered");
    await ctx.service.finishRecoveryRetry(ready[0], "successor-run");
    assert.deepEqual(await ctx.service.readyRecoveryRetries(COMPANY, [gemini]), []);
    assert.equal(await ctx.service.claimRetry(ready[0]), false);
  });

  it("restores the original Codex target after the reported reset, without a second switch plan", async () => {
    const ctx = await makeService(toolsOnly);
    const codex = codexAgent(1);
    await ctx.service.recordRunFailed({ ...quotaFailure(RUN_ID, { error: "You've hit your usage limit. Try again in 2 hours." }), agentId: codex.id, issueId: ISSUE }, codex);
    await ctx.service.recordRunFailed({ ...quotaFailure("c2", { error: "You've hit your usage limit. Try again in 2 hours." }), agentId: agentId(2), issueId: "i2" }, claudeAgent(2));
    const [failover] = await ctx.service.autoActions(COMPANY, [codex]);
    assert.equal(failover.toProviderId, "gemini");
    await ctx.service.recordSwitch({ companyId: COMPANY, agent: codex, fromProviderId: "codex", toProviderId: "gemini", fromModel: "gpt-6.2-sol", toModel: failover.toModel,
      kind: "failover", restoreRevisionId: REV_HOME, appliedRevisionId: REV_APPLIED, actorUserId: null, automatic: true, reason: failover.reason });
    const gemini = geminiAgent(1);
    assert.deepEqual(await ctx.service.autoActions(COMPANY, [gemini]), [], "nothing to do while the home provider is limited");
    ctx.clock.advance(2 * 3600 + 60);
    await ctx.service.tick();
    const restores = await ctx.service.autoActions(COMPANY, [gemini]);
    assert.equal(restores.length, 1);
    assert.deepEqual([restores[0].kind, restores[0].toProviderId, restores[0].restoreRevisionId], ["restore", "codex", REV_HOME]);
    await ctx.service.recordSwitch({ companyId: COMPANY, agent: gemini, fromProviderId: "gemini", toProviderId: "codex", fromModel: "auto", toModel: restores[0].toModel,
      kind: "restore", restoreRevisionId: REV_HOME, appliedRevisionId: null, actorUserId: null, automatic: true, reason: "reset" });
    assert.deepEqual(await ctx.service.autoActions(COMPANY, [codexAgent(1)]), []);
  });
});

describe("active run safeguard", () => {
  it("never switches or retries an agent with an active run", async () => {
    const ctx = await exhausted();
    const gemini = await switchToGemini(ctx);
    await ctx.service.recordRunStarted({ companyId: COMPANY, agentId: gemini.id, runId: "busy" }, gemini);
    assert.deepEqual(await ctx.service.readyRecoveryRetries(COMPANY, [gemini]), []);
    const busyCodex = codexAgent(3);
    await ctx.service.recordRunStarted({ companyId: COMPANY, agentId: busyCodex.id, runId: "busy-codex" }, busyCodex);
    assert.deepEqual((await ctx.service.autoActions(COMPANY, [busyCodex])).length, 0);
    await ctx.service.recordRunEnded({ companyId: COMPANY, agentId: gemini.id, runId: "busy" });
    assert.equal((await ctx.service.readyRecoveryRetries(COMPANY, [gemini])).length, 1, "the retry is offered again once the run has ended");
  });

  it("refuses a claim while a run is active even if the retry was listed earlier", async () => {
    const ctx = await exhausted();
    const gemini = await switchToGemini(ctx);
    const [ready] = await ctx.service.readyRecoveryRetries(COMPANY, [gemini]);
    await ctx.service.recordRunStarted({ companyId: COMPANY, agentId: gemini.id, runId: "late" }, gemini);
    assert.equal(await ctx.service.claimRetry(ready), false);
  });
});

describe("action ledger blocks unattended Gemini recovery", () => {
  const action = (runId: string) => ({ companyId: COMPANY, issueId: ISSUE, agentId: agentId(1), runId, key: "send-mail-1", kind: "email", summary: "Send reply" });

  async function blocked(prepare: (ctx: Awaited<ReturnType<typeof exhausted>>) => Promise<void>) {
    const ctx = await exhausted();
    const gemini = await switchToGemini(ctx);
    await prepare(ctx);
    assert.deepEqual(await ctx.service.readyRecoveryRetries(COMPANY, [gemini]), []);
    assert.equal(await ctx.service.claimRetry({ agent: gemini, issueId: ISSUE, runId: RUN_ID }), false);
    return { ctx, gemini };
  }

  it("blocks on a pending action", async () => {
    await blocked(async ({ service }) => {
      assert.equal((await service.ledgerBegin(action(RUN_ID))).decision, "proceed");
    });
  });

  it("blocks on an ambiguous action and reports the reconcile requirement to a successor", async () => {
    const { ctx } = await blocked(async ({ service }) => {
      await service.ledgerBegin(action(RUN_ID));
      await service.ledgerComplete({ companyId: COMPANY, issueId: ISSUE, key: "send-mail-1", runId: RUN_ID, outcome: "unknown" });
    });
    const again = await ctx.service.ledgerBegin(action("successor"));
    assert.equal(again.decision, "reconcile_required");
    assert.ok((await ctx.service.events()).some((e) => e.type === "ledger_reconcile"));
  });

  it("blocks on a succeeded action and never repeats it", async () => {
    const { ctx } = await blocked(async ({ service }) => {
      await service.ledgerBegin(action(RUN_ID));
      await service.ledgerComplete({ companyId: COMPANY, issueId: ISSUE, key: "send-mail-1", runId: RUN_ID, outcome: "succeeded", reference: "msg-1" });
    });
    assert.equal((await ctx.service.ledgerBegin(action("successor"))).decision, "already_completed");
  });

  it("allows recovery again after a verified failure but still blocks other issues' entries only for their own issue", async () => {
    const ctx = await exhausted();
    const gemini = await switchToGemini(ctx);
    await ctx.service.ledgerBegin({ ...action(RUN_ID), issueId: "unrelated-issue" });
    await ctx.service.ledgerBegin(action(RUN_ID));
    await ctx.service.ledgerComplete({ companyId: COMPANY, issueId: ISSUE, key: "send-mail-1", runId: RUN_ID, outcome: "failed" });
    const ready = await ctx.service.readyRecoveryRetries(COMPANY, [gemini]);
    assert.deepEqual(ready.map((r) => r.issueId), [ISSUE], "a pending action on another issue does not block this issue");
    assert.equal(await ctx.service.claimRetry(ready[0]), true);
  });
});
