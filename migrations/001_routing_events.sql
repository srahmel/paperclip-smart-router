CREATE TABLE plugin_smart_router_2f4b9d9bf8.routing_events (
  id text PRIMARY KEY,
  occurred_at timestamptz NOT NULL,
  type text NOT NULL,
  company_id uuid,
  agent_id uuid,
  provider_id text,
  run_id text,
  summary text NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX routing_events_occurred_idx ON plugin_smart_router_2f4b9d9bf8.routing_events (occurred_at DESC);

CREATE INDEX routing_events_company_idx ON plugin_smart_router_2f4b9d9bf8.routing_events (company_id, occurred_at DESC);
