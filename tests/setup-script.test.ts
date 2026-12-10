/** The cross-platform setup script (scripts/enable-auto-switch.mjs). */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
// @ts-expect-error -- plain ESM script without type declarations
import { enableAutoSwitch, localOrigin, parseArgs } from "../scripts/enable-auto-switch.mjs";

const COMPANY = "2ba2c6a7-1d66-42de-93f2-0af4f0f188fd";
const TOKEN = "pcp_board_test_only_value";

function fakeCli(status = 0) {
  const calls: string[][] = [];
  const runCli = (_dir: string, args: string[]) => {
    calls.push(args);
    return { status, stdout: status === 0 ? `note\n${JSON.stringify({ key: { id: "key-1", token: TOKEN, expiresAt: "2027-03-10T00:00:00Z" } })}` : "" };
  };
  return { calls, runCli };
}

function fakeApi(companies: unknown[] = [{ id: COMPANY, name: "Encurio" }]) {
  const requests: Array<{ method: string; url: string; auth: string; body: unknown }> = [];
  const fetchImpl = async (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
    requests.push({ method: init.method, url, auth: init.headers.Authorization, body: init.body ? JSON.parse(init.body) : null });
    const reply = url.endsWith("/api/companies") ? companies : url.endsWith("/secrets") ? { id: "secret-1" } : { ok: true };
    return { ok: true, status: 200, text: async () => JSON.stringify(reply) };
  };
  return { requests, fetchImpl };
}

describe("setup script", () => {
  it("parses options and accepts only this machine as the API address", () => {
    const o = parseArgs(["--ttl-days", "30", "--company-id", COMPANY, "--api-base=http://localhost:3100/x"]);
    assert.equal(o.ttlDays, 30);
    assert.equal(o.apiBase, "http://localhost:3100");
    assert.throws(() => parseArgs(["--ttl-days", "400"]), /1 to 365/);
    assert.throws(() => parseArgs(["--company-id", "nope"]), /UUID/);
    assert.throws(() => parseArgs(["--bogus"]), /Unknown option/);
    assert.throws(() => localOrigin("http://srahmel-amd.example.ts.net:3100"), /this machine/);
    assert.throws(() => localOrigin("http://user:pw@127.0.0.1:3100"), /this machine/);
    assert.deepEqual(parseArgs(["--help"]), { help: true });
  });

  it("creates the key, stores it as a secret and binds it, without printing it", async () => {
    const cli = fakeCli();
    const api = fakeApi();
    const lines: string[] = [];
    const result = await enableAutoSwitch(parseArgs([]), { runCli: cli.runCli, fetchImpl: api.fetchImpl, log: (l: string) => lines.push(l) });
    assert.deepEqual(result, { keyId: "key-1", secretId: "secret-1", companyId: COMPANY });
    assert.deepEqual(cli.calls[0].slice(0, 3), ["token", "board", "create"]);
    assert.ok(!cli.calls.flat().includes(TOKEN), "the key is never on a command line");
    assert.deepEqual(api.requests.map((r) => `${r.method} ${new URL(r.url).pathname}`), ["GET /api/companies", `POST /api/companies/${COMPANY}/secrets`, "POST /api/plugins/srahmel.smart-router/config"]);
    assert.ok(api.requests.every((r) => r.auth === `Bearer ${TOKEN}` && r.url.startsWith("http://127.0.0.1:3100/")));
    assert.equal((api.requests[1].body as { value: string }).value, TOKEN);
    assert.deepEqual((api.requests[2].body as { configJson: unknown }).configJson, { paperclipApiBase: "http://127.0.0.1:3100", paperclipApiKey: { type: "secret_ref", secretId: "secret-1" } });
    assert.ok(!lines.join("\n").includes(TOKEN), "the key never appears in the output");
  });

  it("asks for a company when the key sees several, and says how to revoke the new key", async () => {
    const api = fakeApi([{ id: COMPANY, name: "A" }, { id: "00000000-0000-4000-8000-000000000000", name: "B" }]);
    await assert.rejects(enableAutoSwitch(parseArgs([]), { runCli: fakeCli().runCli, fetchImpl: api.fetchImpl, log: () => {} }), /--company-id.*token board revoke key-1/);
  });

  it("explains a missing CLI login without echoing CLI output", async () => {
    await assert.rejects(enableAutoSwitch(parseArgs([]), { runCli: fakeCli(1).runCli, fetchImpl: fakeApi().fetchImpl, log: () => {} }), /auth login --instance-admin/);
  });
});
