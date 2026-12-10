/** CLI detection: parsing Paperclip's adapter checks and login-based blocking. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isLocalCli, parseAdapterList, parseLoginSignal, summarizeEnvironmentTest, trustedLoginSignal } from "../src/core/cli.ts";
import { makeService } from "./helpers.ts";

describe("CLI detection", () => {
  it("parses the adapter list and drops invalid entries", () => {
    const list = parseAdapterList([{ type: "codex_local", disabled: false, modelsCount: 19 }, { type: "Bad Type" }, null, { type: "http", disabled: true }]);
    assert.deepEqual(list, [{ type: "codex_local", disabled: false, modelsCount: 19 }, { type: "http", disabled: true, modelsCount: 0 }]);
    assert.equal(isLocalCli("gemini_local"), true);
    assert.equal(isLocalCli("http"), false);
  });

  it("trusts a missing login only where Paperclip checks the host CLI", () => {
    assert.equal(parseLoginSignal({ status: "absent" }), "absent");
    assert.equal(parseLoginSignal({ status: "weird" }), "unknown");
    assert.equal(trustedLoginSignal("codex_local", "absent"), "absent");
    assert.equal(trustedLoginSignal("claude_local", "absent"), "unknown");
    assert.equal(trustedLoginSignal("claude_local", "present"), "present");
  });

  it("summarizes the full environment test", () => {
    const ok = summarizeEnvironmentTest({ status: "pass", checks: [{ code: "claude_command_resolvable", level: "info" }, { code: "claude_hello_probe_passed", level: "info" }] });
    assert.deepEqual([ok.installed, ok.signedIn, ok.replied, ok.usageLimited], [true, true, true, false]);
    const noAuth = summarizeEnvironmentTest({ status: "fail", checks: [{ code: "gemini_command_resolvable", level: "info" }, { code: "gemini_hello_probe_auth_required", level: "warn", message: "Sign in" }] });
    assert.deepEqual([noAuth.installed, noAuth.signedIn, noAuth.notes], [true, false, ["Sign in"]]);
    const limited = summarizeEnvironmentTest({ status: "warn", checks: [{ code: "claude_hello_probe_usage_limited", level: "warn", message: "limit" }] });
    assert.deepEqual([limited.signedIn, limited.usageLimited], [true, true]);
    const missing = summarizeEnvironmentTest({ checks: [{ code: "codex_command_unresolvable", level: "error", message: "not found" }] });
    assert.equal(missing.installed, false);
  });

  it("blocks a CLI without a login and lifts only that block", async () => {
    const { service } = await makeService();
    assert.deepEqual(await service.recordCliLogin("codex_local", "absent", "u1"), ["codex"]);
    let codex = (await service.overview("c1", [])).providers.find((p) => p.id === "codex")!;
    assert.equal(codex.eligible, false);
    assert.equal(codex.auth, "missing");
    // Repeating the same signal changes nothing; "unknown" never lifts the block.
    assert.deepEqual(await service.recordCliLogin("codex_local", "absent", "u1"), []);
    assert.deepEqual(await service.recordCliLogin("codex_local", "unknown", "u1"), []);
    assert.deepEqual(await service.recordCliLogin("codex_local", "present", "u1"), ["codex"]);
    codex = (await service.overview("c1", [])).providers.find((p) => p.id === "codex")!;
    assert.equal(codex.eligible, true);
    // "present" does not override an expired login reported by a real run.
    assert.deepEqual(await service.recordCliLogin("claude_local", "present", "u1"), []);
  });
});
