/** Priority editor helpers: results must stay valid configurations. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { defaultConfig, parseConfig } from "../src/core/config.ts";
import { fullOrder, moveItem, setAgentOverride, setDefaultChain, setTaskRules } from "../src/core/priority.ts";

const A1 = "11111111-1111-4111-8111-111111111111";
const A2 = "22222222-2222-4222-8222-222222222222";
const base = () => JSON.stringify(defaultConfig());
const valid = (text: string) => parseConfig(JSON.parse(text));

describe("priority editor", () => {
  it("moves items and completes the order", () => {
    assert.deepEqual(moveItem(["a", "b", "c"], 2, 0), ["c", "a", "b"]);
    assert.deepEqual(moveItem(["a", "b", "c"], 0, 9), ["b", "c", "a"]);
    assert.deepEqual(moveItem(["a"], 3, 0), ["a"]);
    assert.deepEqual(fullOrder(["b", "x"], ["a", "b"]), ["b", "a"]);
  });

  it("sets the default CLI order", () => {
    const config = valid(setDefaultChain(base(), ["claude", "codex", "gemini", "claude"]));
    assert.deepEqual(config.defaultChain, ["claude", "codex", "gemini"]);
  });

  it("sets and clears an agent override without touching other policy keys", () => {
    let text = JSON.stringify({ ...defaultConfig(), agentPolicies: { [A1]: { requires: ["tools"] } } });
    text = setAgentOverride(text, A1, { chain: ["claude", "codex"], preferredProvider: "claude", preferredModel: "claude-opus-5-5" });
    assert.deepEqual(valid(text).agentPolicies[A1], { requires: ["tools"], chain: ["claude", "codex"], preferredProvider: "claude", preferredModel: "claude-opus-5-5" });
    text = setAgentOverride(text, A1, null);
    assert.deepEqual(valid(text).agentPolicies[A1], { requires: ["tools"] });
    text = setAgentOverride(setAgentOverride(base(), A2, { chain: ["codex"] }), A2, null);
    assert.equal(valid(text).agentPolicies[A2], undefined);
  });

  it("drops a preferred model without a preferred provider", () => {
    const text = setAgentOverride(base(), A1, { preferredModel: "claude-opus-5-5" });
    assert.equal(valid(text).agentPolicies[A1], undefined);
  });

  it("edits task rules and keeps capability-only rules and requirements", () => {
    let text = JSON.stringify({ ...defaultConfig(), taskRules: [{ match: "vision", requires: ["images"] }, { match: "design", requires: ["images"], preferProviders: ["codex"] }] });
    text = setTaskRules(text, [{ match: "Design", preferProviders: ["claude"] }, { match: "  ", preferProviders: ["codex"] }, { match: "docs", preferProviders: ["gemini", "claude"] }]);
    assert.deepEqual(valid(text).taskRules, [
      { match: "Design", requires: ["images"], preferProviders: ["claude"] },
      { match: "docs", requires: [], preferProviders: ["gemini", "claude"] },
      { match: "vision", requires: ["images"], preferProviders: [] },
    ]);
    // A saved configuration stores empty preference lists; capability-only rules must survive another edit.
    const saved = JSON.stringify(valid(text));
    assert.deepEqual(valid(setTaskRules(saved, [])).taskRules, [{ match: "vision", requires: ["images"], preferProviders: [] }]);
  });
});
