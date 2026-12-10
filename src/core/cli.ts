/**
 * Interprets Paperclip's own CLI checks for the Providers tab:
 * - the adapter list (which agent types Paperclip supports and has enabled),
 * - the login signal (reads local login state only; no command, no model request),
 * - the full environment test (resolves the command and sends one small
 *   "hello" request, so it runs only when an operator asks for it).
 */

export type LoginSignal = "present" | "absent" | "unknown";

export interface AdapterInfo {
  type: string;
  disabled: boolean;
  modelsCount: number;
}

/** Adapter types that run a CLI on this host, as opposed to gateways, HTTP or plain processes. */
const NON_CLI = new Set(["http", "process", "openclaw_gateway", "hermes_gateway", "cursor_cloud", "paperclip_runner"]);

export function parseAdapterList(raw: unknown): AdapterInfo[] {
  const list = Array.isArray(raw) ? raw : raw && typeof raw === "object" && Array.isArray((raw as { adapters?: unknown }).adapters) ? (raw as { adapters: unknown[] }).adapters : [];
  return list.flatMap((a) => {
    if (!a || typeof a !== "object") return [];
    const r = a as Record<string, unknown>;
    if (typeof r.type !== "string" || !/^[a-z0-9_]{1,64}$/.test(r.type)) return [];
    return [{ type: r.type, disabled: r.disabled === true, modelsCount: typeof r.modelsCount === "number" ? r.modelsCount : 0 }];
  });
}

export const isLocalCli = (type: string) => !NON_CLI.has(type);

/**
 * Adapters whose Paperclip login checks see the same login that real local
 * runs use. For Claude they do not: local runs use the host user's Claude login
 * (~/.claude), while the quick signal checks only a login stored in Paperclip
 * and the environment test runs Claude in a reduced environment. A "not signed
 * in" from those checks must therefore not block Claude; real runs decide.
 */
const RELIABLE_LOGIN_CHECK = new Set(["codex_local"]);

export const loginCheckReliable = (adapterType: string) => RELIABLE_LOGIN_CHECK.has(adapterType);

export function parseLoginSignal(raw: unknown): LoginSignal {
  const status = raw && typeof raw === "object" ? (raw as { status?: unknown }).status : null;
  return status === "present" || status === "absent" ? status : "unknown";
}

export interface CliTestSummary {
  status: string;
  /** The CLI command was found on the host. */
  installed: boolean | null;
  /** A login was found or the test request was accepted. */
  signedIn: boolean | null;
  /** The provider refused the test request because of a usage limit. */
  usageLimited: boolean;
  /** The CLI answered the small test request. */
  replied: boolean | null;
  /** Warnings and errors from Paperclip's checks, for display. */
  notes: string[];
}

/** Summarizes Paperclip's environment test by check code suffix (codex_*, claude_*, gemini_* ...). */
export function summarizeEnvironmentTest(raw: unknown): CliTestSummary {
  const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const checks = Array.isArray(r.checks) ? (r.checks as Array<Record<string, unknown>>) : [];
  const has = (suffix: string) => checks.some((c) => typeof c.code === "string" && c.code.endsWith(suffix));
  const summary: CliTestSummary = {
    status: typeof r.status === "string" ? r.status : "unknown",
    installed: has("_command_resolvable") ? true : has("_command_unresolvable") ? false : null,
    signedIn: null,
    usageLimited: has("_usage_limited") || has("_quota_exhausted"),
    replied: has("_hello_probe_passed") ? true : has("_hello_probe_failed") || has("_hello_probe_timed_out") ? false : null,
    // Warnings, errors, and the reason when Paperclip skipped the test request.
    notes: checks
      .filter((c) => c.level === "warn" || c.level === "error" || (typeof c.code === "string" && c.code.includes("_skipped")))
      .map((c) => String(c.message ?? c.code ?? "").slice(0, 200))
      .filter(Boolean)
      .slice(0, 6),
  };
  // An API key check alone says nothing: the CLI may use a subscription login instead.
  if (has("_hello_probe_auth_required")) summary.signedIn = false;
  if (has("_hello_probe_passed") || summary.usageLimited || has("_native_auth_present") || has("_oauth_token_configured")) summary.signedIn = true;
  return summary;
}
