/**
 * Model-level failover and automatic switching: per-model limits, the
 * model-then-CLI fallback order, the home target for restore, anti-flapping
 * and the loopback-only API client. No real provider or Paperclip API is used.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ConfigError, parseConfig, defaultConfig } from "../src/core/config.ts";
import { HostApi, HostApiError, parseApiBase } from "../src/host-api.ts";
import { RouterService, type AgentSnapshot } from "../src/core/service.ts";
import type { RouterConfig } from "../src/core/types.ts";
import { agentId, claudeAgent, codexAgent, COMPANY, makeService, quotaFailure } from "./helpers.ts";

const auto = (c: RouterConfig): RouterConfig => ({ ...c, mode: "auto" });
const asIs = (c: RouterConfig) => c;
const REV_HOME = "66666666-6666-4666-8666-666666666666";
const REV_APPLIED = "77777777-7777-4777-8777-777777777777";

async function autoService() {
  return makeService(auto, undefined, undefined, asIs);
}

const fail = (service: Awaited<ReturnType<typeof autoService>>["service"], agent: AgentSnapshot, runId: string, extra: Record<string, unknown> = {}) =>
  service.recordRunFailed({ ...quotaFailure(runId, extra), agentId: agent.id }, agent);

const onModel = (agent: AgentSnapshot, adapterType: string, model: string): AgentSnapshot => ({ ...agent, adapterType, adapterConfig: { model } });

describe("model failover", () => {
  it("moves to the next model of the same CLI before another CLI", async () => {
    const { service } = await autoService();
    const agent = codexAgent(1);
    const first = await fail(service, agent, "r1");
    assert.deepEqual([first.decision?.selected, first.decision?.selectedModel], ["codex", "gpt-5.6-sol"]);
    let ov = await service.overview(COMPANY, [agent]);
    const codex = ov.providers.find((p) => p.id === "codex")!;
    assert.equal(codex.eligible, true, "one limited model does not block the CLI");
    assert.equal(codex.modelLimits.length, 1);

    const second = await fail(service, onModel(agent, "codex_local", "gpt-5.6-sol"), "r2");
    assert.deepEqual([second.decision?.selected, second.decision?.selectedModel], ["claude", "claude-sonnet-5-5"]);
    ov = await service.overview(COMPANY, [agent]);
    assert.equal(ov.providers.find((p) => p.id === "codex")!.blockedReason, "all_models_limited");
  });

  it("moves straight to another CLI when Codex reports an account-wide limit with its reset time", async () => {
    const { service } = await autoService();
    const agent = codexAgent(1);
    const r = await fail(service, agent, "r1", {
      error: "ACP agent reported a terminal limit failure.\nError running remote compact task: You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Dec 13th, 2026 8:43 AM.",
    });
    assert.equal(r.decision?.selected, "claude");
    const codex = (await service.overview(COMPANY, [agent])).providers.find((p) => p.id === "codex")!;
    assert.equal(codex.eligible, false);
    assert.equal(codex.resetAt, new Date("2026-12-13T08:43:00").toISOString());
  });

  it("moves off a model the account cannot use", async () => {
    const { service } = await autoService();
    const agent = onModel(codexAgent(1), "codex_local", "gpt-5.6-sol");
    const r = await fail(service, agent, "r1", {
      errorCode: "adapter_failed",
      error: '{"type":"error","status":400,"error":{"type":"invalid_request_error","message":"The \'gpt-5.6-sol\' model is not supported when using Codex with a ChatGPT account.","code":"model_not_found"}}',
    });
    assert.equal(r.classification.kind, "model_unavailable");
    const again = await fail(service, agent, "r2", { errorCode: "configuration_incomplete", error: "The 'gpt-5.6-sol' model is not supported when using Codex with a ChatGPT account." });
    assert.equal(again.classification.kind, "model_unavailable");
    assert.ok(r.decision?.selected);
    assert.notDeepEqual([r.decision?.selected, r.decision?.selectedModel], ["codex", "gpt-5.6-sol"]);
    const third = await fail(service, agent, "r3", { errorCode: "model_not_found" });
    assert.deepEqual([third.decision?.selected, third.decision?.selectedModel], ["codex", "gpt-6.2-sol"]);
  });

  it("charges the whole subscription when model failover is off", async () => {
    const { service } = await makeService(auto);
    const r = await fail(service, codexAgent(1), "r1");
    assert.equal(r.decision?.selected, "claude");
  });

  it("tries a listed model when the agent runs on an unlisted one", async () => {
    const { service } = await autoService();
    const r = await fail(service, onModel(codexAgent(1), "codex_local", "gpt-5.5"), "r1");
    assert.deepEqual([r.decision?.selected, r.decision?.selectedModel], ["codex", "gpt-6.2-sol"]);
  });

  it("a success clears only the model that succeeded", async () => {
    const { service } = await autoService();
    const agent = codexAgent(1);
    await fail(service, agent, "r1");
    await fail(service, onModel(agent, "codex_local", "gpt-5.6-sol"), "r2");
    await service.recordRunSucceeded({ companyId: COMPANY, agentId: agent.id, runId: "r3" }, onModel(agent, "codex_local", "gpt-5.6-sol"));
    const ov = await service.overview(COMPANY, [agent]);
    const codex = ov.providers.find((p) => p.id === "codex")!;
    assert.equal(codex.eligible, true);
    assert.deepEqual(codex.modelLimits.map((l) => l!.model), ["gpt-6.2-sol"]);
  });

  it("keeps a new limit when older work completes, until a fresh run succeeds", async () => {
    const { service, clock, sink } = await autoService();
    const agent = codexAgent(1);
    const before = clock.now().toISOString();
    const success = (startedAt: string | null, runId: string) => service.recordRunSucceeded({
      companyId: COMPANY, agentId: agent.id, runId, startedAt, finishedAt: clock.now().toISOString(),
    }, agent);
    clock.advance(10);
    await fail(service, agent, "limited");
    clock.advance(10);
    const after = clock.now().toISOString();
    await success(before, "older");
    await success(null, "missing-start");
    assert.equal(sink.filter((e) => e.type === "provider_success").length, 0);
    assert.equal((await service.autoActions(COMPANY, [agent])).length, 1);
    clock.advance(5);
    await success(after, "newer");
    assert.equal(sink.filter((e) => e.type === "provider_success").length, 1);
    assert.equal((await service.autoActions(COMPANY, [agent])).length, 0);
  });

  it("uses reset times only when the provider reported them", async () => {
    const { service } = await autoService();
    const reset = "2026-12-10T13:00:00.000Z";
    await fail(service, codexAgent(1), "r1", { retryNotBefore: reset });
    const ov = await service.overview(COMPANY, [codexAgent(1)]);
    const limit = ov.providers.find((p) => p.id === "codex")!.modelLimits[0]!;
    assert.equal(limit.resetAt, reset);
    assert.equal(limit.cooldownSource, "provider");
    await fail(service, onModel(codexAgent(2), "codex_local", "gpt-5.6-sol"), "r2");
    const unknown = (await service.overview(COMPANY, [])).providers.find((p) => p.id === "codex")!.modelLimits.find((l) => l!.model === "gpt-5.6-sol")!;
    assert.equal(unknown.resetAt, null);
    assert.equal(unknown.cooldownSource, "configured_default");
  });
});

describe("automatic switching", () => {
  it("uses the configured model order for recurring adapter 429s and keeps healthy models in place", async () => {
    const { service, clock } = await autoService();
    const original = onModel(codexAgent(1), "codex_local", "gpt-6-astra");
    const healthy = codexAgent(2);
    const report = (id: string) => fail(service, original, id, {
      errorCode: "adapter_failed", error: "exceeded retry limit, last status: 429 Too Many Requests",
    });
    await report("r1");
    assert.deepEqual(await service.autoActions(COMPANY, [original, healthy]), []);
    await report("r2");
    await service.recordRunSucceeded({ companyId: COMPANY, agentId: healthy.id, runId: "other-model" }, healthy);
    await report("r3");
    const actions = await service.autoActions(COMPANY, [original, healthy]);
    assert.deepEqual(actions.map((a) => [a.agent.id, a.toProviderId, a.toModel]), [[original.id, "codex", "gpt-6.2-sol"]]);
    const moved = codexAgent(1);
    await service.recordSwitch({ companyId: COMPANY, agent: original, fromProviderId: "codex", toProviderId: "codex",
      fromModel: "gpt-6-astra", toModel: "gpt-6.2-sol", kind: "failover", restoreRevisionId: REV_HOME,
      appliedRevisionId: REV_APPLIED, actorUserId: null, automatic: true, reason: actions[0].reason });
    clock.advance(4 * 3600 + 1);
    await service.tick();
    const [restore] = await service.autoActions(COMPANY, [moved]);
    assert.equal(restore.toModel, "gpt-6-astra");
    assert.equal(restore.expectedRevisionId, REV_APPLIED);
    await assert.rejects(service.planSwitch({ agent: healthy, targetProviderId: "codex", targetModel: "gpt-6-astra", kind: "failover" }), /not enabled/);
  });

  it("respects manual policy, managed connections, capability requirements and live status", async () => {
    const { service } = await makeService((c) => ({ ...c, mode: "auto", agentPolicies: {
      [agentId(1)]: { strategy: "manual", manualProvider: "claude" },
    } }));
    await fail(service, codexAgent(5), "r1", { error: "You've hit your usage limit" });
    const candidates = [codexAgent(1), codexAgent(2, { hasManagedAiConnection: true }),
      codexAgent(3, { requires: ["managed_mcp"] }), codexAgent(4, { status: "running" }), codexAgent(5)];
    assert.deepEqual((await service.autoActions(COMPANY, candidates)).map((a) => a.agent.id), [agentId(5)]);
  });

  it("plans a failover with the failed run to retry, then a restore when the limit resets", async () => {
    const { service, clock } = await autoService();
    const agent = codexAgent(1);
    await fail(service, agent, "11111111-aaaa-4aaa-8aaa-111111111111");
    const [failover, ...rest] = await service.autoActions(COMPANY, [agent]);
    assert.equal(rest.length, 0);
    assert.equal(failover.kind, "failover");
    assert.deepEqual(failover.patch, { adapterType: "codex_local", adapterConfig: { model: "gpt-5.6-sol" } });
    assert.equal(failover.interruptedRunId, "11111111-aaaa-4aaa-8aaa-111111111111");

    await service.recordSwitch({ companyId: COMPANY, agent, fromProviderId: "codex", toProviderId: "codex", fromModel: "gpt-6.2-sol", toModel: "gpt-5.6-sol", kind: "failover", restoreRevisionId: REV_HOME, appliedRevisionId: REV_APPLIED, actorUserId: null, automatic: true, reason: "limit" });
    const moved = onModel(agent, "codex_local", "gpt-5.6-sol");
    assert.equal((await service.autoActions(COMPANY, [moved])).length, 0, "nothing to do while the home model is limited");

    clock.advance(3600 + 60);
    await service.tick();
    assert.equal((await service.autoActions(COMPANY, [moved])).length, 0, "no reset time was reported, so the end of the guessed cooldown is not enough");
    clock.advance(3 * 3600);
    await service.tick();
    const [restore] = await service.autoActions(COMPANY, [moved]);
    assert.equal(restore.kind, "restore");
    assert.equal(restore.toModel, "gpt-6.2-sol");
    assert.equal(restore.restoreRevisionId, REV_HOME, "exact rollback to the configuration before the first failover");
    assert.equal(restore.expectedRevisionId, REV_APPLIED, "only when nobody changed the agent since");

    await service.recordSwitch({ companyId: COMPANY, agent: moved, fromProviderId: "codex", toProviderId: "codex", fromModel: "gpt-5.6-sol", toModel: "gpt-6.2-sol", kind: "restore", restoreRevisionId: REV_HOME, appliedRevisionId: null, actorUserId: null, automatic: true, reason: "reset" });
    const row = (await service.overview(COMPANY, [agent])).agents[0];
    assert.equal(row.home, null);
    assert.equal(row.recommendation, null);
  });

  it("moves back as soon as a reported reset time has passed", async () => {
    const { service, clock } = await autoService();
    const agent = codexAgent(1);
    await fail(service, agent, "r1", { error: "You've hit your usage limit. Try again in 2 hours." });
    const [failover] = await service.autoActions(COMPANY, [agent]);
    await service.recordSwitch({ companyId: COMPANY, agent, fromProviderId: "codex", toProviderId: failover.toProviderId, fromModel: "gpt-6.2-sol", toModel: failover.toModel, kind: "failover", restoreRevisionId: REV_HOME, appliedRevisionId: null, actorUserId: null, automatic: true, reason: failover.reason });
    clock.advance(2 * 3600 + 60);
    await service.tick();
    const [restore] = await service.autoActions(COMPANY, [onModel(agent, "claude_local", failover.toModel ?? "")]);
    assert.equal(restore?.kind, "restore");
  });

  it("returns to the original CLI and model after a chain of failovers", async () => {
    const { service, clock } = await autoService();
    const agent = codexAgent(1);
    await fail(service, agent, "r1");
    await service.recordSwitch({ companyId: COMPANY, agent, fromProviderId: "codex", toProviderId: "codex", fromModel: "gpt-6.2-sol", toModel: "gpt-5.6-sol", kind: "failover", restoreRevisionId: REV_HOME, appliedRevisionId: null, actorUserId: null, automatic: true, reason: "a" });
    const second = onModel(agent, "codex_local", "gpt-5.6-sol");
    await fail(service, second, "r2");
    await service.recordSwitch({ companyId: COMPANY, agent: second, fromProviderId: "codex", toProviderId: "claude", fromModel: "gpt-5.6-sol", toModel: "claude-sonnet-5-5", kind: "failover", restoreRevisionId: REV_APPLIED, appliedRevisionId: null, actorUserId: null, automatic: true, reason: "b" });
    clock.advance(4 * 3600 + 60);
    await service.tick();
    const [restore] = await service.autoActions(COMPANY, [onModel(agent, "claude_local", "claude-sonnet-5-5")]);
    assert.deepEqual([restore.toProviderId, restore.toModel, restore.restoreRevisionId], ["codex", "gpt-6.2-sol", REV_HOME]);
  });

  it("switches every idle agent of a limited model, but never one with an active run", async () => {
    const { service } = await autoService();
    const a1 = codexAgent(1);
    const a2 = codexAgent(2);
    const a3 = codexAgent(3);
    await service.recordRunStarted({ companyId: COMPANY, agentId: a3.id, runId: "busy" }, a3);
    await fail(service, a1, "r1");
    const actions = await service.autoActions(COMPANY, [a1, a2, a3]);
    assert.deepEqual(actions.map((a) => a.agent.id).sort(), [a1.id, a2.id].sort(), "the shared limit moves idle agents proactively");
    assert.equal(actions.find((a) => a.agent.id === a2.id)!.interruptedRunId, null, "no run to retry for an agent that did not fail");
  });

  it("keeps coordinator incident limit failures from creating duplicate recovery retries", async () => {
    const { service, clock, store } = await makeService(auto, undefined, undefined, asIs);
    const original = codexAgent(1);
    const coordinator = codexAgent(9);
    await service.recordRunFailed({ ...quotaFailure("claude-limited"), agentId: agentId(2), issueId: "claude-issue" }, claudeAgent(2));
    await service.recordRunFailed({ ...quotaFailure("original-limited"), agentId: original.id, issueId: "original-issue" }, original);

    const incident = await service.recordRunFailed(
      { ...quotaFailure("incident-limited"), agentId: coordinator.id, issueId: "incident-issue" },
      coordinator,
      { title: "Smart Router needs help for Agent 1" },
    );
    assert.equal(incident.recoveryRetryPending, false, "router incident help issues should not wake themselves later");

    clock.advance(3601);
    await service.tick();
    const restarted = new RouterService({ store, now: clock.now });
    const ready = await restarted.readyRecoveryRetries(COMPANY, [original, coordinator]);
    assert.deepEqual(ready.map((retry) => [retry.agent.id, retry.issueId, retry.runId]), [[original.id, "original-issue", "original-limited"]]);
    assert.equal(await restarted.claimRetry(ready[0]), true);
    await restarted.finishRecoveryRetry(ready[0], "successor-run");
    assert.equal((await restarted.readyRecoveryRetries(COMPANY, [original, coordinator])).length, 0, "the interrupted issue is resumed once");
  });

  it("does nothing outside auto mode", async () => {
    const { service } = await makeService((c) => ({ ...c, mode: "assist" }), undefined, undefined, asIs);
    await fail(service, codexAgent(1), "r1");
    assert.equal((await service.autoActions(COMPANY, [codexAgent(1)])).length, 0);
  });

  it("caps switches per hour and delays restores to prevent flapping", async () => {
    const { service, clock } = await makeService((c) => ({ ...c, mode: "auto", failover: { ...c.failover, maxSwitchesPerAgentPerHour: 1, unknownResetCooldownSec: 7200 } }), undefined, undefined, asIs);
    const agent = codexAgent(1);
    await fail(service, agent, "r1");
    await service.recordSwitch({ companyId: COMPANY, agent, fromProviderId: "codex", toProviderId: "codex", fromModel: "gpt-6.2-sol", toModel: "gpt-5.6-sol", kind: "failover", restoreRevisionId: null, appliedRevisionId: null, actorUserId: null, automatic: true, reason: "a" });
    const moved = onModel(agent, "codex_local", "gpt-5.6-sol");
    await fail(service, moved, "r2");
    assert.equal((await service.autoActions(COMPANY, [moved])).length, 0, "hourly cap reached");
    const row = (await service.overview(COMPANY, [moved])).agents[0];
    assert.match(row.hold ?? "", /switches in the last hour/);
    clock.advance(3601);
    assert.equal((await service.autoActions(COMPANY, [moved]))[0]?.toProviderId, "claude");
  });

  it("stops automatic restore when a person changed the agent", async () => {
    const { service, sink } = await autoService();
    const agent = codexAgent(1);
    await fail(service, agent, "r1");
    await service.recordSwitch({ companyId: COMPANY, agent, fromProviderId: "codex", toProviderId: "codex", fromModel: "gpt-6.2-sol", toModel: "gpt-5.6-sol", kind: "failover", restoreRevisionId: REV_HOME, appliedRevisionId: REV_APPLIED, actorUserId: null, automatic: true, reason: "a" });
    await service.abandonHome(COMPANY, agent, "changed manually");
    const row = (await service.overview(COMPANY, [onModel(agent, "codex_local", "gpt-5.6-sol")])).agents[0];
    assert.equal(row.home, null);
    assert.ok(sink.some((e) => e.type === "auto_switch_skipped"));
  });
});

describe("manual switch", () => {
  const manual = { companyId: COMPANY, kind: "manual" as const, restoreRevisionId: null, appliedRevisionId: null, actorUserId: "u", reason: "chosen by hand" };

  it("allows a busy agent but refuses limited, unknown and missing targets", async () => {
    const { service } = await autoService();
    const agent = codexAgent(1, { status: "running" });
    await service.recordRunStarted({ companyId: COMPANY, agentId: agent.id, runId: "live" }, agent);
    const plan = await service.planSwitch({ agent, kind: "manual", targetProviderId: "claude", targetModel: "claude-opus-5-5" });
    assert.deepEqual(plan.patch, { adapterType: "claude_local", adapterConfig: { model: "claude-opus-5-5" } });
    await assert.rejects(service.planSwitch({ agent, kind: "failover", targetProviderId: "claude" }), /active run/);
    await assert.rejects(service.planSwitch({ agent, kind: "manual" }), /Choose a provider/);
    await assert.rejects(service.planSwitch({ agent, kind: "manual", targetProviderId: "claude", targetModel: "nope" }), /not enabled/);
    await assert.rejects(service.planSwitch({ agent, kind: "manual", targetProviderId: "gemini", targetModel: "auto" }), /lacks required/);
    await fail(service, codexAgent(2), "r1");
    await assert.rejects(service.planSwitch({ agent: claudeAgent(1), kind: "manual", targetProviderId: "codex", targetModel: "gpt-6.2-sol" }), /not eligible/);
    const targets = (await service.overview(COMPANY, [claudeAgent(1)])).agents[0].targets;
    const reason = (model: string) => targets.find((t) => t.model === model)?.reason;
    assert.equal(reason("claude-sonnet-5-5"), "already in use");
    assert.equal(reason("claude-opus-5-5"), null);
    assert.match(reason("gpt-6.2-sol") ?? "", /limited until/);
    assert.match(reason("auto") ?? "", /connector_tools/);
  });

  it("keeps the choice against a configured preference and returns to it after a limit", async () => {
    const { service, clock } = await autoService();
    const prefer = (model: string) => service.config().then((c) => service.saveConfig({ ...c, agentPolicies: { [agentId(1)]: { preferredProvider: "codex", preferredModel: model } } }, "u"));
    await prefer("gpt-6.2-sol");
    const opus = onModel(codexAgent(1), "claude_local", "claude-opus-5-5");
    assert.equal((await service.autoActions(COMPANY, [opus]))[0]?.kind, "restore");
    await service.recordSwitch({ ...manual, agent: opus, fromProviderId: "codex", toProviderId: "claude", fromModel: "gpt-6.2-sol", toModel: "claude-opus-5-5" });
    clock.advance(86_400);
    assert.deepEqual(await service.autoActions(COMPANY, [opus]), []);

    await fail(service, opus, "r1", { retryNotBefore: new Date(clock.t + 3_600_000).toISOString() });
    const [away] = await service.autoActions(COMPANY, [opus]);
    assert.equal(away.kind, "failover");
    await service.recordSwitch({ ...manual, kind: "failover", agent: opus, fromProviderId: "claude", toProviderId: away.toProviderId, fromModel: "claude-opus-5-5", toModel: away.toModel, automatic: true, reason: away.reason });
    clock.advance(5 * 3_600);
    await service.tick();
    const [back] = await service.autoActions(COMPANY, [onModel(opus, away.patch.adapterType, away.toModel)]);
    assert.deepEqual([back?.kind, back?.toProviderId, back?.toModel], ["restore", "claude", "claude-opus-5-5"]);

    // Editing the preference afterwards is the newer decision.
    await service.recordSwitch({ ...manual, agent: opus, fromProviderId: "codex", toProviderId: "claude", toModel: "claude-opus-5-5" });
    await prefer("gpt-5.6-sol");
    clock.advance(3_600); // minimum interval before moving an agent back
    assert.equal((await service.autoActions(COMPANY, [opus]))[0]?.toModel, "gpt-5.6-sol");
  });

  it("does not use up the automatic switch allowance", async () => {
    const { service } = await autoService();
    const agent = codexAgent(1);
    for (let i = 0; i < 10; i++) await service.recordSwitch({ ...manual, agent, fromProviderId: "claude", toProviderId: "codex", toModel: "gpt-6.2-sol" });
    await fail(service, agent, "r1");
    assert.equal((await service.autoActions(COMPANY, [agent])).length, 1);
  });
});

describe("configuration", () => {
  it("accepts auto mode and validates model preferences", () => {
    assert.equal(parseConfig({ ...defaultConfig(), mode: "auto" }).mode, "auto");
    assert.throws(() => parseConfig({ ...defaultConfig(), mode: "yolo" }), ConfigError);
    assert.throws(() => parseConfig({ ...defaultConfig(), agentPolicies: { [agentId(1)]: { preferredModel: "gpt-6.2-sol" } } }), /preferredModel requires preferredProvider/);
    const ok = parseConfig({ ...defaultConfig(), agentPolicies: { [agentId(1)]: { preferredProvider: "claude", preferredModel: "claude-opus-5-5" } } });
    assert.equal(ok.agentPolicies[agentId(1)].preferredModel, "claude-opus-5-5");
  });
});

describe("Paperclip API client", () => {
  it("requires a receipt for the exact failed run and never retries a missing response", async () => {
    for (const data of [null, {}, { id: REV_HOME, agentId: agentId(2), retryOfRunId: REV_APPLIED },
      { id: REV_HOME, agentId: agentId(1), retryOfRunId: REV_HOME }]) {
      let attempts = 0;
      const api = new HostApi("http://127.0.0.1:3100", async () => "test-key", async () => {
        attempts++;
        return { ok: true, status: 202, text: async () => JSON.stringify(data) };
      });
      await assert.rejects(api.retryFailedRun(agentId(1), REV_APPLIED), /did not confirm the exact successor/);
      assert.equal(attempts, 1);
    }
  });

  it("only accepts loopback addresses without credentials", () => {
    assert.equal(parseApiBase("http://127.0.0.1:3100/"), "http://127.0.0.1:3100");
    assert.equal(parseApiBase("http://localhost:3100"), "http://localhost:3100");
    for (const bad of ["http://10.0.0.5:3100", "https://example.com", "file:///etc/passwd", "http://user:pw@127.0.0.1:3100", "http://127.0.0.1.example.com", ""]) {
      assert.throws(() => parseApiBase(bad), HostApiError, bad);
    }
  });

  it("sends the key only as a bearer header and keeps it out of errors", async () => {
    const key = "pcp_board_secret_value";
    let seen: { url: string; headers: Record<string, string> } | null = null;
    const api = new HostApi("http://127.0.0.1:3100", async () => key, async (url, init) => {
      seen = { url, headers: init.headers };
      return { ok: false, status: 403, text: async () => JSON.stringify({ error: "Board access required" }) };
    });
    await assert.rejects(api.switchAdapter({ id: agentId(1), companyId: COMPANY, adapterType: "codex_local", model: "old" },
      { adapterType: "codex_local", adapterConfig: { model: "x" } }, null), (err: Error) => {
      assert.ok(!err.message.includes(key));
      assert.match(err.message, /Board access required/);
      return true;
    });
    assert.equal(seen!.headers.Authorization, `Bearer ${key}`);
    assert.equal(seen!.url, `http://127.0.0.1:3100/api/agents/${agentId(1)}/configuration`);
    await assert.rejects(api.latestRevisionId("not-a-uuid"), /invalid agent id/);
    await assert.rejects(api.retryFailedRun(agentId(1), "../../admin"), /invalid run id/);
  });

  it("keeps current grants during restore and leaves a historical grant revoked", async () => {
    const source = { id: agentId(1), companyId: COMPANY, adapterType: "claude_local", model: "claude-sonnet-5-5" };
    const current = { type: "secret_ref", secretId: REV_APPLIED, version: 2 };
    const old = { type: "secret_ref", secretId: REV_HOME, version: "latest" };
    const revision = "a".repeat(64);
    let adapter = { adapterType: source.adapterType, adapterConfig: { model: source.model, "access.CURRENT": current } };
    const calls: string[] = [];
    const api = new HostApi("http://127.0.0.1:3100", async () => "test-key", async (url, init) => {
      calls.push(init.method);
      let data: unknown = { ...source, ...adapter, configurationRevision: revision };
      if (url.endsWith(REV_HOME)) data = { afterConfig: { adapterType: "codex_local", adapterConfig: { "access.REVOKED": old, dangerouslyBypassApprovalsAndSandbox: false, extraArgs: ["--limit"] } } };
      if (init.method === "PATCH") {
        const { expectedConfigurationRevision, ...next } = JSON.parse(init.body!);
        assert.equal(expectedConfigurationRevision, revision);
        assert.deepEqual(next.adapterConfig, { model: "gpt-6.2-sol", dangerouslyBypassApprovalsAndSandbox: false, extraArgs: ["--limit"], "access.CURRENT": current });
        adapter = next;
      }
      return { ok: true, status: 200, text: async () => JSON.stringify(data) };
    });
    await api.switchAdapter(source, { adapterType: "codex_local", adapterConfig: { model: "gpt-6.2-sol" } }, REV_HOME);
    assert.deepEqual(calls, ["GET", "GET", "PATCH", "GET"]);
  });

  it("refuses an unreadable access reference before writing and keeps provider overlays restricted", async () => {
    const source = { id: agentId(1), companyId: COMPANY, adapterType: "codex_local", model: "gpt-6.2-sol" };
    const calls: string[] = [];
    const api = new HostApi("http://127.0.0.1:3100", async () => "test-key", async (_url, init) => {
      calls.push(init.method);
      return { ok: true, status: 200, text: async () => JSON.stringify({ ...source, configurationRevision: "a".repeat(64),
        adapterConfig: { model: source.model, "access.DEMO": { type: "plain", value: "synthetic-password" } } }) };
    });
    const patch = { adapterType: "claude_local", adapterConfig: { model: "claude-sonnet-5-5" } };
    await assert.rejects(api.switchAdapter(source, patch, null), /usable API-only secret reference/);
    await assert.rejects(api.switchAdapter(source, { ...patch, adapterConfig: { ...patch.adapterConfig, "access.CUSTOM": {} } }, null), /adapterConfig/);
    assert.deepEqual(calls, ["GET"]);
  });

  it("retries a revision conflict using the current grant and accepts a committed write with a lost response", async () => {
    const source = { id: agentId(1), companyId: COMPANY, adapterType: "codex_local", model: "gpt-6.2-sol" };
    const binding = { type: "secret_ref", secretId: REV_HOME, version: 1 };
    const patch = { adapterType: "claude_local", adapterConfig: { model: "claude-sonnet-5-5" } };
    let adapter = { adapterType: source.adapterType, adapterConfig: { model: source.model, "access.DEMO": binding } };
    let revision = "a".repeat(64);
    let writes = 0;
    const api = new HostApi("http://127.0.0.1:3100", async () => "test-key", async (url, init) => {
      if (url.endsWith("/config-revisions")) return { ok: true, status: 200, text: async () => "[]" };
      if (init.method === "PATCH") {
        const { expectedConfigurationRevision, ...next } = JSON.parse(init.body!);
        assert.equal(expectedConfigurationRevision, revision);
        if (++writes === 1) {
          adapter.adapterConfig["access.DEMO"].version = 2;
          revision = "b".repeat(64);
          return { ok: false, status: 409, text: async () => "" };
        }
        assert.equal(next.adapterConfig["access.DEMO"].version, 2);
        adapter = next;
        revision = "c".repeat(64);
        throw new TypeError("Connection lost after commit");
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ ...source, ...adapter, configurationRevision: revision }) };
    });
    await api.switchAdapter(source, patch, null);
    assert.equal(writes, 2);
  });

  it("never repairs a binding removed by a newer revision", async () => {
    const source = { id: agentId(1), companyId: COMPANY, adapterType: "codex_local", model: "gpt-6.2-sol" };
    const initial = { ...source, adapterConfig: { model: source.model, "access.DEMO": { type: "secret_ref", secretId: REV_HOME } }, configurationRevision: "a".repeat(64) };
    const patch = { adapterType: "claude_local", adapterConfig: { model: "claude-sonnet-5-5" } };
    let committed = false;
    let writes = 0;
    const api = new HostApi("http://127.0.0.1:3100", async () => "test-key", async (url, init) => {
      if (url.endsWith("/config-revisions")) return { ok: true, status: 200, text: async () => "[]" };
      let data: unknown = initial;
      if (init.method === "PATCH") {
        writes++;
        committed = true;
        data = { ...source, ...patch, configurationRevision: "b".repeat(64) };
      } else if (committed) {
        data = { ...source, ...patch, configurationRevision: "c".repeat(64) };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify(data) };
    });
    await assert.rejects(api.switchAdapter(source, patch, null), /did not confirm the provider switch/);
    assert.equal(writes, 1);
  });

  // A fake Paperclip: drops CLI settings on an adapter change and turns the Codex bypass on when it is not given.
  const fakePaperclip = (adapterType: string, adapterConfig: Record<string, unknown>, revisions: unknown, dropped: string[] = []) => {
    const source = { id: agentId(1), companyId: COMPANY, adapterType, model: String(adapterConfig.model) };
    let agent = { adapterType, adapterConfig };
    let writes = 0;
    const api = new HostApi("http://127.0.0.1:3100", async () => "test-key", async (url, init) => {
      let data: unknown = null;
      if (url.endsWith("/config-revisions")) data = revisions;
      else {
        if (init.method === "PATCH") {
          writes++;
          const next = JSON.parse(init.body!);
          agent = { adapterType: next.adapterType, adapterConfig: { ...(next.adapterType === "codex_local" ? { dangerouslyBypassApprovalsAndSandbox: true } : {}), ...next.adapterConfig } };
          for (const key of dropped) delete agent.adapterConfig[key];
        }
        data = { ...source, ...agent, configurationRevision: "a".repeat(64) };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify(data) };
    });
    return { api, source, agent: () => agent, writes: () => writes };
  };
  const toCodex = { adapterType: "codex_local", adapterConfig: { model: "gpt-5.6-sol" } };

  it("returns to a CLI with the agent's own sandbox, tool limits and effort", async () => {
    const codex = { model: "gpt-6.2-sol", sandbox: true, dangerouslyBypassApprovalsAndSandbox: false, extraArgs: ["-c", "enabled_tools=[]"], modelReasoningEffort: "low",
      cwd: "/old", env: { OLD: "1" }, command: "***REDACTED***", "access.OLD": { type: "secret_ref", secretId: REV_HOME } };
    const claude = { adapterType: "claude_local", adapterConfig: { model: "claude-sonnet-5-5" } };
    const fake = fakePaperclip("claude_local", { model: "claude-sonnet-5-5" }, [
      { createdAt: "2026-12-01T00:00:00Z", beforeConfig: null, afterConfig: { adapterType: "codex_local", adapterConfig: { model: "x", dangerouslyBypassApprovalsAndSandbox: true } } },
      { createdAt: "2026-12-22T00:00:00Z", beforeConfig: { adapterType: "codex_local", adapterConfig: codex }, afterConfig: claude },
    ]);
    await fake.api.switchAdapter(fake.source, toCodex, null);
    assert.deepEqual(fake.agent().adapterConfig, { model: "gpt-5.6-sol", sandbox: true, dangerouslyBypassApprovalsAndSandbox: false, extraArgs: ["-c", "enabled_tools=[]"], modelReasoningEffort: "low" });
  });

  it("never turns the Codex sandbox bypass on for an agent that is restricted now", async () => {
    const earlier = [{ createdAt: "2026-12-01T00:00:00Z", afterConfig: { adapterType: "codex_local", adapterConfig: { model: "x", dangerouslyBypassSandbox: true } } }];
    for (const revisions of [[], earlier]) {
      const fake = fakePaperclip("claude_local", { model: "claude-sonnet-5-5", dangerouslySkipPermissions: false }, revisions);
      await fake.api.switchAdapter(fake.source, toCodex, null);
      assert.deepEqual(fake.agent().adapterConfig, { model: "gpt-5.6-sol", dangerouslySkipPermissions: false, dangerouslyBypassApprovalsAndSandbox: false });
    }
  });

  it("keeps an explicit Claude permission restriction on every switch", async () => {
    const toClaude = { adapterType: "claude_local", adapterConfig: { model: "claude-sonnet-5-5" } };
    const looser = [{ createdAt: "2026-12-01T00:00:00Z", afterConfig: { adapterType: "claude_local", adapterConfig: { model: "x", dangerouslySkipPermissions: true } } }];
    for (const revisions of [[], looser]) {
      const fake = fakePaperclip("codex_local", { model: "gpt-5.6-sol", dangerouslySkipPermissions: false }, revisions);
      await fake.api.switchAdapter(fake.source, toClaude, null);
      assert.deepEqual(fake.agent().adapterConfig, { model: "claude-sonnet-5-5", dangerouslySkipPermissions: false });
    }
    // An agent without the setting keeps Paperclip's default.
    const open = fakePaperclip("codex_local", { model: "gpt-5.6-sol" }, []);
    await open.api.switchAdapter(open.source, toClaude, null);
    assert.deepEqual(open.agent().adapterConfig, { model: "claude-sonnet-5-5" });
  });

  it("does not confirm a switch to Claude that lost the permission restriction", async () => {
    const fake = fakePaperclip("codex_local", { model: "gpt-5.6-sol", dangerouslySkipPermissions: false }, [], ["dangerouslySkipPermissions"]);
    await assert.rejects(fake.api.switchAdapter(fake.source, { adapterType: "claude_local", adapterConfig: { model: "claude-sonnet-5-5" } }, null), /did not confirm the provider switch/);
  });

  it("does not switch CLIs when the configuration history cannot be read", async () => {
    const fake = fakePaperclip("claude_local", { model: "claude-sonnet-5-5" }, { error: "unavailable" });
    await assert.rejects(fake.api.switchAdapter(fake.source, toCodex, null), /configuration history/);
    assert.equal(fake.writes(), 0);
  });
});
