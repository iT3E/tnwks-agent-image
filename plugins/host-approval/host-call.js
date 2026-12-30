// The host call tool (host mode): one plugin tool, host_call, that runs one
// tool of the host server. It exists for the turns that the host server
// tools (host__*) never reach: at OpenClaw 2026.12.1 a turn of the web UI
// has no requesterSenderId, so the product resolves no connection of the
// host server for it (mcp-connection-resolver.ts returns an empty map) and
// the host__* tools are not in the turn; and the hook context of a bundle
// MCP tool has no requester, so the web approver could not match it either.
// A plugin tool is a core tool: its hook context carries the requester and
// its verified device (requester.deviceId).
//
// The tool is a door, not a second gate. index.js maps each host_call to the
// host server call it names (hostCallEvent) before lib.js decides, so the
// decision, the card text and the refusals are those of that host__* call:
// a listed read runs, each other call asks the approver, a read with wrong
// arguments goes back to the agent with no card (readArgsFault), and a turn that is
// not his (on his channel, or the web UI with webApproverId or a listed
// device) is refused before a card. A call of the agent in a listed session
// (webAgentTurnSessions) stays refused: that rule maps promptTools only.
//
// execute() runs only after the hook let the call through. It checks the
// shape again, takes the address and key from the checked config, and
// speaks MCP (streamable HTTP, JSON-RPC 2.0) to the host route of the
// gateway: initialize, notifications/initialized, tools/call, and a DELETE
// of the session.

import { readArgsFault } from "./lib.js";

export const HOST_CALL_TOOL = "host_call";
export const HOST_CALL_TIMEOUT_MS = 120_000;
const PROTOCOL_VERSION = "2025-06-18";
const MAX_RESULT_CHARS = 200_000;

// The host server call that a host_call names: { toolName, params }, or an
// error string. The params are exactly { tool, arguments? }: the tool a
// known tool of the host server, the arguments an object, and those of a read
// ones that the tool has, with a profile where it needs one.
export function hostCallTarget(params, config, prefix) {
  if (!params || typeof params !== "object" || Array.isArray(params)) return "the params are not an object";
  const keys = Object.keys(params);
  if (!keys.includes("tool") || keys.some((k) => k !== "tool" && k !== "arguments")) {
    return "the params are { tool, arguments }";
  }
  const tool = params.tool;
  if (typeof tool !== "string" || !config?.knownTools?.has(tool)) return "unknown tool of the host server";
  const args = params.arguments === undefined ? {} : params.arguments;
  if (!args || typeof args !== "object" || Array.isArray(args)) return "the arguments are not an object";
  const fault = readArgsFault(tool, args, config);
  if (fault !== undefined) return fault;
  return { toolName: prefix + tool, params: args };
}

// The event that lib.js decides for a host_call: the host server call it
// names. Any other tool: the event as it is. A host_call with a bad shape:
// { error }, which index.js refuses.
export function hostCallEvent(event, config) {
  if (event?.toolName !== HOST_CALL_TOOL) return { event };
  const prefix = config?.serverPrefixes?.[0];
  if (typeof prefix !== "string" || prefix.length === 0) return { error: "the plugin config is not ready" };
  const target = hostCallTarget(event.params, config, prefix);
  if (typeof target === "string") return { error: target };
  return { event: { ...event, toolName: target.toolName, params: target.params } };
}

// The decision of lib.js for the mapped event, back on the host_call: an
// approval freezes the params of the host_call (the tool and the arguments
// that the card shows), not the bare arguments.
export function hostCallDecision(decision, event) {
  if (!decision || typeof decision !== "object" || decision.block || !decision.params) return decision;
  return { ...decision, params: { tool: event.params.tool, arguments: decision.params } };
}

function rpc(id, method, params) {
  const body = { jsonrpc: "2.0", method };
  if (id !== undefined) body.id = id;
  if (params !== undefined) body.params = params;
  return JSON.stringify(body);
}

// One JSON-RPC answer from a JSON body or a stream of server-sent events.
export function parseRpcBody(contentType, text, id) {
  const pick = (msg) => (msg && typeof msg === "object" && msg.id === id ? msg : undefined);
  if (typeof contentType === "string" && contentType.includes("text/event-stream")) {
    for (const block of text.split(/\r?\n\r?\n/)) {
      const data = block.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n");
      if (!data) continue;
      let msg;
      try {
        msg = JSON.parse(data);
      } catch {
        continue;
      }
      const hit = Array.isArray(msg) ? msg.find(pick) : pick(msg);
      if (hit) return hit;
    }
    throw new Error("no answer in the event stream");
  }
  const msg = JSON.parse(text);
  const hit = Array.isArray(msg) ? msg.find(pick) : pick(msg);
  if (!hit) throw new Error("no answer with the id of the request");
  return hit;
}

// tools/call of one host server tool. The key goes in the Authorization
// header only; no error text holds it.
export async function callHostServer({ url, key, tool, args, signal, fetchImpl = fetch }) {
  const base = {
    Authorization: "Bearer " + key,
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  let session;
  const headers = () => ({
    ...base,
    ...(session ? { "Mcp-Session-Id": session } : {}),
    ...(session ? { "MCP-Protocol-Version": PROTOCOL_VERSION } : {}),
  });
  const post = async (id, method, params) => {
    const res = await fetchImpl(url, { method: "POST", headers: headers(), body: rpc(id, method, params), signal });
    if (id === undefined) {
      if (!res.ok) throw new Error(method + ": HTTP " + res.status);
      return undefined;
    }
    const text = await res.text();
    if (!res.ok) throw new Error(method + ": HTTP " + res.status);
    const sid = res.headers?.get?.("mcp-session-id");
    if (sid && !session) session = sid;
    const msg = parseRpcBody(res.headers?.get?.("content-type") ?? "", text, id);
    if (msg.error) throw new Error(method + ": " + String(msg.error.message ?? "error").slice(0, 300));
    return msg.result;
  };
  try {
    await post(1, "initialize", {
      protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "host-approval", version: "0.1.0" },
    });
    await post(undefined, "notifications/initialized");
    return await post(2, "tools/call", { name: tool, arguments: args });
  } finally {
    if (session) {
      try {
        await fetchImpl(url, { method: "DELETE", headers: headers() });
      } catch {
        // The gateway ends an idle session on its own.
      }
    }
  }
}

// The result of tools/call as a tool result of the product: its text items,
// any other item as JSON, cut to a bound (cap.js cuts again per agent).
export function toToolResult(tool, result) {
  const items = Array.isArray(result?.content) ? result.content : [];
  let text = items.map((c) => (c && c.type === "text" && typeof c.text === "string" ? c.text : JSON.stringify(c))).join("\n");
  if (!text && result?.structuredContent !== undefined) text = JSON.stringify(result.structuredContent);
  if (text.length > MAX_RESULT_CHARS) text = text.slice(0, MAX_RESULT_CHARS) + "\n[host_call: result cut]";
  const isError = result?.isError === true;
  const out = isError ? "host server error: " + text : text;
  // The text in the details too: a Code Mode cell gets the details of a
  // tool that has them, not its content, so without it a host_call from a
  // cell returns no output (seen on 0.16.0: {tool, isError} only).
  return {
    content: [{ type: "text", text: out }],
    details: { tool, isError, text: out },
  };
}

export function createHostCallTool(getState, env = process.env, fetchImpl = fetch) {
  return {
    name: HOST_CALL_TOOL,
    label: "Host call",
    description:
      "Run one tool of the host server (the Windows hosts and WSL distros): the same tools as host__*, for a " +
      "turn where those are not loaded (the web UI). The exact form of a read: " +
      '{tool:"read-command", arguments:{profile:"agent", command}}. The host is named by profile, not ' +
      "connection; a read with a wrong argument or no profile is refused with the right form. Each call that " +
      "is not an open read shows an approval card to the owner in the chat that asked, and runs only when he " +
      "allows it.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["tool"],
      properties: {
        tool: { type: "string", description: "The host server tool, as in host__<tool> (e.g. read-command, run-command)." },
        arguments: { type: "object", description: 'The arguments of that tool, as for host__<tool>. For read-command: {profile:"agent", command}.' },
      },
    },
    getExecutionTimeoutMs() {
      return HOST_CALL_TIMEOUT_MS;
    },
    async execute(_toolCallId, params, signal) {
      const state = getState();
      const config = state?.config;
      if (!config) throw new Error("host_call: the plugin config is not ready");
      const target = hostCallTarget(params, config, config.serverPrefixes[0]);
      if (typeof target === "string") throw new Error("host_call: " + target);
      const key = env[config.mcpKeyEnv];
      if (typeof key !== "string" || key.length < 32) throw new Error("host_call: no gateway key");
      const result = await callHostServer({ url: config.mcpUrl, key, tool: params.tool, args: target.params, signal, fetchImpl });
      return toToolResult(params.tool, result);
    },
  };
}
