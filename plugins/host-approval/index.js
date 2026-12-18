// The approval plugin, in one of two modes (the `mode` key of its config):
//
// - the host mode (the default): one hook, `before_tool_call`, that asks the
//   approver before each call of the host server that is not a listed read.
//   The logic is in lib.js.
// - the household mode: the finance writes, the answer shape and the asks
//   after an answer (`before_tool_call` and `tool_result_persist`). The logic
//   is in household.js.
//
// This file connects them to the product, and holds the web approver of the
// host mode (below).
import { lookup as dnsLookup } from "node:dns/promises";
import { findJob, watcherJobId,
  MCP_SERVER_NAME, PLUGIN_ID, checkProductConfig, checkServerRoutes, parseConfig, resolveConnection, safeDecide,
} from "./lib.js";
import { registerResultCaps } from "./cap.js";
import { createHostCallTool, hostCallDecision, hostCallEvent } from "./host-call.js";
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

// ---- The web approver (host mode) ----
//
// lib.js knows one approver: one ID on one channel (approvalChannel, his
// direct chat), and refuses each turn of the web UI before a card (D188).
// With `webApproverId` set (the Gateway profile ID of the approver in the
// web UI), a turn whose requester is that ID on the web UI channel counts
// as a turn of the approver, and the requester check of lib.js runs on it
// unchanged. Nothing else changes:
//
// - The card still goes to the approver on his channel
//   (approvals.plugin.targets, the approver only, which checkProductConfig
//   checks), and the product drops an answer from another channel
//   (commands.ownerAllowFrom, D137). With webApproverDeviceIds set, the
//   product config may also show the card in the session that asked
//   (approvals.plugin.mode "both"; the targets stay the same), or show it
//   there only (mode "session", no targets).
// - Only a requester that the product gives counts. A web turn with no
//   requester, and a conversation ID (channelId) or a session key, never do:
//   the hook fails closed, as before.
// - The match is on the whole ID, bare or with the prefix of the web
//   channel. The same ID on another channel is another sender.
//
// At OpenClaw 2026.11.13 a web turn has no requester with a sender ID (see
// "The shape of a stopped turn" below), so there webApproverId matches
// nothing. The shape line of a live web turn shows what 2026.12.1 gives.
//
// The paired devices of the approver (`webApproverDeviceIds`): from
// OpenClaw 2026.12.1 the requester of a turn can carry `deviceId`, the
// paired device that the Gateway verified for the connection of the turn
// (docs/plugins/hooks/tool-policy.md, "Device-aware policy"). The product
// drops it when another device, or a source with no device, steers the
// run. A web turn whose requester.deviceId is one of the list counts as a
// turn of the approver, as a matching webApproverId does. Only
// requester.deviceId counts: never ctx.approvalReviewerDeviceId,
// ctx.deviceId, a tool parameter or a client name. A web turn with no
// device, or another device, fails closed as before.
//
// Two limits at 2026.12.1, by its source (a live shape test decides):
//
// - The hook context of a bundle MCP tool (host__*, github_ask__*) comes
//   from attempt-tool-prepare.ts, with approvalReviewerDeviceId and
//   channelId and no requester. So such a call on a web turn has no
//   requester.deviceId, and stays refused before a card.
// - mcp-connection-resolver.ts still returns an empty map for a turn with
//   no requesterSenderId, and gives a resolver no device. So the host tools
//   stay on the channel of the approver; webConnection maps by
//   webApproverId only.
//
// lib.js stays as it is: index.js takes the keys out of the config before
// lib.js reads it, and maps the turn before lib.js decides.
//
// Turns of the agent itself (`webAgentTurnSessions`): a turn that the agent
// starts in its own session (the end of a sub-agent, the wake of a watcher)
// has, at 2026.12.1, a web requester with no sender ID and no device, and
// trigger "user" (the shape line of such a refused turn, 2026-12-04). So the
// plugin can not tell it from a web turn of someone with no paired device.
// With a list of session keys, such a turn in a listed session counts as a
// turn of the approver for a promptTools tool only: it gets a card, which
// goes to the approvals.plugin targets and shows in the session, and a host
// server call stays refused. A turn with a sender
// ID or any device, or in another session, is mapped as before. The list
// needs webApproverDeviceIds (the card shows in the session too).
export const WEB_CHANNEL = "webchat";
const WEB_KEY = "webApproverId";
const WEB_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const DEVICE_KEY = "webApproverDeviceIds";
export const MAX_DEVICES = 8;
const DEVICE_ID = /^\S{1,256}$/;
const SESSION_KEY = "webAgentTurnSessions";
export const MAX_SESSIONS = 8;
// A session key: agent:<agent ID>:<the rest>, with no space.
const SESSION_ID = /^agent:[a-z0-9][a-z0-9_-]{0,63}:\S{1,200}$/;

// Returns { rest, id, devices, sessions, errors }: the config without the
// keys, the ID or undefined, the device IDs and the session keys (frozen
// lists, empty when not set), and the errors of the keys.
export function splitWebApprover(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) ||
      (!Object.hasOwn(raw, WEB_KEY) && !Object.hasOwn(raw, DEVICE_KEY) && !Object.hasOwn(raw, SESSION_KEY))) {
    return { rest: raw, id: undefined, devices: Object.freeze([]), sessions: Object.freeze([]), errors: [] };
  }
  const { [WEB_KEY]: id, [DEVICE_KEY]: devices, [SESSION_KEY]: sessions, ...rest } = raw;
  const errors = [];
  if (Object.hasOwn(raw, WEB_KEY) && (typeof id !== "string" || !WEB_ID.test(id))) {
    errors.push(`${WEB_KEY}: the Gateway profile ID of the approver in the web UI (letters, digits, ".", "_" and "-")`);
  }
  if (Object.hasOwn(raw, DEVICE_KEY) && (!Array.isArray(devices) || devices.length > MAX_DEVICES ||
      !devices.every((d) => typeof d === "string" && DEVICE_ID.test(d)))) {
    errors.push(`${DEVICE_KEY}: a list of at most ${MAX_DEVICES} paired device IDs of the approver (no empty ID, no space)`);
  }
  if (Object.hasOwn(raw, SESSION_KEY) && (!Array.isArray(sessions) || sessions.length > MAX_SESSIONS ||
      !sessions.every((s) => typeof s === "string" && SESSION_ID.test(s)))) {
    errors.push(`${SESSION_KEY}: a list of at most ${MAX_SESSIONS} session keys (agent:<agent ID>:<the rest>, no space)`);
  } else if (Array.isArray(sessions) && sessions.length > 0 && !(Array.isArray(devices) && devices.length > 0)) {
    // The card of such a turn shows in the session too (mode "both"), which
    // the plugin takes only with a paired device of the approver.
    errors.push(`${SESSION_KEY}: only with webApproverDeviceIds`);
  }
  if (errors.length) return { rest, id: undefined, devices: Object.freeze([]), sessions: Object.freeze([]), errors };
  return {
    rest, id, devices: Object.freeze([...(devices ?? [])]), sessions: Object.freeze([...(sessions ?? [])]), errors: [],
  };
}

const isWebId = (id, senderId) => typeof senderId === "string" && (senderId === id || senderId === `${WEB_CHANNEL}:${id}`);
const isListedDevice = (devices, deviceId) =>
  Array.isArray(devices) && typeof deviceId === "string" && deviceId !== "" && devices.includes(deviceId);

// The hook context of a web turn of the approver, as the context of a turn
// of the approver on his channel: by webApproverId (the sender ID) or by
// webApproverDeviceIds (requester.deviceId only). Any other context is
// returned as it is.
export function webTurn(id, config, ctx, devices = []) {
  if ((!id && !devices?.length) || !config) return ctx;
  const requester = ctx?.requester;
  if (!requester || typeof requester !== "object") return ctx;
  if (requester.channel !== WEB_CHANNEL) return ctx;
  if (!(id && isWebId(id, requester.senderId)) && !isListedDevice(devices, requester.deviceId)) return ctx;
  return { ...ctx, requester: { ...requester, channel: config.approvalChannel, senderId: config.approverId } };
}

// A turn of the agent itself in a listed session (webAgentTurnSessions, see
// above), as a turn of the approver, for a promptTools tool only. A requester
// with any sender ID or device field (even null or empty), on another
// channel, or in another session, and any other tool: the context is
// returned as it is.
export function agentTurn(sessions, config, ctx, toolName) {
  if (!sessions?.length || !config || !(config.promptTools instanceof Set)) return ctx;
  if (typeof toolName !== "string" || !config.promptTools.has(toolName)) return ctx;
  const requester = ctx?.requester;
  if (!requester || typeof requester !== "object" || requester.channel !== WEB_CHANNEL) return ctx;
  if (requester.senderId !== undefined || requester.deviceId !== undefined) return ctx;
  if (typeof ctx.sessionKey !== "string" || !sessions.includes(ctx.sessionKey)) return ctx;
  return { ...ctx, requester: { ...requester, channel: config.approvalChannel, senderId: config.approverId } };
}

// The same for the context of the host server resolver.
export function webConnection(id, config, ctx) {
  if (!id || !config) return ctx;
  if (ctx?.messageChannel !== WEB_CHANNEL || !isWebId(id, ctx?.requesterSenderId)) return ctx;
  return { ...ctx, messageChannel: config.approvalChannel, requesterSenderId: config.approverId };
}

// A refusal of the requester check says why, with no ID: "a browser form
// call" for a tool that is not a browser tool (an ask tool) becomes "an ask
// tool call", and a reason in brackets names the case of the turn.
const REQUESTER_REFUSAL = /^(host-approval: )a browser form call( is for the approver on his channel only)$/;
const REQUESTER_REFUSAL_ANY = / is for the approver on his channel only$/;
export function explainRefusal(decision, toolName, ctx, id, devices = []) {
  if (!decision?.block || typeof decision.blockReason !== "string") return decision;
  if (!REQUESTER_REFUSAL_ANY.test(decision.blockReason)) return decision;
  let reason = decision.blockReason;
  if (typeof toolName === "string" && !toolName.includes("browser")) {
    reason = reason.replace(REQUESTER_REFUSAL, "$1an ask tool call$2");
  }
  const requester = ctx?.requester;
  let why;
  if (!requester || typeof requester !== "object") why = "the turn has no requester";
  else if (requester.channel === WEB_CHANNEL) {
    const cases = [];
    if (id) cases.push("a web UI sender that is not webApproverId");
    if (devices?.length) {
      cases.push(hasText(requester.deviceId) ? "a web device that is not in webApproverDeviceIds" : "a web turn with no verified device");
    }
    why = cases.length ? cases.join(", and ") : "a web UI turn, and webApproverId is not set";
  }
  return { ...decision, blockReason: why ? `${reason} (${why})` : reason };
}

// ---- The shape of a stopped turn (a diagnostic, with no ID) ----
//
// OpenClaw 2026.11.13 gives the hook of an MCP tool (the host tools, and
// the ask tools such as github_ask__*) no requester and no trigger: the
// embedded runner wraps those tools with its own hook context. And it calls
// the resolver of the host server only with a sender ID, which a turn of
// the Control UI does not have. So webApproverId can not match there. By
// the source of 2026.12.1 both are the same (see "Two limits" above); the
// requester of a core tool can carry deviceId, which webApproverDeviceIds
// maps.
//
// To see what a version gives, a call that the requester check stops, and
// a resolve with no connection, log the shape of the context: the names of
// its keys and of the keys of its requester, the channel name, the trigger,
// whether a sender ID or a device ID is there (hasDeviceId: anywhere in
// the context), and whether the requester has a device ID
// (hasRequesterDeviceId, the only one that maps a turn). Never the value of
// an ID, of a device ID, of a conversation ID (channelId) or of a session
// key. A channel name or a trigger that is not a plain lowercase name logs
// as "other".
const KEY_NAME = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/;
const NAME = /^[a-z][a-z0-9_-]{0,31}$/;
const MAX_KEYS = 40;
const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
function keyNames(value) {
  if (!isObject(value)) return "-";
  const names = Object.keys(value).filter((k) => KEY_NAME.test(k)).sort();
  if (names.length === 0) return "-";
  return names.length > MAX_KEYS ? `${names.slice(0, MAX_KEYS).join(",")},...` : names.join(",");
}
const nameOf = (value) => (value === undefined ? "none" : typeof value === "string" && NAME.test(value) ? value : "other");
const hasText = (value) => typeof value === "string" && value.trim() !== "";

// The shape of the context of before_tool_call.
export function hookShape(ctx) {
  const c = isObject(ctx) ? ctx : {};
  const requester = isObject(c.requester) ? c.requester : undefined;
  return [
    `ctxKeys=${keyNames(ctx)}`,
    `requesterKeys=${requester ? keyNames(requester) : "absent"}`,
    `channel=${nameOf(requester?.channel)}`,
    `trigger=${nameOf(c.trigger)}`,
    `hasSenderId=${hasText(requester?.senderId)}`,
    `hasDeviceId=${hasText(requester?.deviceId) || hasText(c.deviceId) || hasText(c.approvalReviewerDeviceId)}`,
    `hasRequesterDeviceId=${hasText(requester?.deviceId)}`,
  ].join(" ");
}

// The shape of the context of the host server resolver.
export function resolveShape(ctx) {
  const c = isObject(ctx) ? ctx : {};
  return [
    `ctxKeys=${keyNames(ctx)}`,
    `channel=${nameOf(c.messageChannel)}`,
    `trigger=${nameOf(c.trigger)}`,
    `hasSenderId=${hasText(c.requesterSenderId)}`,
    `hasDeviceId=${hasText(c.deviceId) || hasText(c.approvalReviewerDeviceId)}`,
  ].join(" ");
}

// A refusal of the requester check of lib.js, with or without the reason in
// brackets that explainRefusal adds.
export function isRequesterRefusal(decision) {
  if (!decision?.block || typeof decision.blockReason !== "string") return false;
  return REQUESTER_REFUSAL_ANY.test(decision.blockReason.replace(/ \([^()]*\)$/, ""));
}

const configSchema = {
  safeParse(value) {
    let parsed;
    if (isHousehold(value)) {
      parsed = parseHouseholdConfig(value);
    } else {
      const web = splitWebApprover(value);
      parsed = web.errors.length ? { ok: false, errors: web.errors } : parseConfig(web.rest);
    }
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
      readTools: { type: "array", items: { type: "string" } },
      promptTools: { type: "array", items: { type: "string" } },
      watcherTools: { type: "array", items: { type: "string" } },
      approverId: { type: "string" },
      approvalChannel: { type: "string" },
      webApproverId: { type: "string" },
      webApproverDeviceIds: {
        type: "array", maxItems: MAX_DEVICES, items: { type: "string", minLength: 1, maxLength: 256, pattern: DEVICE_ID.source },
      },
      webAgentTurnSessions: {
        type: "array", maxItems: MAX_SESSIONS, items: { type: "string", minLength: 1, maxLength: 271, pattern: SESSION_ID.source },
      },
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
    description: "Asks a human before a host server call that is not a listed read, in the chat that asked, with host_call for the web UI (host mode), or before a finance write and an outward send after a finance or health answer (household mode).",
    configSchema,
    register(api) {
      if (isHousehold(api.pluginConfig)) {
        registerHousehold(plugin, api);
        return;
      }
      let state;
      const web = splitWebApprover(api.pluginConfig);
      const parsed = web.errors.length ? { ok: false, errors: web.errors } : parseConfig(web.rest);
      if (!parsed.ok) {
        state = { errors: parsed.errors };
      } else {
        // Plugin cards in the session that asked too (approvals.plugin.mode
        // "both") only with a paired device of the approver to ask from.
        const productErrors = checkProductConfig(api.config, parsed.config, process.env,
          { allowBoth: web.devices.length > 0 });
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
          api.logger?.info?.(`${PLUGIN_ID}: loaded, ${parsed.config.readList.size} read lines${web.id || web.devices.length ? ", with a web approver" : ""}${
            web.sessions.length ? ", with agent turns in listed sessions" : ""}`);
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
      // The jobs service: the Gateway hands a service its scheduler
      // (ctx.getCron), and the hook reads the job a watcher remove or update
      // names through it. With no scheduler, such a call takes the card.
      let getCron;
      if (typeof api.registerService === "function") {
        api.registerService({
          id: `${PLUGIN_ID}-jobs`,
          start(sctx) { getCron = typeof sctx?.getCron === "function" ? sctx.getCron : undefined; },
          stop() { getCron = undefined; },
        });
      }
      api.on("before_tool_call", (event, ctx) => {
        let decision;
        let pending;
        try {
          // A host_call is decided as the host server call it names
          // (host-call.js); a bad shape is refused.
          const mapped = hostCallEvent(event, state.config);
          if (mapped.error) {
            decision = { block: true, blockReason: `${PLUGIN_ID}: host_call: ${mapped.error}` };
          } else {
            const decided = mapped.event;
            const turn = webTurn(web.id, state.config, agentTurn(web.sessions, state.config, ctx, decided?.toolName), web.devices);
            // A watcher remove or update shows only a job ID: the decision
            // waits for the job from the scheduler (lib.js, watcherJobId).
            const jobId = decided === event ? watcherJobId(state, decided, turn) : undefined;
            if (jobId !== undefined) {
              pending = findJob(getCron, jobId).then((job) => ({ id: jobId, job }), () => undefined)
                .then((lookup) => explainRefusal(safeDecide(state, decided, turn, lookup), decided?.toolName, ctx, web.id, web.devices))
                .catch((err) => ({ block: true, blockReason: `${PLUGIN_ID}: the hook failed (${String(err)})` }))
                .then(finish);
            } else {
              decision = explainRefusal(safeDecide(state, decided, turn), decided?.toolName, ctx, web.id, web.devices);
              if (decided !== event) decision = hostCallDecision(decision, event);
            }
          }
        } catch (err) {
          decision = { block: true, blockReason: `${PLUGIN_ID}: the hook failed (${String(err)})` };
        }
        // The tool and the reason only: no channel, sender, chat ID or
        // session key. The session store of the product records each
        // decision (Design Doc, section 4.2.6, "The record").
        if (pending) return pending;
        return finish(decision);
        function finish(decision) {
          if (decision?.block && typeof event?.toolName === "string") {
            api.logger?.info?.(`${PLUGIN_ID}: refused ${JSON.stringify(event.toolName)} (${decision.blockReason})`);
            // For a refusal of the requester check, the shape of the turn
            // (above): key names, the channel name and booleans, no ID.
            if (isRequesterRefusal(decision)) {
              try {
                api.logger?.info?.(`${PLUGIN_ID}: shape of the stopped turn: ${hookShape(ctx)}`);
              } catch {
                // A diagnostic never changes the decision.
              }
            }
          }
          return decision;
        }
      }, { priority: 1000 });
      // The host call tool (host-call.js): the host server for a turn that
      // the host__* tools do not reach (the web UI), behind the hook above.
      if (typeof api.registerTool === "function") {
        api.registerTool(createHostCallTool(() => state), { workspaceAccess: false });
      }
      // The host server gets its address and key from this plugin only.
      api.registerMcpServerConnectionResolver({
        serverName: MCP_SERVER_NAME,
        resolve: async (ctx) => {
          let connection = null;
          try {
            connection = await resolveConnection(state, process.env, webConnection(web.id, state.config, ctx));
          } catch {
            connection = null;
          }
          if (!connection) {
            // The shape of the turn (above): key names, the channel name
            // and booleans, no ID.
            try {
              api.logger?.info?.(`${PLUGIN_ID}: no host server connection for the turn: ${resolveShape(ctx)}`);
            } catch {
              // A diagnostic never changes the answer.
            }
          }
          return connection || null;
        },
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
