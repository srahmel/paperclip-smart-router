import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { defaultConfig } from "../src/core/config.ts";
import { classifyRunFailure } from "../src/core/classify.ts";
import { emptyBudget } from "../src/core/budget.ts";
import { decide, decideTarget } from "../src/core/select.ts";
import { emptyState } from "../src/core/state.ts";
import { codexAgent, COMPANY, makeService, quotaFailure } from "./helpers.ts";

const now = new Date("2026-12-16T14:00:00Z");

describe("Gemini execution contract", () => {
  function fixture(requires: ("tools" | "connector_tools" | "managed_mcp")[]) {
    const config = defaultConfig();
    config.defaultChain = ["gemini"];
    config.defaultRequires = requires;
    const provider = config.providers.find((p) => p.id === "gemini")!;
    return { config, provider, state: emptyState(), budget: emptyBudget(), agentId: "unverified-agent", now };
  }

  it("explains the missing per-agent ACP connector proof, not a global lack of tools", () => {
    const input = fixture(["tools", "connector_tools"]);
    const decision = decide(input);
    assert.equal(decision.selected, null);
    const reason = decision.evaluated[0].reasons.join("; ");
    assert.match(reason, /connector_tools/);
    assert.match(reason, /unverified-agent/);
    assert.match(reason, /ACP/);
    assert.match(reason, /CLI/);
  });

  it("does not accept a global connector claim as agent-specific proof", () => {
    const input = fixture(["connector_tools"]);
    input.provider.capabilities.push("connector_tools");
    assert.equal(decide(input).selected, null);
    assert.equal(decideTarget({ ...input, current: { provider: input.provider, model: "previous" } }).selected, null);
  });

  it("rejects managed_mcp independently, even when it is declared globally", () => {
    const input = fixture(["managed_mcp"]);
    input.provider.capabilities.push("managed_mcp");
    const decision = decide(input);
    assert.equal(decision.selected, null);
    assert.match(decision.evaluated[0].reasons.join("; "), /managed_mcp.*codex_local/i);
  });

  it("does not imply a connector grant from tools-only eligibility", () => {
    assert.equal(decide(fixture(["tools"])).selected, "gemini");
  });

  it("enforces the same contract for explicit operator switches", async () => {
    const { service } = await makeService((c) => ({ ...c, mode: "assist", providers: c.providers.map((p) =>
      p.adapterType === "gemini_local" ? { ...p, capabilities: [...p.capabilities, "connector_tools"] } : p) }));
    await assert.rejects(service.planSwitch({ agent: codexAgent(), targetProviderId: "gemini", kind: "failover" }), /connector_tools unverified for agent/);
  });

  it("rechecks an already offered retry if connector requirements change", async () => {
    const { service } = await makeService((c) => ({ ...c, mode: "auto", defaultRequires: ["tools"] }));
    const agent = codexAgent();
    await service.recordRunFailed({ ...quotaFailure("limited"), agentId: agent.id }, agent);
    const gemini = { ...agent, adapterType: "gemini_local", adapterConfig: { model: "auto" } };
    const [ready] = await service.readyRecoveryRetries(COMPANY, [gemini]);
    assert.ok(ready);
    const config = await service.config();
    config.defaultRequires.push("connector_tools");
    config.providers.find((p) => p.id === "gemini")!.capabilities.push("connector_tools");
    await service.saveConfig(config, null);
    assert.deepEqual(await service.readyRecoveryRetries(COMPANY, [gemini]), []);
    assert.equal(await service.claimRetry(ready), false);
  });

  it("recognizes the observed Gemini ACP session authentication failure", () => {
    const result = classifyRunFailure({ status: "failed", errorCode: "acpx_session_init_failed",
      error: "Gemini API key is missing or not configured." }, now);
    assert.equal(result.kind, "auth_expired");
    assert.equal(result.providerFault, true);
    assert.equal(result.resetAt, null);
  });

  it("does not treat arbitrary ACP session failures or quoted task text as authentication", () => {
    for (const error of ["MCP server failed to initialize", "Task says: Gemini API key is missing or not configured."]) {
      assert.equal(classifyRunFailure({ status: "failed", errorCode: "acpx_session_init_failed", error }, now).kind, "task_failure");
    }
    assert.equal(classifyRunFailure({ status: "failed", errorCode: "adapter_failed",
      error: "Gemini API key is missing or not configured." }, now).kind, "task_failure");
  });
});