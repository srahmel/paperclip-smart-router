/** Error codes taken from the installed Paperclip adapters (codex_local, claude_local, gemini_local). */
import assert from "node:assert/strict";
import { it } from "node:test";
import { classifyRunFailure } from "../src/core/classify.ts";

const cases: Array<[Record<string, unknown>, string, boolean]> = [
  [{ status: "failed", errorCode: "provider_quota" }, "quota_exhausted", true],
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
  assert.equal(classifyRunFailure({ status: "failed", errorCode: "provider_quota", error: "resets in 5 hours" }).resetAt, null);
  assert.equal(classifyRunFailure({ status: "failed", errorCode: "provider_quota", retryNotBefore: "garbage" }).resetAt, null);
});
