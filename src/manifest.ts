import type { PaperclipPluginManifestV1 } from "@paperclipai/plugin-sdk";
import pkg from "../package.json" with { type: "json" };

export const PLUGIN_ID = "srahmel.smart-router";
export const ROUTE = "smart-router";
export const JOB_MAINTENANCE = "maintenance";
export const TOOL_BEGIN = "action_ledger_begin";
export const TOOL_COMPLETE = "action_ledger_complete";
export const TOOL_CHECK = "action_ledger_check";

const ledgerKey = {
  type: "string",
  pattern: "^[A-Za-z0-9._:-]{1,120}$",
  description: "Stable idempotency key for this external action, e.g. send-offer-HUM-123.",
};
const issueId = { type: "string", description: "The issue (task) this action belongs to." };

const manifest: PaperclipPluginManifestV1 = {
  id: PLUGIN_ID,
  apiVersion: 1,
  version: pkg.version,
  displayName: "Smart Router",
  description:
    "Detects subscription quota, rate-limit, authentication and availability failures from Paperclip runs, keeps shared provider cooldowns, moves agents to the next model or CLI when a limit is reached (automatically or after confirmation) and returns them when the limit resets, always through Paperclip's revisioned agent configuration.",
  author: "srahmel",
  categories: ["automation", "ui"],
  capabilities: [
    "companies.read",
    "agents.read",
    "issues.read",
    "issues.update",
    "issue.comments.create",
    "events.subscribe",
    "jobs.schedule",
    "plugin.state.read",
    "plugin.state.write",
    "database.namespace.read",
    "database.namespace.write",
    "database.namespace.migrate",
    "activity.log.write",
    "secrets.read-ref",
    "agent.tools.register",
    "ui.page.register",
    "ui.sidebar.register",
    "ui.dashboardWidget.register",
  ],
  entrypoints: { worker: "./dist/worker.js", ui: "./dist/ui" },
  instanceConfigSchema: {
    type: "object",
    properties: {
      paperclipApiBase: {
        type: "string",
        title: "Paperclip API address",
        description: "Address of this Paperclip instance. Only 127.0.0.1, ::1 or localhost are accepted.",
        default: "http://127.0.0.1:3100",
      },
      paperclipApiKey: {
        type: "string",
        format: "secret-ref",
        title: "Paperclip API key for automatic switching",
        description:
          "A dedicated board API key stored as a Paperclip secret. Used only to change an agent's model or CLI, roll back to a recorded configuration and retry the interrupted run. Leave empty to keep switching manual.",
      },
    },
    additionalProperties: false,
  },
  database: {
    namespaceSlug: "smart_router",
    migrationsDir: "migrations",
    coreReadTables: ["heartbeat_runs"],
  },
  jobs: [
    {
      jobKey: JOB_MAINTENANCE,
      displayName: "Provider cooldown maintenance",
      description: "Reactivates models and CLIs whose cooldown expired, applies pending automatic switches and prunes bounded history. Sends no provider requests.",
      schedule: "* * * * *",
    },
  ],
  tools: [
    {
      name: TOOL_BEGIN,
      displayName: "Begin external action",
      description:
        "Call before an external side effect (email, record change, payment, deletion, git push, deployment, API mutation). Returns proceed, already_completed (do not repeat) or reconcile_required (stop and ask a person).",
      parametersSchema: {
        type: "object",
        additionalProperties: false,
        required: ["issueId", "key", "kind", "summary"],
        properties: {
          issueId,
          key: ledgerKey,
          kind: {
            type: "string",
            enum: ["email", "external_record", "payment", "database_write", "file_deletion", "git", "deployment", "api_mutation", "other"],
          },
          summary: { type: "string", maxLength: 300 },
        },
      },
    },
    {
      name: TOOL_COMPLETE,
      displayName: "Complete external action",
      description: "Record the verified outcome of an action started with action_ledger_begin. Use unknown when the result cannot be verified.",
      parametersSchema: {
        type: "object",
        additionalProperties: false,
        required: ["issueId", "key", "outcome"],
        properties: {
          issueId,
          key: ledgerKey,
          outcome: { type: "string", enum: ["succeeded", "failed", "unknown"] },
          reference: { type: "string", maxLength: 200, description: "Non-secret reference such as a message or record id." },
        },
      },
    },
    {
      name: TOOL_CHECK,
      displayName: "Check external actions",
      description: "List recorded external actions for an issue before repeating any work after an interruption or provider switch.",
      parametersSchema: {
        type: "object",
        additionalProperties: false,
        required: ["issueId"],
        properties: { issueId },
      },
    },
  ],
  ui: {
    slots: [
      { type: "page", id: "smart-router", displayName: "Smart Router", routePath: ROUTE, exportName: "RouterPage" },
      { type: "sidebar", id: "smart-router-link", displayName: "Smart Router", exportName: "RouterSidebar" },
      { type: "dashboardWidget", id: "smart-router-status", displayName: "Provider status", exportName: "RouterWidget" },
    ],
  },
};

export default manifest;
