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
  terminalSessionFailure?: { category?: string | null; title?: string | null };
}

const QUOTA_CODES = new Set(["provider_quota", "native_provider_usage_limit", "quota_exceeded", "usage_limit"]);
const AUTH_CODE = /(^|_)(auth_required|unauthorized|not_logged_in|login_required)$|^refresh_token_(reused|expired|invalidated)$/;
const MODEL_CODES = new Set(["model_not_found", "model_unavailable", "unsupported_model"]);
const UNAVAILABLE_CODES = new Set(["gemini_network_unavailable", "provider_unavailable", "adapter_unavailable", "cli_not_found"]);
const TRANSIENT_CODE = /transient_upstream$|^provider_overloaded$|harness_crash$/;
/** Paperclip itself deferred the run until a known reset: informational, not a fault. */
const WAIT_CODES = new Set(["provider_limit_wait"]);
const TASK_PREREQUISITES = new Set(["setup_failed", "issue_dependencies_blocked", "issue_approval_pending"]);

/** Conservative wording fallbacks, used only when no structured code exists. */
const QUOTA_TEXT = /usage limit|quota (?:has been )?(?:exceeded|exhausted)|out of (?:credits|usage)|limit reached for/i;
const RATE_TEXT = /rate.?limit|too many requests|\b429\b/i;
// This is the adapter's own terminal status, not a 429 mentioned in task output.
const ADAPTER_RATE_LIMIT = /^exceeded retry limit,\s*last status:\s*429(?:\s+too many requests)?[.!]?$/i;
/** The provider refused the model itself (e.g. Codex: "model is not supported when using Codex with a ChatGPT account"). */
const MODEL_TEXT = /"code"\s*:\s*"model_not_found"|model (?:is )?not supported|unsupported model|model[^.]{0,60}does not exist|unknown model/i;
const AUTH_TEXT = /not logged in|please (?:log ?in|sign in)|authentication (?:failed|required)|invalid (?:api key|credentials)|token (?:has )?expired/i;

/** Wording of a limit on the whole subscription (e.g. Codex "You've hit your usage limit"). */
const ACCOUNT_TEXT = /\byour usage limit|purchase more credits|upgrade (?:to|your) (?:plan|pro|max)|weekly (?:usage )?limit|5[- ]hour limit/i;
const CLAUDE_ACCOUNT_LIMIT_TITLE = /^you(?:['’]ve| have) hit your 5[- ]hour limit\b/i;
const ACP_TERMINAL_LIMIT = /^ACP agent reported a terminal limit failure\.\r?\n(you(?:['’]ve| have) hit your 5[- ]hour limit[^\r\n]*)/i;

const UNIT_SEC: Record<string, number> = { second: 1, minute: 60, hour: 3600, day: 86400 };

/**
 * Reads a reset time the provider wrote into its message, such as
 * "try again at Dec 13th, 2026 8:43 AM" (host local time) or
 * "try again in 2 hours 5 minutes". Returns null when there is none;
 * nothing is guessed.
 */
export function resetFromText(text: string, now: Date): string | null {
  const at = /(?:try again|resets?|available again)\s+(?:at|on)\s+([A-Z][a-z]{2,8}\.? \d{1,2}(?:st|nd|rd|th)?,? \d{4},? \d{1,2}:\d{2}(?:\s?[AP]M)?)/i.exec(text);
  if (at) {
    const t = Date.parse(at[1].replace(/(\d)(st|nd|rd|th)/i, "$1").replace(/,(?= \d{1,2}:)/, ""));
    if (Number.isFinite(t) && t > now.getTime()) return new Date(t).toISOString();
  }
  const rel = /(?:try again|resets?)\s+in\s+((?:\d+\s*(?:seconds?|minutes?|hours?|days?)[\s,and]*)+)/i.exec(text);
  if (rel) {
    let sec = 0;
    for (const m of rel[1].matchAll(/(\d+)\s*(second|minute|hour|day)s?/gi)) sec += Number(m[1]) * UNIT_SEC[m[2].toLowerCase()];
    if (sec > 0) return new Date(now.getTime() + sec * 1000).toISOString();
  }
  return null;
}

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

export function classifyRunFailure(input: RunFailureInput, now: Date = new Date()): FailureClassification {
  const terminalLimitTitle = input.terminalSessionFailure?.category === "limit"
    ? input.terminalSessionFailure.title ?? ""
    : ACP_TERMINAL_LIMIT.exec(input.error?.trim() ?? "")?.[1] ?? "";
  const result_ = classifyCore(input, terminalLimitTitle);
  if (result_.kind !== "quota_exhausted" && result_.kind !== "rate_limited") return result_;
  const text = `${input.error ?? ""} ${input.providerFailure?.message ?? ""} ${terminalLimitTitle}`;
  return {
    ...result_,
    resetAt: result_.resetAt ?? resetFromText(text, now),
    accountWide: result_.kind === "quota_exhausted" && ACCOUNT_TEXT.test(text),
  };
}

function classifyCore(input: RunFailureInput, terminalLimitTitle: string): FailureClassification {
  const code = (input.errorCode ?? "").trim();
  const family = (input.errorFamily ?? "").trim();
  const category = (input.providerFailure?.category ?? "").trim();
  const resetAt = validIso(input.providerFailure?.retryAt) ?? validIso(input.retryNotBefore);

  if (input.status === "cancelled" && !WAIT_CODES.has(code)) return result("task_failure", null, "run cancelled");
  if (WAIT_CODES.has(code)) return { ...result("provider_wait", resetAt, `errorCode=${code}`), providerFault: false };
  if (TASK_PREREQUISITES.has(code)) return result("task_failure", null, `errorCode=${code}`);

  // 1. Typed provider failure recorded by Paperclip.
  if (category === "quota_exhausted") return result("quota_exhausted", resetAt, `providerFailure.category=${category}`);
  if (category === "rate_limit") return result("rate_limited", resetAt, `providerFailure.category=${category}`);
  if (category === "auth" || category === "authentication") return result("auth_expired", null, `providerFailure.category=${category}`);
  if (category === "unavailable" || category === "network") return result("provider_unavailable", resetAt, `providerFailure.category=${category}`);

  // 2. Adapter error code / family.
  if (QUOTA_CODES.has(code) || family === "provider_quota") return result("quota_exhausted", resetAt, `errorCode=${code || family}`);
  if (AUTH_CODE.test(code) || /^refresh_token_/.test(family)) return result("auth_expired", null, `errorCode=${code || family}`);
  if (input.status === "failed" && code === "acpx_session_init_failed" &&
      input.error?.trim() === "Gemini API key is missing or not configured.") {
    return result("auth_expired", null, "Gemini ACP session initialization: authentication missing or not configured");
  }
  if (MODEL_CODES.has(code)) return result("model_unavailable", null, `errorCode=${code}`);
  if (UNAVAILABLE_CODES.has(code)) return result("provider_unavailable", resetAt, `errorCode=${code}`);
  if (input.status === "failed" && code === "adapter_failed" && !family && !category &&
      ADAPTER_RATE_LIMIT.test(input.error?.trim() ?? "")) {
    return result("rate_limited", resetAt, "adapter retry limit reached (HTTP 429)");
  }
  if (TRANSIENT_CODE.test(code) || family === "transient_upstream") return result("provider_transient", resetAt, `errorCode=${code || family}`);

  if (input.status === "failed" && code === "acpx_turn_failed" && CLAUDE_ACCOUNT_LIMIT_TITLE.test(terminalLimitTitle)) {
    return result("quota_exhausted", resetAt, "ACP terminal session failure: Claude account allowance");
  }

  // 2b. Any other code whose message says the provider refused the model
  // (Paperclip reports this as adapter_failed or configuration_incomplete).
  if (MODEL_TEXT.test(`${input.error ?? ""} ${input.providerFailure?.message ?? ""}`)) {
    return result("model_unavailable", null, `error text (model refused)${code ? `, errorCode=${code}` : ""}`);
  }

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
