/** CLI detection: parsing Paperclip's adapter checks and login-based blocking. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isLocalCli, parseAdapterList, parseLoginSignal, summarizeEnvironmentTest } from "../src/core/cli.ts";
import { makeService } from "./helpers.ts";

describe("CLI detection", () => {
  it("parses the adapter list and drops invalid entries", () => {
    const list = parseAdapterList([{ type: "codex_local", disabled: false, modelsCount: 19 }, { type: "Bad Type" }, null, { type: "http", disabled: true }]);
    assert.deepEqual(list, [{ type: "codex_local", disabled: false, modelsCount: 19 }, { type: "http", disabled: true, modelsCount: 0 }]);
    assert.equal(isLocalCli("gemini_local"), true);
    assert.equal(isLocalCli("http"), false);
  });

  it("parses the quick login signal", () => {
    assert.equal(parseLoginSignal({ status: "absent" }), "absent");
    assert.equal(parseLoginSignal({ status: "present" }), "present");
    assert.equal(parseLoginSignal({ status: "weird" }), "unknown");
    assert.equal(parseLoginSignal(null), "unknown");
  });

  it("shows why a test request was skipped and ignores a missing API key alone", () => {
    const skipped = summarizeEnvironmentTest({ checks: [
      { code: "codex_command_resolvable", level: "info" },
      { code: "codex_openai_api_key_missing", level: "warn", message: "No OPENAI_API_KEY" },
      { code: "codex_hello_probe_skipped_cli_version", level: "info", message: "Skipped hello probe because the installed Codex CLI cannot use the configured model." },
    ] });
    assert.equal(skipped.signedIn, null);
    assert.equal(skipped.replied, null);
    assert.ok(skipped.notes.some((n) => /Skipped hello probe/.test(n)));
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

  it("never blocks Claude on Paperclip's login checks; real runs decide", async () => {
    const { service } = await makeService();
    assert.deepEqual(await service.recordCliLogin("claude_local", "absent", "u1"), []);
    const claude = (await service.overview("c1", [])).providers.find((p) => p.id === "claude")!;
    assert.notEqual(claude.auth, "missing");
  });

  it("trusts the full test for every CLI, and a passing one lifts an expired login", async () => {
    const { service } = await makeService();
    assert.deepEqual(await service.recordCliLogin("claude_local", "absent", "u1", "full_test"), ["claude"]);
    assert.deepEqual(await service.recordCliLogin("claude_local", "present", "u1", "full_test"), ["claude"]);
    const claude = (await service.overview("c1", [])).providers.find((p) => p.id === "claude")!;
    assert.equal(claude.eligible, true);
  });
});
