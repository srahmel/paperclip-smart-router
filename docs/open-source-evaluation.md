# Open-source gateway evaluation

Evaluation date: 2026-12-10. Scope: whether an existing open-source gateway should provide provider routing for Paperclip agents.

## Method

| Activity | Performed |
| --- | --- |
| Shallow clone (`--depth 200`) of CLIProxyAPI in an isolated scratch directory outside all project repositories | Yes |
| `git log`, `git shortlog -sn`, `git tag`, source grep | Yes |
| GitHub metadata of all four projects (read-only API) | Yes |
| Provider policy pages and press coverage | Yes |
| `go vet`, `go test`, `govulncheck` | **No** – Go is not installed on the evaluation host and was intentionally not installed |
| Running any gateway, entering credentials, logging in | **No** |

All code findings are from reading source. CliRelay, ccs and LiteLLM were assessed from their repositories and code search without cloning.

Evaluated CLIProxyAPI commit: `8aaf875c8dddf577d47f57b01206bdffa255ddbb` (tag v8.1.20, 2026-12-10).

## CLIProxyAPI (router-for-me/CLIProxyAPI) – primary candidate

- Go module `github.com/router-for-me/CLIProxyAPI/v8`, MIT. About 2,800 Go files, roughly 1,765 of them tests, many named after single regression issues.
- Structure: `cmd/server`; OAuth flows in `internal/auth/{claude,codex,antigravity,googleultra,…}`; one executor per provider in `internal/runtime/executor`; wire-format translators in `internal/translator`; credential selection, cooldown and session affinity in `sdk/cliproxy/auth` ("conductor"); optional Redis cluster control plane; in-process native plugin host.
- Activity: near-daily releases (v8.1.0 on 2026-11-22 to v8.1.20 on 2026-12-10). One maintainer authored about 82 % of the last 514 commits.

### What the implementation actually does

| Area | Finding | Evidence |
| --- | --- | --- |
| Claude auth | Uses Claude Code's OAuth client ID and Claude Code scopes; mirrors Claude Code's role lookup | `internal/auth/claude/anthropic_auth.go:25-40` |
| Claude traffic | "Cloaking" is on by default for non-Claude-Code clients: synthetic user id, reproduced build fingerprint, `x-anthropic-billing-header` with `cc_entrypoint=cli`, Claude Code User-Agent, copied TLS ClientHello | `internal/runtime/executor/claude_executor_cloaking.go`, `helps/claude_device_profile.go:23`, `helps/utls_client.go:199-204`, `config.example.yaml:596-599` |
| Codex auth | Uses the Codex CLI client ID and redirect; hard-coded `codex-tui … Mac OS` User-Agent and `codex_cli_rs` originator | `internal/auth/codex/openai_auth.go:26-31`, `codex_executor_request.go:32`, `internal/api/server_routes.go:491` |
| Codex (compliant path) | A separate "Sign in with ChatGPT" flow identifies itself honestly as CLIProxyAPI | `internal/auth/codex/siwc_auth.go:24-38` |
| Google | Embeds a third-party IDE's OAuth client id and secret and tracks its updater to keep spoofed versions current; Gemini CLI tokens accepted as imported files | `internal/auth/antigravity/constants.go`, `internal/misc/antigravity_version.go` |
| Exposure | Every logged-in subscription becomes a generic OpenAI/Claude/Gemini-compatible endpoint; accounts can be pooled (round-robin, fill-first) | `config.example.yaml:200`, `sdk/cliproxy/auth/selector*.go` |
| Credential storage | OAuth tokens as plaintext JSON (`0600`, which has no ACL effect on Windows); optional replication to git, Postgres or object storage | `sdk/auth/filestore.go:152`, `internal/store/` |
| Outbound traffic besides providers | Model catalogs from GitHub with a maintainer domain fallback; management UI JavaScript auto-downloaded and auto-updated; version checks; plugin store; public-IP lookups | `internal/registry/model_updater.go:20-21`, `internal/managementasset/updater.go:30-31`, `internal/util/ssh_helper.go:19-21` |
| Telemetry | No dedicated telemetry endpoint found | – |
| Routing/quota | Quota from response headers and 429 `retryDelay`; 60 s default cooldown for 429/408/5xx, optionally persisted; per-credential concurrency | `sdk/cliproxy/auth/quota_signals.go`, `conductor.go:100`, `conductor_cooldown.go` |
| Streaming/tools | Extensive SSE/websocket and tool-call translation; a large part exists to keep the impersonation working | `internal/translator` |
| Defaults | Listens on all interfaces; example config ships placeholder API keys | `config.example.yaml:32,159-162` |
| Dependencies | Pre-release core modules (go-git v6 alpha, moego alpha), old miekg/dns; utls for TLS fingerprinting. **Not scanned** (no govulncheck) | `go.mod` |
| Build/upgrade | Multi-stage Dockerfile without digest-pinned base images; rollback = redeploy older tag, which often breaks when providers change | `Dockerfile`, `.github/workflows/release.yaml` |

The documented functionality exists, but its central mechanism is client impersonation.

## CliRelay (kittors/CliRelay)

Self-described "heavily extended fork of CLIProxyAPI" (Go, MIT, v0.7.0 on 2026-12-03). Inherits the impersonation code and adds multi-tenant operation and import of Claude session keys and Codex/Antigravity refresh tokens. Same compliance problems plus credential intermediation for multiple users.

## ccs (kaitranntt/ccs)

TypeScript profile switcher for Claude Code, Codex and others (MIT, very active, effectively one maintainer). For OAuth providers it downloads and runs CLIProxyAPI binaries from GitHub releases at runtime (`src/cliproxy/binary-manager.ts`). API-key profiles alone are harmless but not needed by Paperclip.

## LiteLLM (BerriAI/litellm)

Python/Rust gateway (MIT except `enterprise/`), large active team. Primary model is official provider API keys with routing, fallbacks, budgets and logging – a legitimate paid-API backend. It can also forward Claude Code OAuth bearer tokens; that mode must not be used. PyPI releases were compromised in 2026 (1.82.7/1.82.8 confirmed by several security vendors), so any use requires exact version pins, hash-locked installs or digest-pinned images and a release delay.

## Provider compliance

| Provider | Supported for automation | Not permitted |
| --- | --- | --- |
| Anthropic | Unmodified Claude Code binary signed in by the account owner; API keys (Console, Bedrock, Vertex) | Collecting, storing or intermediating Claude.ai credentials or session tokens; routing requests through Free/Pro/Max plan credentials for others; disguising clients ([Claude Code legal and compliance](https://code.claude.com/docs/en/legal-and-compliance)) |
| OpenAI | Official `codex` CLI with the owner's login; API keys; Sign in with ChatGPT for the own account ([Codex auth](https://developers.openai.com/codex/auth), [SIWC terms](https://openai.com/policies/sign-in-with-chatgpt-terms/)) | Impersonating another application, token pooling or sharing |
| Google | Unmodified Gemini CLI (headless or ACP); AI Studio / Vertex API keys ([Gemini CLI ToS](https://github.com/google-gemini/gemini-cli/blob/main/docs/resources/tos-privacy.md)) | Using Gemini CLI / Antigravity OAuth in third-party tools or as a raw model proxy; pooling |

## Recommendation

| Project | Decision | Reason |
| --- | --- | --- |
| CLIProxyAPI | **Reject** | Impersonation and reuse of official client IDs are core and default-on; violates Anthropic and Google terms and risks account suspension without notice. Isolation does not help, because the violation is in the traffic sent to providers. Plaintext tokens, self-updating remote UI code, single-maintainer concentration. |
| CliRelay | **Reject** | Same code plus multi-tenant token import. |
| ccs | **Reject** | OAuth value comes from a runtime-downloaded CLIProxyAPI binary. |
| LiteLLM | **Optional, isolated, later phase** | Only with official API keys, OAuth passthrough disabled, pinned and hash-verified build, loopback binding, keys in a secret store. Not required for the MVP. |

Subscriptions are therefore used only by letting Paperclip run the official, unmodified `codex`, `claude` and `gemini` CLIs under the owner's own login, without pooling. See [ADR 001](adr/001-routing-architecture.md).
