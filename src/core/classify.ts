import type { FailureClassification, FailureKind } from "./types.ts";

/**
 * Inputs come from Paperclip's own run record: the adapter-assigned error
 * code, the adapter error family, the typed provider failure and the reset
 * time the adapter parsed from the provider. The router never invents a
 * reset; a missing one is returned as null.
 */
export interface RunFailureInput {
  status: string;
  errorCode?: string | null;
  error?: string | null;
  errorFamily?: string | null;
  retryNotBefore?: string | null;
  providerFailure?: { category?: string | null; retryAt?: string | null; message?: string | null } | null;
}

const QUOTA_CODES = new Set(["provider_quota", "native_provider_usage_limit", "quota_exceeded", "usage_limit"]);
const AUTH_CODE = /(^|_)(auth_required|unauthorized|not_logged_in|login_required)$|^refresh_token_(reused|expired|invalidated)$/;
const MODEL_CODES = new Set(["model_not_found", "model_unavailable", "unsupported_model"]);
const UNAVAILABLE_CODES = new Set(["gemini_network_unavailable", "provider_unavailable", "adapter_unavailable", "cli_not_found"]);
const TRANSIENT_CODE = /transient_upstream$|^provider_overloaded$|harness_crash$/;
/** Paperclip itself deferred the run until a known reset: informational, not a fault. */
const WAIT_CODES = new Set(["provider_limit_wait"]);

/** Conservative wording fallbacks, used only when no structured code exists. */
const QUOTA_TEXT = /usage limit|quota (?:has been )?(?:exceeded|exhausted)|out of (?:credits|usage)|limit reached for/i;
const RATE_TEXT = /rate.?limit|too many requests|\b429\b/i;
const AUTH_TEXT = /not logged in|please (?:log ?in|sign in)|authentication (?:failed|required)|invalid (?:api key|credentials)|token (?:has )?expired/i;

function validIso(value: string | null | undefined): string | null {
  if (!value) return null;
  const t = Date.parse(value);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

function result(kind: FailureKind, resetAt: string | null, evidence: string): FailureClassification {
  const failoverEligible =
    kind === "quota_exhausted" || kind === "auth_expired" || kind === "provider_unavailable" || kind === "model_unavailable";
  const providerFault = failoverEligible || kind === "rate_limited" || kind === "provider_transient";
  return { kind, failoverEligible, providerFault, resetAt, evidence };
}

export function classifyRunFailure(input: RunFailureInput): FailureClassification {
  const code = (input.errorCode ?? "").trim();
  const family = (input.errorFamily ?? "").trim();
  const category = (input.providerFailure?.category ?? "").trim();
  const resetAt = validIso(input.providerFailure?.retryAt) ?? validIso(input.retryNotBefore);

  if (input.status === "cancelled" && !WAIT_CODES.has(code)) return result("task_failure", null, "run cancelled");
  if (WAIT_CODES.has(code)) return { ...result("provider_wait", resetAt, `errorCode=${code}`), providerFault: false };

  // 1. Typed provider failure recorded by Paperclip.
  if (category === "quota_exhausted") return result("quota_exhausted", resetAt, `providerFailure.category=${category}`);
  if (category === "rate_limit") return result("rate_limited", resetAt, `providerFailure.category=${category}`);
  if (category === "auth" || category === "authentication") return result("auth_expired", null, `providerFailure.category=${category}`);
  if (category === "unavailable" || category === "network") return result("provider_unavailable", resetAt, `providerFailure.category=${category}`);

  // 2. Adapter error code / family.
  if (QUOTA_CODES.has(code) || family === "provider_quota") return result("quota_exhausted", resetAt, `errorCode=${code || family}`);
  if (AUTH_CODE.test(code) || /^refresh_token_/.test(family)) return result("auth_expired", null, `errorCode=${code || family}`);
  if (MODEL_CODES.has(code)) return result("model_unavailable", null, `errorCode=${code}`);
  if (UNAVAILABLE_CODES.has(code)) return result("provider_unavailable", resetAt, `errorCode=${code}`);
  if (TRANSIENT_CODE.test(code) || family === "transient_upstream") return result("provider_transient", resetAt, `errorCode=${code || family}`);

  // 3. Wording fallback, only when the adapter gave no structured code.
  if (!code && !family) {
    const text = `${input.error ?? ""} ${input.providerFailure?.message ?? ""}`;
    if (QUOTA_TEXT.test(text)) return result("quota_exhausted", resetAt, "error text (quota wording)");
    if (RATE_TEXT.test(text)) return result("rate_limited", resetAt, "error text (rate-limit wording)");
    if (AUTH_TEXT.test(text)) return result("auth_expired", null, "error text (authentication wording)");
  }

  // Timeouts, failed commands, wrong results and unknown errors belong to the
  // task, not the provider: they never trigger a provider switch.
  if (input.status === "timed_out") return result("task_failure", null, "run timed out");
  if (code || family) return result("task_failure", null, `errorCode=${code || family}`);
  return result("unknown", null, "no structured provider signal");
}
