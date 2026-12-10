/** Settings form helpers: results must stay valid configurations. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { defaultConfig, parseConfig } from "../src/core/config.ts";
import { setField, setProviderField, toMinutes, toSeconds, toggleListItem } from "../src/core/form.ts";

const base = () => JSON.stringify(defaultConfig());
const valid = (text: string) => parseConfig(JSON.parse(text));

describe("settings form", () => {
  it("sets mode, timings and budget fields", () => {
    let text = setField(base(), ["mode"], "auto");
    text = setField(text, ["failover", "unknownResetCooldownSec"], toSeconds(45));
    text = setField(text, ["paidApi", "dailyLimitUsd"], 5);
    const c = valid(text);
    assert.equal(c.mode, "auto");
    assert.equal(c.failover.unknownResetCooldownSec, 2700);
    assert.equal(c.paidApi.dailyLimitUsd, 5);
    assert.equal(c.failover.rateLimitCooldownSec, defaultConfig().failover.rateLimitCooldownSec);
  });

  it("sets provider fields and rejects unknown providers", () => {
    let text = setProviderField(base(), "gemini", "enabled", false);
    text = setProviderField(text, "gemini", "capabilities", toggleListItem(["tools"], "connector_tools", true));
    const gemini = valid(text).providers.find((p) => p.id === "gemini")!;
    assert.equal(gemini.enabled, false);
    assert.deepEqual(gemini.capabilities, ["tools", "connector_tools"]);
    assert.throws(() => setProviderField(base(), "nope", "enabled", true), /Unknown provider/);
  });

  it("converts minutes and toggles list items", () => {
    assert.equal(toMinutes(3600), 60);
    assert.equal(toMinutes(90), 1.5);
    assert.equal(toMinutes(undefined), 0);
    assert.equal(toSeconds(-3), 0);
    assert.deepEqual(toggleListItem(["a"], "a", true), ["a"]);
    assert.deepEqual(toggleListItem(["a", "b"], "a", false), ["b"]);
  });

  it("creates missing objects on the way", () => {
    const text = setField(JSON.stringify({ ...defaultConfig(), paidApi: undefined }), ["paidApi", "enabled"], false);
    assert.equal(JSON.parse(text).paidApi.enabled, false);
  });
});
