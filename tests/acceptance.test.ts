/**
 * Acceptance scenarios 1-22 from the project brief, exercised against the
 * routing service with an in-memory store, simulated provider failures and a
 * controllable clock. No real provider is contacted.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ConfigError, defaultConfig, parseConfig } from "../src/core/config.ts";
import { decide } from "../src/core/select.ts";
import { emptyBudget } from "../src/core/budget.ts";
import { RouterService } from "../src/core/service.ts";
import { MemoryStore } from "../src/core/store.ts";
import { assertSafePatch, PlanError } from "../src/core/switch-plan.ts";
import type { RouterConfig } from "../src/core/types.ts";
import { agentId, claudeAgent, Clock, codexAgent, COMPANY, makeService, quotaFailure } from "./helpers.ts";

const toolsOnly = (c: RouterConfig): RouterConfig => ({ ...c, defaultRequires: ["tools"] });
const withPaid = (c: RouterConfig, enabled: boolean, daily = 10): RouterConfig => ({
  ...c,
  defaultRequires: ["tools"],
  providers: c.providers.map((p) => (p.id === "paid_api" ? { ...p, enabled: true, models: ["api-model"], estimatedCostPerRunUsd: 1 } : p)),
  paidApi: { enabled, dailyLimitUsd: daily, monthlyLimitUsd: 100, perAgentDailyLimitUsd: daily, perTaskLimitUsd: 5, warnPercent: 80 },
});
const exhaust = async (service: RouterService, agent = codexAgent(), runId = "run-x", reset?: string) =>
  service.recordRunFailed({ ...quotaFailure(runId, reset ? { retryNotBefore: reset } : {}), agentId: agent.id }, agent);

describe("acceptance", () => {
  it("1. selects the preferred provider when it is available", async () => {
    const { service, clock } = await makeService();
    const config = await service.config();
    const d = decide({ config, state: { schemaVersion: 1, profiles: {}, providers: {}, agents: {} }, budget: emptyBudget(), agentId: agentId(1), now: clock.now() });
    assert.equal(d.selected, "codex");
    assert.equal(d.evaluated[0].eligible, true);
  });

  it("2. Codex quota exhausted selects Claude", async () => {
    const { service } = await makeService();
    const reset = "2026-12-10T15:00:00.000Z";
    const r = await exhaust(service, codexAgent(), "run-1", reset);
    assert.equal(r.classification.kind, "quota_exhausted");
    assert.equal(r.classification.resetAt, reset);
    assert.equal(r.decision?.selected, "claude");
    const ov = await service.overview(COMPANY, [codexAgent()]);
    const codex = ov.providers.find((p) => p.id === "codex")!;
    assert.equal(codex.quota, "exhausted");
    assert.equal(codex.resetAt, reset);
    assert.equal(codex.cooldownSource, "provider");
    assert.equal(ov.agents[0].recommendation?.providerId, "claude");
  });

  it("3. Claude quota exhausted selects Gemini when the policy allows it", async () => {
    const { service } = await makeService(toolsOnly);
    await exhaust(service, codexAgent(1), "run-1");
    const r = await service.recordRunFailed({ ...quotaFailure("run-2"), agentId: agentId(2) }, claudeAgent(2));
    assert.equal(r.decision?.selected, "gemini");
  });

  it("4. reports no provider when every subscription is unavailable", async () => {
    const { service } = await makeService(toolsOnly);
    await exhaust(service, codexAgent(1), "r1");
    await service.recordRunFailed({ ...quotaFailure("r2"), agentId: agentId(2) }, claudeAgent(2));
    const gemini = { id: agentId(3), companyId: COMPANY, adapterType: "gemini_local", adapterConfig: { model: "auto" } };
    const r = await service.recordRunFailed({ ...quotaFailure("r3"), agentId: agentId(3) }, gemini);
    assert.equal(r.decision?.selected, null);
    assert.match(r.decision!.reason, /no eligible provider/);
  });

  it("5. never selects a paid API while paid fallback is disabled", async () => {
    const { service } = await makeService((c) => withPaid(c, false));
    await exhaust(service, codexAgent(1), "r1");
    await service.recordRunFailed({ ...quotaFailure("r2"), agentId: agentId(2) }, claudeAgent(2));
    await service.recordRunFailed({ ...quotaFailure("r3"), agentId: agentId(3) }, { id: agentId(3), companyId: COMPANY, adapterType: "gemini_local" });
    const r = await exhaust(service, codexAgent(4), "r4");
    assert.equal(r.decision?.selected, null);
    assert.ok(r.decision!.evaluated.find((e) => e.providerId === "paid_api")!.reasons.includes("paid API fallback disabled"));
    assert.equal(parseConfig(null).paidApi.enabled, false, "paid fallback is disabled by default");
  });

  it("6. selects the paid API when enabled and within budget", async () => {
    const { service } = await makeService((c) => withPaid(c, true));
    await exhaust(service, codexAgent(1), "r1");
    await service.recordRunFailed({ ...quotaFailure("r2"), agentId: agentId(2) }, claudeAgent(2));
    await service.recordRunFailed({ ...quotaFailure("r3"), agentId: agentId(3) }, { id: agentId(3), companyId: COMPANY, adapterType: "gemini_local" });
    const r = await exhaust(service, codexAgent(4), "r4");
    assert.equal(r.decision?.selected, "paid_api");
  });

  it("7. rejects the paid API once the budget is exhausted", async () => {
    const { service, sink } = await makeService((c) => withPaid(c, true, 2));
    for (let i = 0; i < 2; i++) assert.equal((await service.reservePaid({ agentId: agentId(4), taskId: `t${i}`, estimatedUsd: 1, companyId: COMPANY })).ok, true);
    const denied = await service.reservePaid({ agentId: agentId(4), taskId: "t9", estimatedUsd: 1, companyId: COMPANY });
    assert.deepEqual(denied, { ok: false, reason: "daily_limit" });
    assert.ok(sink.some((e) => e.type === "budget_threshold"), "threshold notification emitted");
    await exhaust(service, codexAgent(1), "r1");
    await service.recordRunFailed({ ...quotaFailure("r2"), agentId: agentId(2) }, claudeAgent(2));
    await service.recordRunFailed({ ...quotaFailure("r3"), agentId: agentId(3) }, { id: agentId(3), companyId: COMPANY, adapterType: "gemini_local" });
    const r = await exhaust(service, codexAgent(4), "r4");
    assert.equal(r.decision?.selected, null);
    assert.match(r.decision!.evaluated.find((e) => e.providerId === "paid_api")!.reasons.join(), /budget: (daily|agent_daily)_limit/);
  });

  it("8. a provider becomes eligible again after its cooldown", async () => {
    const { service, clock, sink } = await makeService();
    await exhaust(service, codexAgent(1), "r1", "2026-12-10T11:00:00.000Z");
    clock.advance(30 * 60);
    assert.deepEqual(await service.tick(), []);
    clock.advance(31 * 60);
    assert.deepEqual(await service.tick(), ["codex"]);
    assert.ok(sink.some((e) => e.type === "provider_recovered" && e.providerId === "codex"));
    const ov = await service.overview(COMPANY, [codexAgent(1)]);
    const codex = ov.providers.find((p) => p.id === "codex")!;
    assert.equal(codex.eligible, true);
    assert.equal(codex.quota, "unknown", "quota stays unknown until a run succeeds");
  });

  it("keeps quota blocked when only the provider circuit expires", async () => {
    const { service, clock, sink } = await makeService();
    const reset = "2026-12-10T11:00:00.000Z";
    for (const id of ["r1", "r2", "r3"]) await exhaust(service, codexAgent(), id, reset);
    clock.advance(601);
    assert.deepEqual(await service.tick(), []);
    assert.equal(sink.filter((e) => e.type === "provider_recovered").length, 0);
    assert.equal((await service.overview(COMPANY, [])).providers.find((p) => p.id === "codex")?.blockedReason, "quota_cooldown");
    clock.advance(3000);
    assert.deepEqual(await service.tick(), ["codex"]);
    assert.equal(sink.filter((e) => e.type === "provider_recovered" && e.providerId === "codex").length, 1);
  });

  it("9. authentication expiry blocks the provider until an operator resets it", async () => {
    const { service, clock } = await makeService();
    const r = await service.recordRunFailed({ companyId: COMPANY, agentId: agentId(1), runId: "r1", issueId: null, status: "failed", errorCode: "claude_auth_required", error: "Please run /login" }, claudeAgent(1));
    assert.equal(r.classification.kind, "auth_expired");
    assert.equal(r.decision?.selected, "codex");
    clock.advance(7 * 86400);
    await service.tick();
    let ov = await service.overview(COMPANY, []);
    assert.equal(ov.providers.find((p) => p.id === "claude")!.blockedReason, "auth_expired");
    await service.resetProviderState("claude", "user-1");
    ov = await service.overview(COMPANY, []);
    assert.equal(ov.providers.find((p) => p.id === "claude")!.eligible, true);
  });

  it("10. a temporary rate limit cools down without failover; persistent limits open the circuit", async () => {
    const { service } = await makeService();
    const rl = { companyId: COMPANY, agentId: agentId(1), issueId: null, status: "failed", errorCode: null, error: "429 Too Many Requests" };
    const r = await service.recordRunFailed({ ...rl, runId: "r1" }, codexAgent(1));
    assert.equal(r.classification.kind, "rate_limited");
    assert.equal(r.classification.failoverEligible, false);
    assert.equal(r.decision, null);
    let ov = await service.overview(COMPANY, []);
    const codex = ov.providers.find((p) => p.id === "codex")!;
    assert.equal(codex.quota, "rate_limited");
    assert.equal(codex.resetAt, null, "reset is unknown, not invented");
    assert.equal(codex.cooldownSource, "configured_default");
    await service.recordRunFailed({ ...rl, runId: "r2" }, codexAgent(1));
    await service.recordRunFailed({ ...rl, runId: "r3" }, codexAgent(1));
    ov = await service.overview(COMPANY, []);
    assert.equal(ov.providers.find((p) => p.id === "codex")!.health, "unavailable");
  });

  it("11. an unknown error is a task failure and does not switch providers", async () => {
    const { service, sink } = await makeService();
    const r = await service.recordRunFailed({ companyId: COMPANY, agentId: agentId(1), runId: "r1", issueId: "i", status: "failed", errorCode: null, error: "Segmentation fault in user script" }, codexAgent(1));
    assert.equal(r.classification.kind, "unknown");
    assert.equal(r.classification.providerFault, false);
    assert.equal(r.decision, null);
    const task = await service.recordRunFailed({ companyId: COMPANY, agentId: agentId(1), runId: "r2", issueId: "i", status: "failed", errorCode: "command_failed", error: "npm test failed" }, codexAgent(1));
    assert.equal(task.classification.kind, "task_failure");
    assert.equal((await service.overview(COMPANY, [])).providers.find((p) => p.id === "codex")!.eligible, true);
    assert.equal(sink.filter((e) => e.type === "provider_failure").length, 0);
  });

  it("12. a provider outage during execution makes it ineligible", async () => {
    const { service } = await makeService(toolsOnly);
    const gemini = { id: agentId(1), companyId: COMPANY, adapterType: "gemini_local", adapterConfig: { model: "auto" } };
    await service.recordRunStarted({ companyId: COMPANY, agentId: gemini.id, runId: "r1" }, gemini);
    const r = await service.recordRunFailed({ companyId: COMPANY, agentId: gemini.id, runId: "r1", issueId: "i", status: "failed", errorCode: "gemini_network_unavailable", error: "network" }, gemini);
    assert.equal(r.classification.kind, "provider_unavailable");
    assert.equal(r.decision?.selected, "codex");
    const ov = await service.overview(COMPANY, [gemini]);
    assert.equal(ov.providers.find((p) => p.id === "gemini")!.blockedReason, "circuit_open");
    assert.equal(ov.agents[0].activeRuns, 0);
  });

  it("13. an interrupted task resumes with another provider", async () => {
    const { service } = await makeService();
    await exhaust(service, codexAgent(1), "run-failed");
    const plan = await service.planSwitch({ agent: codexAgent(1), kind: "failover" });
    assert.equal(plan.toProviderId, "claude");
    assert.deepEqual(plan.patch, { adapterType: "claude_local", adapterConfig: { model: "claude-sonnet-5-5" } });
    assert.ok(plan.warnings.some((w) => /fresh session/.test(w)));
    await service.recordSwitch({ companyId: COMPANY, agent: codexAgent(1), fromProviderId: "codex", toProviderId: "claude", kind: "failover", restoreRevisionId: "rev-before", actorUserId: "user-1", reason: "quota" });
    const ov = await service.overview(COMPANY, [claudeAgent(1)]);
    assert.equal(ov.agents[0].currentProviderId, "claude");
    assert.equal(ov.agents[0].lastFailedRunId, "run-failed", "the failed run can be resumed on the new provider");
    assert.equal(await service.restoreRevision(agentId(1)), "rev-before");
  });

  it("14. previously completed external actions are not repeated", async () => {
    const { service } = await makeService();
    const base = { companyId: COMPANY, issueId: "issue-1", agentId: agentId(1), key: "send-offer-mail", kind: "email", summary: "Send offer" };
    assert.equal((await service.ledgerBegin({ ...base, runId: "r1" })).decision, "proceed");
    await service.ledgerComplete({ companyId: COMPANY, issueId: "issue-1", key: "send-offer-mail", runId: "r1", outcome: "succeeded", reference: "msg-42" });
    const again = await service.ledgerBegin({ ...base, runId: "r2-other-provider" });
    assert.equal(again.decision, "already_completed");
    assert.equal(again.entry.reference, "msg-42");
  });

  it("15. fourteen concurrent agents share provider quota state safely", async () => {
    const { service, sink } = await makeService();
    const agents = Array.from({ length: 14 }, (_, i) => codexAgent(i + 1));
    await Promise.all(agents.map((a) => service.recordRunStarted({ companyId: COMPANY, agentId: a.id, runId: `run-${a.id}` }, a)));
    const results = await Promise.all(
      agents.map((a, i) =>
        i % 2 === 0
          ? exhaust(service, a, `run-${a.id}`, "2026-12-10T12:00:00.000Z")
          : service.recordRunFailed({ ...quotaFailure(`run-${a.id}`), agentId: a.id }, a),
      ),
    );
    assert.ok(results.every((r) => r.decision?.selected === "claude"));
    const ov = await service.overview(COMPANY, agents);
    assert.equal(ov.providers.find((p) => p.id === "codex")!.quota, "exhausted");
    assert.equal(ov.providers.find((p) => p.id === "codex")!.resetAt, null, "the latest report without a reset leaves it unknown");
    assert.ok(ov.agents.every((a) => a.activeRuns === 0 && a.recommendation?.providerId === "claude"));
    assert.equal(sink.filter((e) => e.type === "provider_failure").length, 14);
  });

  it("16. a server restart preserves routing and cooldown state", async () => {
    const store = new MemoryStore();
    const clock = new Clock();
    const first = await makeService((c) => c, store, clock);
    await exhaust(first.service, codexAgent(1), "r1", "2026-12-10T13:00:00.000Z");
    const restarted = new RouterService({ store, now: clock.now });
    const ov = await restarted.overview(COMPANY, [codexAgent(1)]);
    assert.equal(ov.providers.find((p) => p.id === "codex")!.cooldownUntil, "2026-12-10T13:00:00.000Z");
    assert.equal(ov.agents[0].recommendation?.providerId, "claude");
  });

  it("17. credentials never appear in events or logs", async () => {
    const { service, sink, logs, store } = await makeService();
    const secret = "sk-ant-api03-SECRETSECRETSECRET123456";
    await service.recordRunFailed({
      companyId: COMPANY, agentId: agentId(1), runId: "r1", issueId: null, status: "failed", errorCode: "provider_quota",
      error: `usage limit; Authorization: Bearer ${secret}; api_key=${secret}; token: eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N`,
    }, codexAgent(1));
    const everything = JSON.stringify([sink, logs, [...store.docs.values()]]);
    assert.equal(everything.includes(secret), false);
    assert.equal(everything.includes("eyJhbGciOiJIUzI1NiJ9.eyJzdWIi"), false);
  });

  it("18. switching providers never changes permissions", async () => {
    const { service } = await makeService();
    await exhaust(service, codexAgent(1), "r1");
    const plan = await service.planSwitch({ agent: codexAgent(1), kind: "failover" });
    assert.deepEqual(Object.keys(plan.patch).sort(), ["adapterConfig", "adapterType"]);
    assert.throws(() => assertSafePatch({ ...plan.patch, permissions: { canCreateAgents: true } }), PlanError);
    assert.throws(() => assertSafePatch({ adapterType: "claude_local", adapterConfig: { dangerouslySkipPermissions: true } }), PlanError);
    assert.throws(() => assertSafePatch({ adapterType: "claude_local", adapterConfig: { command: "evil.exe" } }), PlanError);
    const bad = defaultConfig();
    bad.providers[1].adapterConfig = { dangerouslySkipPermissions: true };
    assert.throws(() => parseConfig(bad), ConfigError);
  });

  it("19. an incompatible fallback model is rejected", async () => {
    const { service } = await makeService();
    await exhaust(service, codexAgent(1), "r1");
    // Default policy requires connector tools, which Gemini does not provide.
    await assert.rejects(service.planSwitch({ agent: codexAgent(1), targetProviderId: "gemini", kind: "failover" }), /lacks required capabilities: connector_tools/);
    const config = await service.config();
    const textOnly: RouterConfig = { ...config, providers: config.providers.map((p) => (p.id === "claude" ? { ...p, capabilities: ["tools", "connector_tools"] } : p)) };
    const d = decide({ config: textOnly, state: { schemaVersion: 1, profiles: { chatgpt: { profile: "chatgpt", quota: "exhausted", resetAt: null, cooldownUntil: "2026-12-10T12:00:00.000Z", cooldownSource: "configured_default", auth: "ok", updatedAt: null, models: {} } }, providers: {}, agents: {} }, budget: emptyBudget(), agentId: agentId(1), now: new Date("2026-12-10T10:00:00Z"), task: { requires: ["images"] } });
    assert.match(d.evaluated.find((e) => e.providerId === "claude")!.reasons.join(), /missing capabilities: images/);
    assert.equal(d.selected, null);
  });

  it("20. an invalid stored configuration degrades to observe mode without throwing", async () => {
    const store = new MemoryStore();
    await store.set("config", { schemaVersion: 99 });
    const logs: string[] = [];
    const service = new RouterService({ store, log: (_l, m) => logs.push(m) });
    const config = await service.config();
    assert.equal(config.mode, "observe");
    assert.ok(logs.some((m) => /invalid/.test(m)));
    await assert.rejects(service.planSwitch({ agent: codexAgent(1), kind: "failover" }), /observe mode/);
  });

  it("21. concurrent paid requests cannot exceed the budget", async () => {
    const { service } = await makeService((c) => withPaid(c, true, 10));
    const results = await Promise.all(
      Array.from({ length: 50 }, (_, i) => service.reservePaid({ agentId: agentId(i % 14), taskId: `t${i}`, estimatedUsd: 1, companyId: COMPANY })),
    );
    assert.equal(results.filter((r) => r.ok).length, 10);
    const summary = await service.budgetSummary();
    assert.equal(summary.daily, 10);
    const unenforceable = await makeService((c) => ({ ...withPaid(c, true), paidApi: { ...withPaid(c, true).paidApi, monthlyLimitUsd: 0 } }));
    assert.deepEqual(await unenforceable.service.reservePaid({ agentId: agentId(1), taskId: null, estimatedUsd: 1, companyId: COMPANY }), { ok: false, reason: "not_enforceable" });
  });

  it("22. ambiguous external action results trigger reconciliation", async () => {
    const { service, sink } = await makeService();
    const base = { companyId: COMPANY, issueId: "issue-7", agentId: agentId(1), key: "create-invoice-2026-117", kind: "external_record", summary: "Create invoice" };
    await service.ledgerBegin({ ...base, runId: "r1" });
    const failed = await service.recordRunFailed({ ...quotaFailure("r1"), agentId: agentId(1) }, codexAgent(1));
    assert.equal(failed.reconcile.length, 1);
    assert.equal(failed.reconcile[0].status, "ambiguous");
    const retry = await service.ledgerBegin({ ...base, runId: "r2" });
    assert.equal(retry.decision, "reconcile_required");
    assert.ok(sink.some((e) => e.type === "ledger_reconcile"));
    const open = await service.ledgerEntries(COMPANY, { openOnly: true });
    await service.ledgerResolve(open[0].scopeKey, "done", COMPANY, "user-1");
    assert.equal((await service.ledgerBegin({ ...base, runId: "r3" })).decision, "already_completed");
  });

  it("does not fail over agents that deliberately run on a provider disabled for selection", async () => {
    const { service } = await makeService();
    const local = { id: agentId(5), companyId: COMPANY, name: "Local", adapterType: "codex_local", adapterConfig: { model: "qwen3:14b", extraArgs: ["-c", "model_provider=pc_ollama"] } };
    const ov = await service.overview(COMPANY, [local]);
    assert.equal(ov.agents[0].currentProviderId, "ollama");
    assert.equal(ov.agents[0].currentBlocked, null);
    assert.equal(ov.agents[0].recommendation, null);
  });
});
