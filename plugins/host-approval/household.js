// The household mode of the approval plugin (Design Doc of effort 0007 in
// tnwks-coe, sections 4.2.1 and 4.2.4, controls 5 and 9). No import of the
// product, so the unit tests run it with node alone.
//
// Three rules:
//
// 1. A finance write (a tool of `writeTools`) runs only in a direct chat
//    session of an adult (a key of `writeSessions`), and only after that
//    adult allows it once. A write in each other session (the finance Home,
//    a session of another agent, a job or a group session, or a call with no
//    session key) is refused before a card.
// 2. A `sessions_send` result from an answer agent (`answerAgents`) marks the
//    session of the caller (`tool_result_persist`). The plugin checks the
//    shape of the reply: one JSON object with the keys `answer`, `kind` and
//    `sources`, and no other key. A reply of another shape is replaced in the
//    stored result with a fixed note.
// 3. After a mark, each tool of `askTools` (an outward send: `message`,
//    `web_fetch`, a browser navigation or form tool) asks a human in that
//    session.
// 4. Each tool of `alwaysAskTools` (the browser form tools, section 4.2.5)
//    asks a human in each session of each agent, marked or not, as the
//    `promptTools` of the host mode do for main.
//
// Each ask offers `allow-once` and `deny` only. Any fault of config or of
// the hook refuses the call.

import { parseResultCaps } from "./cap.js";
import { PLUGIN_ID, cardText } from "./lib.js";

export const HOUSEHOLD_MODE = "household";
export const MAX_TIMEOUT_MS = 600_000;
const DEFAULT_TIMEOUT_MS = 600_000;
export const ALLOWED_DECISIONS = Object.freeze(["allow-once", "deny"]);
export const ANSWER_KEYS = Object.freeze(["answer", "kind", "sources"]);
export const SEND_TOOL = "sessions_send";
// The dispatcher of the tool search, and its older name.
export const DISPATCH_TOOLS = new Set(["dispatch_action", "tool_call"]);
export const SHAPE_NOTE =
  "The approval plugin removed this reply: it did not have the fixed answer shape " +
  '(one JSON object with "answer", "kind" and "sources").';

const CONFIG_KEYS = new Set([
  "mode", "writeTools", "writeSessions", "answerAgents", "askTools", "alwaysAskTools", "timeoutMs", "resultCaps",
]);

// A session key of the product: agent:<agent id>:<rest>.
const SESSION_KEY = /^agent:([a-z0-9][a-z0-9_-]*):(.+)$/;
// A direct chat session key with an identity link: agent:<id>:direct:<peer>.
const DIRECT_SESSION_KEY = /^agent:[a-z0-9][a-z0-9_-]*:direct:([A-Za-z0-9][A-Za-z0-9_-]*)$/;
const AGENT_ID = /^[a-z0-9][a-z0-9_-]*$/;
// A tool name: an exact name, a server prefix with a star at the end
// ("coord_browser__*"), or a star and a tool of each server
// ("*__browser_click").
const TOOL_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const TOOL_PREFIX = /^[A-Za-z0-9][A-Za-z0-9_.-]*__\*$/;
const TOOL_SUFFIX = /^\*__[A-Za-z0-9][A-Za-z0-9_.-]*$/;

function isToolPattern(t) {
  return TOOL_NAME.test(t) || TOOL_PREFIX.test(t) || TOOL_SUFFIX.test(t);
}

function toolPatterns(list) {
  return Object.freeze({
    exact: new Set(list.filter((t) => !t.includes("*"))),
    prefixes: Object.freeze(list.filter((t) => t.endsWith("*")).map((t) => t.slice(0, -1))),
    suffixes: Object.freeze(list.filter((t) => t.startsWith("*")).map((t) => t.slice(1))),
  });
}

function matchesTool(patterns, toolName) {
  if (typeof toolName !== "string") return false;
  if (patterns.exact.has(toolName)) return true;
  if (patterns.prefixes.some((p) => toolName.startsWith(p) && toolName.length > p.length)) return true;
  return patterns.suffixes.some((x) => toolName.endsWith(x) && toolName.length > x.length);
}

function isStringArray(v) {
  return Array.isArray(v) && v.every((x) => typeof x === "string");
}

// Returns { ok: true, config } or { ok: false, errors: [...] }. As in the
// host mode, an unknown key, a wrong type or a missing value is an error, and
// an error makes the plugin refuse each tool call.
export function parseHouseholdConfig(raw) {
  const errors = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, errors: ["the plugin config must be an object"] };
  }
  for (const key of Object.keys(raw)) {
    if (!CONFIG_KEYS.has(key)) errors.push(`unknown key: ${key}`);
  }
  if (raw.mode !== HOUSEHOLD_MODE) errors.push(`mode: must be "${HOUSEHOLD_MODE}"`);
  const writeTools = raw.writeTools;
  if (!isStringArray(writeTools) || writeTools.length === 0 ||
      !writeTools.every((t) => TOOL_NAME.test(t) && t.includes("__"))) {
    errors.push("writeTools: a list of one or more exact MCP tool names (server__tool)");
  }
  const writeSessions = raw.writeSessions;
  const sessions = new Map();
  if (!writeSessions || typeof writeSessions !== "object" || Array.isArray(writeSessions) ||
      Object.keys(writeSessions).length === 0) {
    errors.push("writeSessions: an object of one or more direct chat session keys, each with its identity link");
  } else {
    for (const [key, adult] of Object.entries(writeSessions)) {
      const m = DIRECT_SESSION_KEY.exec(key);
      if (!m) {
        errors.push(`writeSessions: ${JSON.stringify(key)} is not a direct chat session key (agent:<id>:direct:<peer>)`);
      } else if (typeof adult !== "string" || adult !== m[1]) {
        errors.push(`writeSessions: ${JSON.stringify(key)} must map to its peer, ${JSON.stringify(m[1])}`);
      } else {
        sessions.set(key, adult);
      }
    }
  }
  const answerAgents = raw.answerAgents;
  if (!isStringArray(answerAgents) || answerAgents.length === 0 || !answerAgents.every((a) => AGENT_ID.test(a))) {
    errors.push("answerAgents: a list of one or more agent IDs");
  }
  const askTools = raw.askTools;
  if (!isStringArray(askTools) || askTools.length === 0 || !askTools.every(isToolPattern)) {
    errors.push("askTools: a list of one or more exact tool names or patterns (server__*, *__tool)");
  }
  const alwaysAskTools = raw.alwaysAskTools ?? [];
  if (!isStringArray(alwaysAskTools) || !alwaysAskTools.every(isToolPattern)) {
    errors.push("alwaysAskTools: a list of exact tool names or patterns (server__*, *__tool)");
  }
  const timeoutMs = raw.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
    errors.push(`timeoutMs: an integer from 1 to ${MAX_TIMEOUT_MS}`);
  }
  const resultCaps = parseResultCaps(raw.resultCaps);
  if (!resultCaps.ok) errors.push(...resultCaps.errors);
  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    config: Object.freeze({
      mode: HOUSEHOLD_MODE,
      resultCaps: resultCaps.caps,
      writeTools: new Set(writeTools),
      writeSessions: sessions,
      answerAgents: new Set(answerAgents),
      askTools: toolPatterns(askTools),
      alwaysAskTools: toolPatterns(alwaysAskTools),
      timeoutMs,
    }),
  };
}

// The product config of the household gateway: plugin approvals on, and each
// card in the session of the call (approvals.plugin.mode "session"), so the
// adult of a direct chat gets the card of his own write. Each adult of
// writeSessions has an identity link (session.identityLinks): the direct chat
// session keys come from it.
export function checkHouseholdProductConfig(productConfig, config) {
  const errors = [];
  const plugin = productConfig?.approvals?.plugin;
  if (!plugin || plugin.enabled !== true) errors.push("approvals.plugin.enabled must be true");
  if (plugin?.mode !== "session") errors.push('approvals.plugin.mode must be "session"');
  const links = productConfig?.session?.identityLinks;
  for (const adult of new Set(config.writeSessions.values())) {
    const list = links && typeof links === "object" ? links[adult] : undefined;
    if (!isStringArray(list) || list.length === 0) {
      errors.push(`session.identityLinks.${adult} must list the channel identities of that adult`);
    }
  }
  return errors;
}

// The tool name from a catalog ID of the tool search
// ("<source>:<source name>:<tool name>", for example
// "openclaw:core:sessions_send" or "mcp:fin_firefly:fin_firefly__create_bill"),
// or a plain name. A tool name has no colon.
const CATALOG_ID = /^[a-z][a-z0-9_-]*:[^:]+:([^:]+)$/;
export function coreToolName(id) {
  if (typeof id !== "string") return undefined;
  const m = CATALOG_ID.exec(id);
  return m ? m[1] : id;
}

export function isAskTool(config, toolName) {
  return matchesTool(config.askTools, toolName);
}

export function isAlwaysAskTool(config, toolName) {
  return matchesTool(config.alwaysAskTools, toolName);
}

export function agentOfSessionKey(sessionKey) {
  if (typeof sessionKey !== "string") return undefined;
  const m = SESSION_KEY.exec(sessionKey);
  return m ? m[1] : undefined;
}

function approval(config, title, severity, toolName, params) {
  return {
    // The plugin returns the arguments it shows, so the call that runs is
    // the call on the card, even if an earlier hook changed them.
    params: params && typeof params === "object" ? params : {},
    requireApproval: {
      title,
      description: cardText(toolName, params),
      severity,
      timeoutMs: config.timeoutMs,
      allowedDecisions: [...ALLOWED_DECISIONS],
    },
  };
}

function block(reason) {
  return { block: true, blockReason: `${PLUGIN_ID}: ${reason}` };
}

// The marks of one gateway process: the session keys that got an answer of
// an answer agent. `unknownSession` is set when an answer came to a result
// with no session key: then each ask tool asks in each session.
export function makeMarks() {
  return { sessions: new Set(), unknownSession: false, calls: new Map() };
}

export function isMarked(marks, sessionKey) {
  if (marks.unknownSession) return true;
  // A call with no session key can not be matched to a mark, so it asks.
  if (typeof sessionKey !== "string" || sessionKey.length === 0) return true;
  return marks.sessions.has(sessionKey);
}

// The target agent of a sessions_send call, from its arguments: agentId, or
// the agent of sessionKey. Undefined when the call names a label only.
function targetOfSendParams(params) {
  if (!params || typeof params !== "object") return undefined;
  if (typeof params.agentId === "string" && params.agentId.length > 0) return params.agentId;
  return agentOfSessionKey(params.sessionKey);
}

// A sessions_send call. A send to an answer agent marks the session of the
// caller before it runs: the reply can come back later as a message of the
// session, not as a tool result (a send with timeoutSeconds 0 returns
// "accepted"). A send whose target the plugin can not tell (a label only)
// marks too. The target is remembered by the call ID, so the stored result
// can be matched to it.
function sendCall(config, marks, toolCallId, params, ctx) {
  const target = targetOfSendParams(params);
  if (target === undefined || config.answerAgents.has(target)) mark(marks, ctx, () => {});
  if (typeof toolCallId === "string" && toolCallId.length > 0) rememberCall(marks, toolCallId, target ?? null);
}

// Bound the memory: the oldest calls go first. A result with no call on
// record is still checked by its own session key, or marked.
function rememberCall(marks, toolCallId, target) {
  marks.calls.set(toolCallId, target);
  if (marks.calls.size > 1000) marks.calls.delete(marks.calls.keys().next().value);
}

// The decision for one tool call in the household mode. `state` is
// { config } or { errors }, as in the host mode.
export function decideHousehold(state, marks, event, ctx) {
  const toolName = event?.toolName;
  if (typeof toolName !== "string") return undefined;
  const params = event.params;
  if (!state.config) {
    return block(`the plugin config is not valid (${(state.errors ?? ["no config"]).join("; ")})`);
  }
  const config = state.config;
  const sessionKey = ctx?.sessionKey;
  if (config.writeTools.has(toolName)) {
    // The session key rule (section 4.2.4): only a direct chat session of an
    // adult. The coordinator posts its questions to the finance Home, and no
    // direct chat takes a message of another session (receive: never). The
    // trigger and requester rules come with the turn fields of the SPK-12
    // rig of effort 0007.
    if (typeof sessionKey !== "string" || !config.writeSessions.has(sessionKey)) {
      return block("a finance write runs only in the direct chat of an adult");
    }
    return approval(config, "Finance write", "critical", toolName, params);
  }
  if (DISPATCH_TOOLS.has(toolName)) {
    // The model reaches an MCP tool and most core tools through the
    // dispatcher; the product runs this hook again for the inner call, with
    // the inner name. If the hook also sees the outer call, a write outside
    // a write session is refused here, and a send to another session is
    // remembered by the outer call ID, the ID of the stored result.
    const inner = coreToolName(typeof params?.id === "string" ? params.id : undefined);
    if (inner && config.writeTools.has(inner) &&
        (typeof sessionKey !== "string" || !config.writeSessions.has(sessionKey))) {
      return block("a finance write runs only in the direct chat of an adult");
    }
    if (inner === SEND_TOOL) sendCall(config, marks, event.toolCallId, params?.args, ctx);
    return undefined;
  }
  if (toolName === SEND_TOOL) {
    sendCall(config, marks, event.toolCallId, params, ctx);
    return undefined;
  }
  // The browser form tools (section 4.2.5) ask in each session, marked or
  // not. Through the dispatcher the hook runs for the inner call with the
  // inner name, so the outer call above asks nothing (one card per call).
  if (isAlwaysAskTool(config, toolName)) {
    return approval(config, "Browser action", "warning", toolName, params);
  }
  if (isAskTool(config, toolName) && isMarked(marks, sessionKey)) {
    return approval(config, "Send after a finance or health answer", "warning", toolName, params);
  }
  return undefined;
}

// The payload of a sessions_send result: the JSON of its text (what the model
// sees), or else its details. Undefined when neither is a JSON object.
function readSendResult(message) {
  const text = Array.isArray(message?.content)
    ? message.content.filter((c) => c?.type === "text" && typeof c.text === "string").map((c) => c.text).join("")
    : typeof message?.content === "string" ? message.content : undefined;
  if (typeof text === "string" && text.length > 0) {
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {
      // Not JSON: try the details.
    }
  }
  const details = message?.details;
  if (details && typeof details === "object" && !Array.isArray(details)) return details;
  return undefined;
}

// The answer shape: one JSON object with exactly the keys answer (a string),
// kind (a string that is not empty) and sources (a list of strings). One
// outer code fence (```json) around the object is allowed.
export function checkAnswerShape(reply) {
  if (typeof reply !== "string") return false;
  let text = reply.trim();
  const fence = /^```(?:json)?[ \t]*\n([\s\S]*)\n```$/.exec(text);
  if (fence) text = fence[1].trim();
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return false;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== ANSWER_KEYS.length || !ANSWER_KEYS.every((k) => keys.includes(k))) return false;
  if (typeof value.answer !== "string") return false;
  if (typeof value.kind !== "string" || value.kind.trim().length === 0) return false;
  if (!Array.isArray(value.sources) || !value.sources.every((s) => typeof s === "string")) return false;
  return true;
}

// The message with the reply replaced by the note, in the text and in the
// details. Each other field stays.
function replaceReply(message, payload) {
  const next = { ...payload, reply: SHAPE_NOTE };
  delete next.replyTruncated;
  return {
    ...message,
    content: [{ type: "text", text: JSON.stringify(next) }],
    details: next,
  };
}

// The tool_result_persist step. Returns { message } to replace the stored
// result, or undefined. `log` gets a line with no session key and no text of
// the answer.
// The text of a tool result, or undefined.
function textOf(message) {
  if (Array.isArray(message?.content)) {
    return message.content.filter((c) => c?.type === "text" && typeof c.text === "string").map((c) => c.text).join("");
  }
  return typeof message?.content === "string" ? message.content : undefined;
}

// A dispatcher result ({ tool, result }) as the product stores it: the JSON
// of the control payload in the text, and the payload as details. Returns
// { wrapper, inner } when the inner tool is sessions_send, undefined when it
// is another tool, and { unknown: true } when the result can not be read.
function readDispatchResult(message) {
  let wrapper = readSendResult(message);
  if (!wrapper || typeof wrapper.tool !== "object" || wrapper.tool === null) {
    const text = textOf(message) ?? "";
    // A result that can not be read but names the send tool counts as one.
    return text.includes(SEND_TOOL) ? { unknown: true } : undefined;
  }
  // The catalog entry names a core tool as { id: "openclaw:core:sessions_send",
  // name: "sessions_send", source: "openclaw" }.
  if (coreToolName(wrapper.tool.name) !== SEND_TOOL && coreToolName(wrapper.tool.id) !== SEND_TOOL) return undefined;
  const inner = wrapper.result && typeof wrapper.result === "object" ? wrapper.result : undefined;
  return { wrapper, inner };
}

// Marks the session of the caller, or each session when it has no key.
function mark(marks, ctx, log) {
  const sessionKey = ctx?.sessionKey;
  if (typeof sessionKey === "string" && sessionKey.length > 0) {
    if (!marks.sessions.has(sessionKey)) log("marked a session after an answer");
    marks.sessions.add(sessionKey);
  } else {
    marks.unknownSession = true;
    log("marked each session: an answer came to a result with no session key");
  }
}

// The tool_result_persist step. Returns { message } to replace the stored
// result, or undefined. `log` gets a line with no session key and no text of
// the answer. The product stores a sessions_send result under its own name
// when the model calls it directly, and under the name of the dispatcher
// (dispatch_action) when the model calls it through the tool search: the
// product runs the hook for the stored outer result only.
export function persistHousehold(state, marks, event, ctx, log = () => {}) {
  if (!state.config) return undefined;
  const toolName = event?.toolName ?? ctx?.toolName;
  const message = event?.message;
  let payload;
  let dispatch;
  if (toolName === SEND_TOOL) {
    payload = readSendResult(message);
  } else if (DISPATCH_TOOLS.has(toolName)) {
    dispatch = readDispatchResult(message);
    if (!dispatch) return undefined;
    payload = dispatch.inner ? readSendResult(dispatch.inner) : undefined;
  } else {
    return undefined;
  }
  const callId = event?.toolCallId ?? ctx?.toolCallId;
  const fromCall = typeof callId === "string" ? marks.calls.get(callId) : undefined;
  if (typeof callId === "string") marks.calls.delete(callId);
  const fromResult = agentOfSessionKey(payload?.sessionKey);
  const target = fromResult ?? fromCall ?? undefined;
  // A result with no known target counts as an answer: the mark only adds
  // asks.
  const isAnswer = target === undefined || state.config.answerAgents.has(target);
  if (!isAnswer) return undefined;
  mark(marks, ctx, log);
  if (!payload || payload.status !== "ok" || !("reply" in payload)) return undefined;
  if (checkAnswerShape(payload.reply)) return undefined;
  log("replaced an answer without the fixed shape");
  if (!dispatch) return { message: replaceReply(message, payload) };
  const inner = replaceReply(dispatch.inner, payload);
  const wrapper = { ...dispatch.wrapper, result: { ...dispatch.wrapper.result, content: inner.content, details: inner.details } };
  return { message: { ...message, content: [{ type: "text", text: JSON.stringify(wrapper) }], details: wrapper } };
}

export function safeDecideHousehold(state, marks, event, ctx) {
  try {
    return decideHousehold(state, marks, event, ctx);
  } catch (err) {
    return block(`the hook failed (${String(err)})`);
  }
}

// A fault in the persist step marks each session, so each ask tool asks.
export function safePersistHousehold(state, marks, event, ctx, log) {
  try {
    return persistHousehold(state, marks, event, ctx, log);
  } catch (err) {
    marks.unknownSession = true;
    log?.(`the persist step failed (${String(err)}); each session is marked`);
    return undefined;
  }
}
