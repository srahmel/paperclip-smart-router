# Changelog

## 0.1.1 – 2026-12-10

- Fixed: a provider that is disabled for fallback selection (such as the default local Ollama entry) no longer triggers failover recommendations for agents that deliberately run on it.

## 0.1.0 – 2026-12-10

First MVP release.

- Classifies provider quota, rate-limit, authentication, model and availability failures from Paperclip run records. Task failures are kept separate.
- Shared per-subscription quota and cooldown state, a provider circuit breaker and automatic reactivation after cooldowns. Reset times are never invented.
- Deterministic, capability-aware fallback selection with seven routing strategies, per-agent policies and task rules.
- Operator-confirmed failover and restore through Paperclip's revisioned agent configuration API, with anti-flapping holds. Running tasks are never interrupted.
- Action ledger agent tools with reconciliation of ambiguous external actions.
- Paid-API budget reservations (paid fallback disabled by default).
- Smart Router page, sidebar link and dashboard widget; versioned configuration editor.
- Redacted routing audit log in the plugin database namespace.
