import { test } from "node:test";
import assert from "node:assert/strict";
import { isIP } from "node:net";
import { readFile } from "node:fs/promises";
import { WEB_CHANNEL, makePlugin } from "../index.js";
import {
  HOST_CALL_TOOL, callHostServer, createHostCallTool, hostCallEvent, parseRpcBody, toToolResult,
} from "../host-call.js";
import { READ_TOOLS, isOpenRead, parseConfig, readArgsFault } from "../lib.js";

// Lab values, not real IDs. No log line and no error may hold one of them.
const APPROVER = "1000001";
const DEVICE = "dev-5c1a9e0b7d";
const OTHER_DEVICE = "dev-ffff000011";
const SESSION = "agent:infra:dashboard:c0ffee11";
const KEY = "k".repeat(64);
const IDS = [APPROVER, DEVICE, OTHER_DEVICE, SESSION, KEY];

const RAW = {
  serverPrefixes: ["host__"],
  readProfile: "agent",
  readList: ["uptime"],
  promptTools: ["github_ask__create_branch"],
  approverId: APPROVER,
  approvalChannel: "telegram",
  mcpUrl: "http://agw:3000/main-host/mcp",
  mcpKeyEnv: "MCP_KEY",
};
const RAW_DEV = { ...RAW, webApproverDeviceIds: [DEVICE], webAgentTurnSessions: [SESSION] };

const PRODUCT = {
  approvals: { plugin: { enabled: true, mode: "targets", targets: [{ channel: "telegram", to: APPROVER }] } },
  channels: { telegram: { execApprovals: { enabled: true, approvers: [APPROVER] } } },
  commands: { ownerAllowFrom: ["telegram:" + APPROVER], allowFrom: { telegram: [APPROVER], "*": [] } },
};

async function lookup(host) {
  if (isIP(host)) return [{ address: host, family: isIP(host) }];
  if (host === "agw") return [{ address: "10.96.0.10", family: 4 }];
  throw Object.assign(new Error("getaddrinfo ENOTFOUND " + host), { code: "ENOTFOUND" });
}

const allLines = [];

async function load(pluginConfig, { withTools = true } = {}) {
  const plugin = makePlugin({ lookup, retryMs: [5] });
  const hooks = [];
  const tools = [];
  const lines = [];
  const log = (m) => {
    lines.push(m);
    allLines.push(m);
  };
  const api = { pluginConfig, config: PRODUCT, logger: { info: log, error: log, debug: log },
    on: (n, h) => hooks.push(h), registerMcpServerConnectionResolver: () => {} };
  if (withTools) api.registerTool = (tool, opts) => tools.push({ tool, opts });
  plugin.register(api);
  await plugin.ready;
  return { hook: hooks[0], tools, lines };
}

const call = (tool, args) => ({ toolName: HOST_CALL_TOOL, params: args === undefined ? { tool } : { tool, arguments: args } });
const read = call("read-command", { command: "uptime", profile: "agent" });
const write = call("run-command", { command: "id", profile: "agent" });
const webTurn = (requester) => ({
  agentId: "infra", sessionKey: "agent:infra:dashboard:other", toolCallId: "call-1", trigger: "user",
  requester: { channel: WEB_CHANNEL, senderIsOwner: true, ...requester },
});
const OWNER = { requester: { channel: "telegram", senderId: APPROVER } };
// A turn of the agent in a listed session: no sender ID, no device.
const agentTurn = { agentId: "infra", sessionKey: SESSION, toolCallId: "call-1", trigger: "user",
  requester: { channel: WEB_CHANNEL } };

test("the host mode registers host_call, a plugin tool with no workspace", async () => {
  const { tools } = await load(RAW_DEV);
  assert.equal(tools.length, 1);
  assert.equal(tools[0].tool.name, HOST_CALL_TOOL);
  assert.deepEqual(tools[0].opts, { workspaceAccess: false });
  assert.deepEqual(tools[0].tool.parameters.required, ["tool"]);
});

test("a product with no registerTool loads as before", async () => {
  const { hook, lines } = await load(RAW_DEV, { withTools: false });
  assert.ok(lines.some((l) => l.includes("loaded, 1 read lines")));
  assert.ok(hook(write, OWNER)?.requireApproval);
});

test("the manifest declares the tool", async () => {
  const m = JSON.parse(await readFile(new URL("../openclaw.plugin.json", import.meta.url), "utf8"));
  assert.deepEqual(m.contracts.tools, [HOST_CALL_TOOL]);
});

test("a host_call from a listed web device asks with the card of the host call; a listed read runs", async () => {
  const { hook } = await load(RAW_DEV);
  const r = hook(write, webTurn({ deviceId: DEVICE }));
  assert.ok(r?.requireApproval);
  assert.equal(r.block, undefined);
  assert.equal(r.requireApproval.title, "Host command");
  assert.ok(r.requireApproval.description.includes("host__run-command"));
  assert.deepEqual(r.requireApproval.allowedDecisions, ["allow-once", "deny"]);
  // The approval freezes the whole host_call, not the bare arguments.
  assert.deepEqual(r.params, write.params);
  assert.equal(hook(read, webTurn({ deviceId: DEVICE })), undefined);
  // The same on the channel of the approver.
  assert.deepEqual(hook(write, OWNER).params, write.params);
  assert.equal(hook(read, OWNER), undefined);
});

test("a host_call from anyone else is refused before a card, a listed read too", async () => {
  const { hook, lines } = await load(RAW_DEV);
  const others = [
    webTurn({ deviceId: OTHER_DEVICE }), webTurn({}), { requester: { channel: "telegram", senderId: "2000002" } },
    {}, agentTurn,
  ];
  for (const ctx of others) {
    for (const ev of [write, read]) {
      const r = hook(ev, ctx);
      assert.equal(r?.block, true, JSON.stringify(ctx));
      assert.equal(r.requireApproval, undefined);
    }
  }
  for (const line of lines) for (const id of IDS) assert.equal(line.includes(id), false, line);
});

test("the agent in a listed session gets a card for a prompt tool, not for a host_call", async () => {
  const { hook } = await load(RAW_DEV);
  assert.ok(hook({ toolName: "github_ask__create_branch", params: { owner: "o" } }, agentTurn)?.requireApproval);
  assert.equal(hook(write, agentTurn)?.block, true);
});

test("a host_call of a bad shape or an unknown tool is refused", async () => {
  const { hook } = await load(RAW_DEV);
  const bad = [
    { toolName: HOST_CALL_TOOL, params: null },
    { toolName: HOST_CALL_TOOL, params: [] },
    { toolName: HOST_CALL_TOOL, params: {} },
    { toolName: HOST_CALL_TOOL, params: { tool: "run-command", arguments: [] } },
    { toolName: HOST_CALL_TOOL, params: { tool: "run-command", arguments: "id" } },
    { toolName: HOST_CALL_TOOL, params: { tool: "run-command", arguments: {}, extra: 1 } },
    call("rm-everything", {}),
    call("__proto__", {}),
  ];
  for (const ev of bad) {
    const r = hook(ev, OWNER);
    assert.equal(r?.block, true, JSON.stringify(ev.params));
    assert.match(r.blockReason, /^host-approval: host_call: /);
  }
});

test("while the routes are not checked or the config is bad, host_call is refused", async () => {
  const { hook } = await load({ ...RAW_DEV, mcpUrl: "not a url" });
  assert.equal(hook(write, OWNER)?.block, true);
  assert.equal(hook(read, OWNER)?.block, true);
});

test("hostCallEvent maps only host_call", () => {
  const parsed = parseConfig(RAW);
  assert.ok(parsed.ok);
  const other = { toolName: "exec", params: { command: "ls" } };
  assert.equal(hostCallEvent(other, parsed.config).event, other);
  assert.deepEqual(hostCallEvent(write, parsed.config).event,
    { toolName: "host__run-command", params: { command: "id", profile: "agent" } });
  assert.deepEqual(hostCallEvent(call("list-connections"), parsed.config).event,
    { toolName: "host__list-connections", params: {} });
  assert.ok(hostCallEvent(write, undefined).error);
});

function fakeFetch(answers) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init, body: init.body ? JSON.parse(init.body) : undefined });
    const a = answers.shift() ?? { status: 202, body: "" };
    const headers = new Map(Object.entries(a.headers ?? {}));
    return { ok: a.status < 300, status: a.status, headers: { get: (k) => headers.get(k.toLowerCase()) ?? null },
      text: async () => a.body };
  };
  return { fn, calls };
}

test("callHostServer: initialize, initialized, tools/call with the session, then DELETE", async () => {
  const sse = "event: message\ndata: " + JSON.stringify({ jsonrpc: "2.0", id: 2, result: { content: [{ type: "text", text: "up 3 days" }] } }) + "\n\n";
  const { fn, calls } = fakeFetch([
    { status: 200, headers: { "content-type": "application/json", "mcp-session-id": "s-1" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18" } }) },
    { status: 202, body: "" },
    { status: 200, headers: { "content-type": "text/event-stream" }, body: sse },
    { status: 200, body: "" },
  ]);
  const result = await callHostServer({ url: "http://agw:3000/main-host/mcp", key: KEY, tool: "read-command",
    args: { command: "uptime", profile: "agent" }, fetchImpl: fn });
  assert.deepEqual(result.content, [{ type: "text", text: "up 3 days" }]);
  assert.deepEqual(calls.map((c) => c.body?.method ?? c.init.method),
    ["initialize", "notifications/initialized", "tools/call", "DELETE"]);
  assert.equal(calls[0].init.headers.Authorization, "Bearer " + KEY);
  assert.equal(calls[0].init.headers["Mcp-Session-Id"], undefined);
  for (const c of calls.slice(1)) assert.equal(c.init.headers["Mcp-Session-Id"], "s-1");
  assert.deepEqual(calls[2].body.params, { name: "read-command", arguments: { command: "uptime", profile: "agent" } });
});

test("callHostServer: an HTTP or RPC error is thrown with no key in it", async () => {
  const a = fakeFetch([{ status: 401, body: "no" }]);
  await assert.rejects(callHostServer({ url: "http://agw/mcp", key: KEY, tool: "uptime", args: {}, fetchImpl: a.fn }),
    (e) => /initialize: HTTP 401/.test(e.message) && !e.message.includes(KEY));
  const b = fakeFetch([
    { status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }) },
    { status: 202, body: "" },
    { status: 200, headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, error: { code: -32602, message: "bad args" } }) },
  ]);
  await assert.rejects(callHostServer({ url: "http://agw/mcp", key: KEY, tool: "x", args: {}, fetchImpl: b.fn }),
    (e) => e.message === "tools/call: bad args");
});

test("parseRpcBody picks the answer with the id, from JSON or an event stream", () => {
  assert.deepEqual(parseRpcBody("application/json", JSON.stringify({ id: 2, result: 1 }), 2), { id: 2, result: 1 });
  const s = "data: " + JSON.stringify({ id: 9, method: "notify" }) + "\n\ndata: " + JSON.stringify({ id: 2, result: 2 }) + "\n\n";
  assert.deepEqual(parseRpcBody("text/event-stream", s, 2), { id: 2, result: 2 });
  assert.throws(() => parseRpcBody("text/event-stream", "data: {}\n\n", 2));
  assert.throws(() => parseRpcBody("application/json", JSON.stringify({ id: 3 }), 2));
});

test("toToolResult: the text items, and an error marked", () => {
  assert.deepEqual(toToolResult("read-command", { content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] }),
    { content: [{ type: "text", text: "a\nb" }], details: { tool: "read-command", isError: false, text: "a\nb" } });
  const e = toToolResult("run-command", { content: [{ type: "text", text: "denied" }], isError: true });
  assert.equal(e.content[0].text, "host server error: denied");
  assert.equal(e.details.isError, true);
  // A Code Mode cell reads the details: the same text as the content.
  assert.equal(e.details.text, "host server error: denied");
});

test("execute: no config, no key or a bad shape fails before any request; else it calls the checked route", async () => {
  const parsed = parseConfig(RAW);
  const ok = { content: [{ type: "text", text: "done" }] };
  const answers = () => [
    { status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }) },
    { status: 202, body: "" },
    { status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 2, result: ok }) },
  ];
  const f1 = fakeFetch(answers());
  await assert.rejects(createHostCallTool(() => ({ pending: true }), { MCP_KEY: KEY }, f1.fn).execute("c", write.params));
  await assert.rejects(createHostCallTool(() => ({ config: parsed.config }), {}, f1.fn).execute("c", write.params));
  await assert.rejects(createHostCallTool(() => ({ config: parsed.config }), { MCP_KEY: KEY }, f1.fn)
    .execute("c", { tool: "nope" }));
  assert.equal(f1.calls.length, 0);
  const f2 = fakeFetch(answers());
  const r = await createHostCallTool(() => ({ config: parsed.config }), { MCP_KEY: KEY }, f2.fn).execute("c", write.params);
  assert.equal(r.content[0].text, "done");
  assert.equal(f2.calls[0].url, RAW.mcpUrl);
  assert.deepEqual(f2.calls[2].body.params, { name: "run-command", arguments: { command: "id", profile: "agent" } });
});

const READS_DEV = { ...RAW_DEV, readTools: [...READ_TOOLS] };
const refusal = (r) => {
  assert.equal(r?.block, true);
  assert.equal(r.requireApproval, undefined);
  return r.blockReason;
};

test("a read with connection for profile is refused with the right form, never a card", async () => {
  const { hook } = await load(READS_DEV);
  for (const ctx of [OWNER, webTurn({ deviceId: DEVICE })]) {
    assert.equal(refusal(hook(call("read-command", { connection: "agent", command: "df -h" }), ctx)),
      'host-approval: host_call: read-command takes {profile, command}; "connection" is not an argument, send profile:"agent"');
  }
  assert.match(refusal(hook(call("read-command", { connectionName: "agent", command: "df -h" }), OWNER)),
    /"connectionName" is not an argument, send profile:"agent"$/);
  // Another host: the hint does not send the agent to the read profile.
  assert.match(refusal(hook(call("read-command", { connection: "agent-windows", command: "ver" }), OWNER)),
    /"connection" is not an argument, send that name as profile \(only profile:"agent" runs with no card\)$/);
  // With the profile there, the wrong key goes.
  assert.match(refusal(hook(call("read-command", { connection: "agent", profile: "agent", command: "df -h" }), OWNER)),
    /"connection" is not an argument, leave it out$/);
  assert.match(refusal(hook(call("list-connections", { profile: "agent" }), OWNER)),
    /list-connections takes no arguments; "profile" is not an argument, leave it out$/);
  // A key that is not a plain name is not in the reason, so not in the log.
  assert.match(refusal(hook(call("read-command", { "a\nb": 1, profile: "agent", command: "df -h" }), OWNER)),
    /a key of the call is not an argument, leave it out$/);
});

test("a read that needs a profile and has none is refused with the right form", async () => {
  const { hook } = await load(READS_DEV);
  for (const none of [{}, { profile: undefined }, { profile: null }, { profile: "" }]) {
    assert.equal(refusal(hook(call("read-command", { command: "df -h", ...none }), OWNER)),
      'host-approval: host_call: read-command takes {profile, command}; no profile is given, send profile:"agent"');
  }
  assert.match(refusal(hook(call("sftp-list", { remotePath: "/var/log" }), OWNER)), /no profile is given/);
  assert.match(refusal(hook(call("sftp-download", { remotePath: "/etc/hostname" }), OWNER)), /no profile is given/);
});

test("each read in its right form runs with no card, the ones with an optional profile too", async () => {
  const { hook } = await load(READS_DEV);
  for (const [tool, args] of [
    ["read-command", { profile: "agent", command: "df -h" }],
    ["sftp-list", { profile: "agent", remotePath: "/var/log", maxEntries: 5 }],
    ["sftp-download", { profile: "agent", remotePath: "/etc/hostname" }],
    ["list-connections", undefined],
    ["list-sessions", {}],
    ["read-session-output", { name: "tail", lines: 5 }],
  ]) {
    assert.equal(hook(call(tool, args), OWNER), undefined, tool);
  }
});

test("another profile, each write and a read that is not open still take the card", async () => {
  const { hook } = await load(READS_DEV);
  for (const [tool, args] of [
    ["read-command", { profile: "agent-windows", command: "df -h" }],
    ["list-sessions", { profile: "agent-windows" }],
    ["run-command", { profile: "agent", command: "id" }],
    ["run-command", { command: "id" }],
    ["run-command", { connection: "agent", command: "id" }],
  ]) {
    const ev = call(tool, args);
    const r = hook(ev, OWNER);
    assert.ok(r?.requireApproval, `${tool} ${JSON.stringify(args)}`);
    assert.equal(r.block, undefined);
    assert.deepEqual(r.params, ev.params);
  }
  // With no readTools, the call takes the card as before.
  const closed = await load(RAW_DEV);
  assert.ok(closed.hook(call("read-command", { connection: "agent", command: "df -h" }), OWNER)?.requireApproval);
});

test("an argument that the server has but the open reads do not list still takes the card", () => {
  // No read tool has such an argument at the pinned release, so the schema
  // of a later one stands in.
  const { config } = parseConfig({ ...RAW, readTools: [...READ_TOOLS] });
  const later = { "read-command": ["profile", "command", "session"] };
  const args = { profile: "agent", command: "df -h", session: "s" };
  assert.equal(readArgsFault("read-command", args, config, later), undefined);
  assert.equal(isOpenRead("read-command", args, config), false);
  assert.match(readArgsFault("read-command", args, config), /"session" is not an argument, leave it out$/);
});

test("the host__ path keeps its card for a read with wrong arguments", async () => {
  const { hook } = await load(READS_DEV);
  assert.ok(hook({ toolName: "host__read-command", params: { connection: "agent", command: "df -h" } }, OWNER)?.requireApproval);
});

test("the description gives the exact form of a read", () => {
  const { description } = createHostCallTool(() => undefined);
  assert.ok(description.includes('{tool:"read-command", arguments:{profile:"agent", command}}'));
});
