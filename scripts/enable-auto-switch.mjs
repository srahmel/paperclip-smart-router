#!/usr/bin/env node
/**
 * Enables automatic switching for the Smart Router plugin (Linux, macOS and Windows).
 *
 * 1. Creates a dedicated, expiring Paperclip board API key with the Paperclip CLI.
 * 2. Stores it as a Paperclip secret in the company.
 * 3. Binds that secret to the plugin's instance settings.
 *
 * The key is never printed, logged or passed on a command line. Run it from
 * the Paperclip checkout (or pass --paperclip-dir) after signing in once:
 *
 *   pnpm paperclipai auth login --instance-admin
 *   node /path/to/paperclip-smart-router/scripts/enable-auto-switch.mjs --ttl-days 90
 *
 * Options:
 *   --paperclip-dir <dir>  Paperclip checkout that provides `pnpm paperclipai` (default: current directory)
 *   --api-base <url>       Paperclip API on this machine (default: http://127.0.0.1:3100)
 *   --company-id <uuid>    Company to configure (default: the only company the key can see)
 *   --ttl-days <1-365>     Key lifetime in days (default: 90)
 *   --plugin-key <key>     Plugin key (default: srahmel.smart-router)
 */
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class SetupError extends Error {}

export function parseArgs(argv) {
  const options = { paperclipDir: process.cwd(), apiBase: "http://127.0.0.1:3100", companyId: null, ttlDays: 90, pluginKey: "srahmel.smart-router" };
  const names = { "--paperclip-dir": "paperclipDir", "--api-base": "apiBase", "--company-id": "companyId", "--ttl-days": "ttlDays", "--plugin-key": "pluginKey" };
  for (let i = 0; i < argv.length; i++) {
    const [flag, inline] = argv[i].split(/=(.*)/s, 2);
    if (flag === "--help" || flag === "-h") return { help: true };
    const name = names[flag];
    if (!name) throw new SetupError(`Unknown option ${flag}. Use --help.`);
    const value = inline ?? argv[++i];
    if (value === undefined) throw new SetupError(`${flag} needs a value.`);
    options[name] = value;
  }
  options.ttlDays = Number(options.ttlDays);
  if (!Number.isInteger(options.ttlDays) || options.ttlDays < 1 || options.ttlDays > 365) throw new SetupError("--ttl-days must be a whole number from 1 to 365.");
  if (options.companyId && !UUID.test(options.companyId)) throw new SetupError("--company-id must be a UUID.");
  if (!/^[a-z0-9][a-z0-9._-]{0,99}$/i.test(options.pluginKey)) throw new SetupError("--plugin-key is not a valid plugin key.");
  options.apiBase = localOrigin(options.apiBase);
  return options;
}

/** Only an http(s) address on this machine is accepted; the key must never leave the host. */
export function localOrigin(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new SetupError("--api-base is not a valid URL.");
  }
  if (!["http:", "https:"].includes(url.protocol) || !LOCAL_HOSTS.has(url.hostname) || url.username || url.password) {
    throw new SetupError("--api-base must point to this machine (127.0.0.1, localhost or ::1).");
  }
  return url.origin;
}

/** Runs `pnpm -s paperclipai <args>` in the Paperclip checkout and returns stdout. */
export function runPaperclipCli(paperclipDir, args) {
  const result = spawnSync("pnpm", ["-s", "paperclipai", ...args], {
    cwd: paperclipDir,
    encoding: "utf8",
    // pnpm is a .cmd shim on Windows; the arguments are fixed values, not user text.
    shell: process.platform === "win32",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error) throw new SetupError(`Could not run the Paperclip CLI in ${paperclipDir}: ${result.error.message}`);
  return { status: result.status ?? 1, stdout: result.stdout ?? "" };
}

export async function enableAutoSwitch(options, { runCli = runPaperclipCli, fetchImpl = fetch, log = console.log } = {}) {
  const { paperclipDir, apiBase, ttlDays, pluginKey } = options;
  let token = null;
  try {
    log(`Creating a dedicated board API key (expires in ${ttlDays} days)...`);
    const created = runCli(paperclipDir, ["token", "board", "create", "--name", "smart-router-auto-switch", "--ttl-days", String(ttlDays), "--api-base", apiBase, "--json"]);
    const start = created.stdout.indexOf("{");
    // Never echo the CLI output: on success it contains the key.
    if (created.status !== 0 || start < 0) throw new SetupError(`Could not create the key. Sign in first: pnpm paperclipai auth login --instance-admin --api-base ${apiBase}`);
    let parsed;
    try {
      parsed = JSON.parse(created.stdout.slice(start));
    } catch {
      throw new SetupError("The Paperclip CLI returned an unexpected answer.");
    }
    const key = parsed.key ?? parsed;
    token = typeof key.token === "string" ? key.token : null;
    if (!token) throw new SetupError("The Paperclip CLI did not return a key.");

    const call = async (method, path, body) => {
      const response = await fetchImpl(`${apiBase}${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        redirect: "error",
      });
      const text = await response.text();
      if (!response.ok) {
        let message = `HTTP ${response.status}`;
        try {
          const data = JSON.parse(text);
          if (typeof data?.error === "string") message = `${message}: ${data.error.slice(0, 200)}`;
        } catch {}
        throw new SetupError(`${method} ${path} failed (${message}).`);
      }
      return text ? JSON.parse(text) : null;
    };
    const revokeHint = `The new key ${key.id} was created; revoke it with: pnpm paperclipai token board revoke ${key.id}`;

    let companyId = options.companyId;
    if (!companyId) {
      const list = await call("GET", "/api/companies");
      const companies = Array.isArray(list) ? list : (list?.companies ?? []);
      if (companies.length !== 1) {
        for (const c of companies) log(`  ${c.id}  ${c.name}`);
        throw new SetupError(`Found ${companies.length} companies. Re-run with --company-id <id>. ${revokeHint}`);
      }
      companyId = companies[0].id;
    }

    try {
      log("Storing the key as a Paperclip secret...");
      const secret = await call("POST", `/api/companies/${encodeURIComponent(companyId)}/secrets`, {
        name: `Smart Router API key (${new Date().toISOString().slice(0, 10)})`,
        description: `Board API key ${key.id} used by the Smart Router plugin for automatic model and CLI switching. Expires ${key.expiresAt}.`,
        value: token,
      });

      log("Binding the secret to the Smart Router plugin settings...");
      await call("POST", `/api/plugins/${encodeURIComponent(pluginKey)}/config`, {
        companyId,
        configJson: { paperclipApiBase: apiBase, paperclipApiKey: { type: "secret_ref", secretId: secret.id } },
      });

      log("");
      log(`Done. Key id: ${key.id}, expires: ${key.expiresAt}, secret id: ${secret.id}`);
      log('Set the router mode to "auto" on the Smart Router settings page to switch automatically.');
      return { keyId: key.id, secretId: secret.id, companyId };
    } catch (err) {
      if (err instanceof SetupError) throw new SetupError(`${err.message} ${revokeHint}`);
      throw err;
    }
  } finally {
    token = null;
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) {
      console.log("Usage: node scripts/enable-auto-switch.mjs [--paperclip-dir <dir>] [--api-base <url>] [--company-id <uuid>] [--ttl-days <1-365>] [--plugin-key <key>]");
    } else {
      await enableAutoSwitch(options);
    }
  } catch (err) {
    console.error(err instanceof SetupError ? err.message : `Unexpected error: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}
