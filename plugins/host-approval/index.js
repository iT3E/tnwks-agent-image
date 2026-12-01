// The approval plugin, in one of two modes (the `mode` key of its config):
//
// - the host mode (the default): one hook, `before_tool_call`, that asks the
//   approver before each call of the host server that is not a listed read.
//   The logic is in lib.js.
// - the household mode: the finance writes, the answer shape and the asks
//   after an answer (`before_tool_call` and `tool_result_persist`). The logic
//   is in household.js.
//
// This file connects them to the product.
import { lookup as dnsLookup } from "node:dns/promises";
import {
  MCP_SERVER_NAME, PLUGIN_ID, checkProductConfig, checkServerRoutes, parseConfig, resolveConnection, safeDecide,
} from "./lib.js";
import { registerResultCaps } from "./cap.js";
import {
  HOUSEHOLD_MODE, checkHouseholdProductConfig, makeMarks, parseHouseholdConfig, safeDecideHousehold,
  safePersistHousehold,
} from "./household.js";

// The waits between two route checks while a name does not resolve.
const RETRY_MS = [2000, 5000, 10000, 30000];

// The result cap of each agent (cap.js): its limit and its tools, and a
// larger limit on each other tool.
const RESULT_CAPS_SCHEMA = {
  type: "object",
  additionalProperties: {
    type: "object",
    additionalProperties: false,
    properties: {
      maxChars: { type: "integer", minimum: 1000, maximum: 64000 },
      tools: { type: "array", items: { type: "string" } },
      allToolsMaxChars: { type: "integer", minimum: 1000, maximum: 64000 },
    },
  },
};

const isHousehold = (raw) => raw && typeof raw === "object" && raw.mode === HOUSEHOLD_MODE;

const configSchema = {
  safeParse(value) {
    const parsed = isHousehold(value) ? parseHouseholdConfig(value) : parseConfig(value);
    if (parsed.ok) return { success: true, data: value };
    return {
      success: false,
      error: { issues: parsed.errors.map((message) => ({ path: [], message })) },
    };
  },
  // The keys of both modes. Which keys a mode needs, safeParse checks (and
  // the plugin again at its load).
  jsonSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      mode: { type: "string", enum: ["host", HOUSEHOLD_MODE] },
      writeTools: { type: "array", items: { type: "string" } },
      writeSessions: { type: "object", additionalProperties: { type: "string" } },
      answerAgents: { type: "array", items: { type: "string" } },
      askTools: { type: "array", items: { type: "string" } },
      alwaysAskTools: { type: "array", items: { type: "string" } },
      serverPrefixes: { type: "array", items: { type: "string" } },
      knownTools: { type: "array", items: { type: "string" } },
      readProfile: { type: "string" },
      readList: { type: "array", items: { type: "string" } },
      promptTools: { type: "array", items: { type: "string" } },
      approverId: { type: "string" },
      approvalChannel: { type: "string" },
      timeoutMs: { type: "integer", minimum: 1, maximum: 600000 },
      mcpUrl: { type: "string" },
      mcpKeyEnv: { type: "string" },
      resultCaps: RESULT_CAPS_SCHEMA,
    },
  },
};

export function makePlugin({ lookup = (host) => dnsLookup(host, { all: true }), retryMs = RETRY_MS } = {}) {
  const plugin = {
    id: PLUGIN_ID,
    name: "Host approval",
    description: "Asks a human before a host server call that is not a listed read (host mode), or before a finance write and an outward send after a finance or health answer (household mode).",
    configSchema,
    register(api) {
      if (isHousehold(api.pluginConfig)) {
        registerHousehold(plugin, api);
        return;
      }
      let state;
      const parsed = parseConfig(api.pluginConfig);
      if (!parsed.ok) {
        state = { errors: parsed.errors };
      } else {
        const productErrors = checkProductConfig(api.config, parsed.config, process.env);
        state = productErrors.length ? { errors: productErrors } : { pending: true };
      }
      if (state.errors) api.logger?.error?.(`${PLUGIN_ID}: refusing each tool call: ${state.errors.join("; ")}`);
      // The route check by address. Until it ends, each tool call is
      // refused. A name that does not resolve (DNS not ready at the start
      // of the pod) refuses each call, and the check runs again after a
      // wait, until it passes; then the plugin loads.
      const checkRoutes = async (attempt) => {
        const errors = await checkServerRoutes(api.config?.mcp?.servers, parsed.config, lookup);
        if (errors.length === 0) {
          state = { config: parsed.config };
          api.logger?.info?.(`${PLUGIN_ID}: loaded, ${parsed.config.readList.size} read lines`);
          return;
        }
        state = { errors };
        const resolving = errors.every((e) => e.includes("does not resolve"));
        if (attempt === 0 || !resolving) api.logger?.error?.(`${PLUGIN_ID}: refusing each tool call: ${errors.join("; ")}`);
        if (!resolving) return;
        const wait = retryMs[Math.min(attempt, retryMs.length - 1)];
        await new Promise((r) => setTimeout(r, wait));
        return checkRoutes(attempt + 1);
      };
      plugin.ready = state.pending ? checkRoutes(0).catch((err) => {
        state = { errors: [`the route check failed (${String(err)})`] };
        api.logger?.error?.(`${PLUGIN_ID}: refusing each tool call: ${state.errors.join("; ")}`);
      }) : Promise.resolve();
      // A high priority, so this hook runs before other hooks of the call.
      api.on("before_tool_call", (event, ctx) => {
        const decision = safeDecide(state, event, ctx);
        // The tool and the reason only: no channel, sender, chat ID or
        // session key. The session store of the product records each
        // decision (Design Doc, section 4.2.6, "The record").
        if (decision?.block && typeof event?.toolName === "string") {
          api.logger?.info?.(`${PLUGIN_ID}: refused ${JSON.stringify(event.toolName)} (${decision.blockReason})`);
        }
        return decision;
      }, { priority: 1000 });
      // The host server gets its address and key from this plugin only.
      api.registerMcpServerConnectionResolver({
        serverName: MCP_SERVER_NAME,
        resolve: async (ctx) => resolveConnection(state, process.env, ctx),
      });
      // The result cap (cap.js), off unless the config sets resultCaps.
      if (parsed.ok) registerResultCaps(api, parsed.config.resultCaps, (line) => api.logger?.info?.(`${PLUGIN_ID}: ${line}`));
    },
  };
  return plugin;
}

// The household mode. Its log lines name no channel, sender, chat ID or
// session key, and no text of an answer.
function registerHousehold(plugin, api) {
  let state;
  const parsed = parseHouseholdConfig(api.pluginConfig);
  if (!parsed.ok) {
    state = { errors: parsed.errors };
  } else {
    const productErrors = checkHouseholdProductConfig(api.config, parsed.config);
    state = productErrors.length ? { errors: productErrors } : { config: parsed.config };
  }
  if (state.errors) api.logger?.error?.(`${PLUGIN_ID}: refusing each tool call: ${state.errors.join("; ")}`);
  else api.logger?.info?.(`${PLUGIN_ID}: loaded in the household mode, ${state.config.writeTools.size} write tools`);
  plugin.ready = Promise.resolve();
  const marks = makeMarks();
  const log = (line) => api.logger?.info?.(`${PLUGIN_ID}: ${line}`);
  api.on("before_tool_call", (event, ctx) => {
    const decision = safeDecideHousehold(state, marks, event, ctx);
    if (decision?.block && typeof event?.toolName === "string") {
      api.logger?.info?.(`${PLUGIN_ID}: refused ${JSON.stringify(event.toolName)} (${decision.blockReason})`);
    }
    return decision;
  }, { priority: 1000 });
  // A synchronous hook: the product ignores a promise here.
  api.on("tool_result_persist", (event, ctx) => safePersistHousehold(state, marks, event, ctx, log), { priority: 1000 });
  // The result cap (cap.js), off unless the config sets resultCaps. It runs
  // before the product stores the result, so before tool_result_persist; it
  // never takes sessions_send, whose answers the shape check reads whole.
  if (state.config) registerResultCaps(api, state.config.resultCaps, log);
  // The manifest declares the host server. In this mode it never connects.
  api.registerMcpServerConnectionResolver({ serverName: MCP_SERVER_NAME, resolve: async () => null });
}

export default makePlugin();
