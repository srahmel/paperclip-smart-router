import { defaultConfig } from "../src/core/config.ts";
import { RouterService, type AgentSnapshot } from "../src/core/service.ts";
import { MemoryStore } from "../src/core/store.ts";
import type { RouterConfig, RoutingEvent } from "../src/core/types.ts";

export const COMPANY = "11111111-1111-4111-8111-111111111111";
export const T0 = new Date("2026-12-10T10:00:00.000Z");

export function agentId(n: number): string {
  return `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, "0")}`;
}

export function codexAgent(n = 1, extra: Partial<AgentSnapshot> = {}): AgentSnapshot {
  return { id: agentId(n), companyId: COMPANY, name: `Agent ${n}`, adapterType: "codex_local", adapterConfig: { model: "gpt-6.2-sol" }, ...extra };
}
export function claudeAgent(n = 1): AgentSnapshot {
  return { id: agentId(n), companyId: COMPANY, name: `Agent ${n}`, adapterType: "claude_local", adapterConfig: { model: "claude-sonnet-5-5" } };
}

export class Clock {
  t = T0.getTime();
  now = () => new Date(this.t);
  advance(sec: number) {
    this.t += sec * 1000;
  }
}

/** Scenario tests treat each subscription as one quota pool unless a test opts into model failover. */
export const subscriptionWide = (c: RouterConfig): RouterConfig => ({ ...c, providers: c.providers.map((p) => ({ ...p, modelFailover: false })) });

export async function makeService(configPatch: (c: RouterConfig) => RouterConfig = (c) => c, store = new MemoryStore(), clock = new Clock(), base: (c: RouterConfig) => RouterConfig = subscriptionWide) {
  const sink: RoutingEvent[] = [];
  const logs: string[] = [];
  let n = 0;
  const service = new RouterService({
    store,
    now: clock.now,
    newId: () => `id-${++n}`,
    onEvent: async (e) => {
      sink.push(e);
    },
    log: (level, message, meta) => logs.push(JSON.stringify({ level, message, meta })),
  });
  await service.saveConfig(configPatch(base(defaultConfig())), null);
  return { service, store, clock, sink, logs };
}

export const quotaFailure = (runId: string, extra: Record<string, unknown> = {}) => ({
  companyId: COMPANY,
  runId,
  issueId: "issue-1",
  status: "failed",
  errorCode: "provider_quota",
  error: "Quota exceeded for this model.",
  ...extra,
});
