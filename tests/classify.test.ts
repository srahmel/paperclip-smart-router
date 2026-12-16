/** Error codes taken from the installed Paperclip adapters (codex_local, claude_local, gemini_local). */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { classifyRunFailure, resetFromText } from "../src/core/classify.ts";

const cases: Array<[Record<string, unknown>, string, boolean]> = [
  [{ status: "failed", errorCode: "provider_quota" }, "quota_exhausted", true],
  [{ status: "failed", errorCode: "adapter_failed", error: "exceeded retry limit, last status: 429 Too Many Requests" }, "rate_limited", false],
  [{ status: "failed", errorCode: "adapter_failed", error: "Command failed: 429 Too Many Requests" }, "task_failure", false],
  [{ status: "failed", errorCode: "adapter_failed", error: "curl: exceeded retry limit, last status: 429 Too Many Requests" }, "task_failure", false],
  [{ status: "failed", errorCode: "command_failed", error: "exceeded retry limit, last status: 429 Too Many Requests" }, "task_failure", false],
  [{ status: "cancelled", errorCode: "adapter_failed", error: "exceeded retry limit, last status: 429 Too Many Requests" }, "task_failure", false],
  [{ status: "failed", errorCode: "native_provider_usage_limit" }, "quota_exhausted", true],
  [{ status: "failed", errorFamily: "provider_quota", errorCode: "" }, "quota_exhausted", true],
  [{ status: "failed", providerFailure: { category: "rate_limit", retryAt: "2026-12-10T11:00:00Z" } }, "rate_limited", false],
  [{ status: "failed", errorCode: "claude_auth_required" }, "auth_expired", true],
  [{ status: "failed", errorCode: "gemini_auth_required" }, "auth_expired", true],
  [{ status: "failed", errorCode: "refresh_token_expired" }, "auth_expired", true],
  [{ status: "failed", errorCode: "model_not_found" }, "model_unavailable", true],
  [{ status: "failed", errorCode: "gemini_network_unavailable" }, "provider_unavailable", true],
  [{ status: "failed", errorCode: "codex_transient_upstream" }, "provider_transient", false],
  [{ status: "failed", errorCode: "claude_transient_upstream" }, "provider_transient", false],
  [{ status: "failed", errorCode: "max_turns_exhausted" }, "task_failure", false],
  [{ status: "timed_out", errorCode: null, error: "timeout" }, "task_failure", false],
  [{ status: "cancelled", errorCode: "provider_limit_wait", retryNotBefore: "2026-12-10T11:00:00Z" }, "provider_wait", false],
  [{ status: "cancelled", errorCode: null }, "task_failure", false],
  [{ status: "failed", errorCode: "command_failed", error: "rate limit exceeded in the app under test" }, "task_failure", false],
];

it("classifies adapter error codes and keeps task failures out of failover", () => {
  for (const [input, kind, eligible] of cases) {
    const r = classifyRunFailure(input as never);
    assert.equal(r.kind, kind, JSON.stringify(input));
    assert.equal(r.failoverEligible, eligible, JSON.stringify(input));
  }
});

it("takes the reset only from provider data and never invents one", () => {
  assert.equal(classifyRunFailure({ status: "failed", errorCode: "provider_quota", retryNotBefore: "2026-12-10T15:00:00+01:00" }).resetAt, "2026-12-10T14:00:00.000Z");
  // A reset the provider wrote into its own message counts as provider data.
  const now = new Date("2026-12-10T10:00:00Z");
  assert.equal(classifyRunFailure({ status: "failed", errorCode: "provider_quota", error: "resets in 5 hours" }, now).resetAt, "2026-12-10T15:00:00.000Z");
  assert.equal(classifyRunFailure({ status: "failed", errorCode: "provider_quota", error: "limit reached, try later" }, now).resetAt, null);
  assert.equal(classifyRunFailure({ status: "failed", errorCode: "provider_quota", retryNotBefore: "garbage" }).resetAt, null);
});

describe("limits described in the provider's message", () => {
  const now = new Date("2026-12-11T00:00:00");
  const codex = {
    status: "failed",
    errorCode: "provider_quota",
    error: "ACP agent reported a terminal limit failure.\nError running remote compact task: You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Dec 13th, 2026 8:43 AM.",
  };

  it("reads the reset time and treats the limit as account-wide", () => {
    const c = classifyRunFailure(codex, now);
    assert.equal(c.kind, "quota_exhausted");
    assert.equal(c.accountWide, true);
    assert.equal(c.resetAt, new Date("2026-12-13T08:43:00").toISOString());
  });

  it("reads relative reset times and ignores past or missing ones", () => {
    assert.equal(resetFromText("Rate limited. Try again in 2 hours 5 minutes.", now), new Date(now.getTime() + 7500_000).toISOString());
    assert.equal(resetFromText("try again at Dec 1st, 2026 8:43 AM", now), null);
    assert.equal(resetFromText("You hit a limit.", now), null);
  });

  it("keeps a limit on one model scoped to that model", () => {
    const c = classifyRunFailure({ status: "failed", errorCode: "provider_quota", error: "Quota exceeded for model gpt-5.6-sol." }, now);
    assert.equal(c.accountWide, false);
  });

  it("routes the typed Claude five-hour allowance failure through account-wide failover", () => {
    const input = {
      status: "failed",
      errorCode: "acpx_turn_failed",
      error: "ACP agent reported a terminal limit failure.",
      terminalSessionFailure: {
        category: "limit",
        title: "You've hit your 5-hour limit · resets 5:4***REDACTED***pm (Europe/Berlin)",
      },
    };

    const c = classifyRunFailure(input, now);
    assert.equal(c.kind, "quota_exhausted");
    assert.equal(c.failoverEligible, true);
    assert.equal(c.accountWide, true);
    assert.equal(c.resetAt, null);

    for (const terminalSessionFailure of [
      undefined,
      { category: "limit", title: "Context window limit exceeded" },
      { category: "limit", title: "Configured budget limit reached" },
      { category: "request", title: input.terminalSessionFailure.title },
    ]) {
      assert.equal(classifyRunFailure({ ...input, terminalSessionFailure }, now).failoverEligible, false);
    }
  });
});
