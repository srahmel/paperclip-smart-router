/** Model detection helpers for the Settings tab. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { defaultConfig, parseConfig } from "../src/core/config.ts";
import { detectable, modelRows, moveUp, parseModelListing, toggleModel, withProviderModels } from "../src/core/models.ts";

describe("model detection", () => {
  it("accepts Paperclip's listing shapes and drops invalid ids", () => {
    assert.deepEqual(parseModelListing([{ id: "gpt-6.2-sol", label: "GPT" }, { value: "gpt-5.6-sol" }, "auto", { id: "bad id; rm" }, { id: "gpt-6.2-sol" }, null]), ["gpt-6.2-sol", "gpt-5.6-sol", "auto"]);
    assert.deepEqual(parseModelListing({ models: [{ id: "claude-opus-5-5" }] }), ["claude-opus-5-5"]);
    assert.deepEqual(parseModelListing({ error: "x" }), []);
  });

  it("lists configured models first, flags unreported ones, then the rest", () => {
    assert.deepEqual(modelRows(["b", "x"], ["a", "b", "c"]), [
      { model: "b", position: 0, detected: true },
      { model: "x", position: 1, detected: false },
      { model: "a", position: null, detected: true },
      { model: "c", position: null, detected: true },
    ]);
  });

  it("toggles and reorders the fallback order", () => {
    assert.deepEqual(toggleModel(["a"], "b"), ["a", "b"]);
    assert.deepEqual(toggleModel(["a", "b"], "a"), ["b"]);
    assert.deepEqual(moveUp(["a", "b", "c"], "c"), ["a", "c", "b"]);
    assert.deepEqual(moveUp(["a", "b"], "a"), ["a", "b"]);
  });

  it("skips providers that do not share the adapter's model list", () => {
    const [codex, , , ollama, paid] = defaultConfig().providers;
    assert.equal(detectable(codex), true);
    assert.equal(detectable(ollama), false);
    assert.equal(detectable(paid), false);
  });

  it("writes only the chosen provider's models into a configuration that still validates", () => {
    const text = JSON.stringify(defaultConfig());
    const next = parseConfig(JSON.parse(withProviderModels(text, "codex", ["gpt-5.6-sol", "gpt-6.2-astra"])));
    assert.deepEqual(next.providers.find((p) => p.id === "codex")!.models, ["gpt-5.6-sol", "gpt-6.2-astra"]);
    assert.deepEqual(next.providers.find((p) => p.id === "claude")!.models, defaultConfig().providers[1].models);
    assert.throws(() => withProviderModels(text, "nope", []), /Unknown provider/);
  });
});
