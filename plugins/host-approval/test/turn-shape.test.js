import { test } from "node:test";
import assert from "node:assert/strict";
import { isIP } from "node:net";
import { WEB_CHANNEL, hookShape, isRequesterRefusal, makePlugin, resolveShape } from "../index.js";

// Lab values, not real IDs. No log line may hold one of them.
const APPROVER = "1000001";
const WEB = "0f0e0d0c-0000-4000-8000-000000000001";
const OTHER = "2000002";
const DEVICE = "dev-5c1a9e0b7d";
const SESSION = "agent:infra:dashboard:c0ffee11";
const SESSION_ID = "sess-9b8a7c6d";
const RUN = "run-1a2b3c4d";
const CALL = "call-e5f6a7b8";
const CONVERSATION = "conv-77aa88bb";
const KEY = "k".repeat(64);
const IDS = [APPROVER, WEB, OTHER, DEVICE, SESSION, SESSION_ID, RUN, CALL, CONVERSATION, KEY];

const RAW = {
  serverPrefixes: ["host__"],
  readProfile: "agent",
  readList: ["uptime"],
  promptTools: ["browser__browser_fill_form", "github_ask__create_branch"],
  approverId: APPROVER,
  approvalChannel: "telegram",
  webApproverId: WEB,
  mcpUrl: "http://agw:3000/main-host/mcp",
  mcpKeyEnv: "MCP_KEY",
};

const PRODUCT = {
  approvals: { plugin: { enabled: true, mode: "targets", targets: [{ channel: "telegram", to: APPROVER }] } },
  channels: { telegram: { execApprovals: { enabled: true, approvers: [APPROVER] } } },
  commands: { ownerAllowFrom: [`telegram:${APPROVER}`], allowFrom: { telegram: [APPROVER], "*": [] } },
};

async function lookup(host) {
  if (isIP(host)) return [{ address: host, family: isIP(host) }];
  if (host === "agw") return [{ address: "10.96.0.10", family: 4 }];
  throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" });
}

async function load() {
  const plugin = makePlugin({ lookup, retryMs: [5] });
  const hooks = [];
  const resolvers = [];
  const lines = [];
  const logger = { info: (m) => lines.push(m), error: (m) => lines.push(m), debug: (m) => lines.push(m) };
  plugin.register({ pluginConfig: RAW, config: PRODUCT, logger, on: (n, h) => hooks.push(h),
    registerMcpServerConnectionResolver: (r) => resolvers.push(r) });
  await plugin.ready;
  return { hook: hooks[0], resolve: resolvers[0].resolve, lines };
}

function assertNoIds(lines) {
  for (const line of lines) {
    for (const id of IDS) assert.equal(line.includes(id), false, line);
  }
}

const HOOK_SHAPE = "host-approval: shape of the stopped turn: ";
const RESOLVE_SHAPE = "host-approval: no host server connection for the turn: ";

const read = { toolName: "host__read-command", params: { command: "uptime", profile: "agent" } };
const write = { toolName: "host__run-command", params: { command: "id", profile: "agent" } };
const form = { toolName: "browser__browser_fill_form", params: { fields: [] } };
const ask = { toolName: "github_ask__create_branch", params: { owner: "o", repo: "r", branch: "b" } };

// The tests named "2026.11.13 shape" document the hook context as the lab
// saw it at OpenClaw 2026.11.13. The image is at 2026.12.1 now. By its
// source, attempt-tool-prepare.ts still builds the hook context of the
// bundle MCP tools with no requester (it adds approvalReviewerDeviceId and
// channelId), and the requester of a core tool may carry deviceId, which
// webApproverDeviceIds maps (test/web-device.test.js). A live shape test
// decides what 2026.12.1 gives.

// The hook context of an MCP tool (host__*, github_ask__*) at OpenClaw
// 2026.11.13, listed or called through dispatch_action, on any channel: the
// embedded runner wraps the bundle MCP tools with the hook context of
// attempt-tool-prepare.ts (toolHookContext), which has no requester and no
// trigger. channelId is the current conversation, if the turn has one.
const mcpCtx = (toolName, channelId) => ({
  agentId: "infra", sessionKey: SESSION, sessionId: SESSION_ID, runId: RUN, toolName, toolCallId: CALL,
  ...(channelId === undefined ? {} : { channelId }), trace: { traceId: RUN },
});

// The hook context of a core or plugin tool on a turn of the Control UI
// at 2026.11.13 (agent-tools.assembly.ts): the requester of
// buildHarnessHostRequester, with the channel and no sender ID, because the
// Gateway sets no SenderId for an operator UI client
// (gateway-client-identity.ts, resolveChatSendCallerContext).
const coreWebCtx = (toolName, requester = { channel: WEB_CHANNEL, senderIsOwner: true }) => ({
  agentId: "infra", sessionKey: SESSION, sessionId: SESSION_ID, runId: RUN, toolName, toolCallId: CALL,
  requester, trigger: "user",
});

test("2026.11.13 shape: an MCP tool on a web UI turn has no requester, is refused before a card, and the shape says so", async () => {
  const { hook, lines } = await load();
  for (const channelId of [undefined, WEB_CHANNEL, CONVERSATION, `${WEB_CHANNEL}:${WEB}`]) {
    for (const event of [ask, write]) {
      const r = hook(event, mcpCtx(event.toolName, channelId));
      assert.equal(r?.block, true, `${event.toolName} ${channelId}`);
      assert.equal(r.requireApproval, undefined);
      assert.match(r.blockReason, /\(the turn has no requester\)$/);
    }
  }
  const shapes = lines.filter((l) => l.startsWith(HOOK_SHAPE)).map((l) => l.slice(HOOK_SHAPE.length));
  assert.equal(shapes.length, 8);
  const tail = "requesterKeys=absent channel=none trigger=none hasSenderId=false hasDeviceId=false hasRequesterDeviceId=false";
  assert.deepEqual(shapes.slice(0, 2), Array(2).fill(`ctxKeys=agentId,runId,sessionId,sessionKey,toolCallId,toolName,trace ${tail}`));
  for (const shape of shapes.slice(2)) {
    assert.equal(shape, `ctxKeys=agentId,channelId,runId,sessionId,sessionKey,toolCallId,toolName,trace ${tail}`);
  }
  assertNoIds(lines);
});

test("2026.11.13 shape: the same MCP context in the direct chat of the approver asks, by the channelId rule of lib.js", async () => {
  const { hook, lines } = await load();
  assert.ok(hook(write, mcpCtx(write.toolName, `telegram:${APPROVER}`))?.requireApproval);
  assert.ok(hook(ask, mcpCtx(ask.toolName, `telegram:${APPROVER}`))?.requireApproval);
  assert.equal(hook(read, mcpCtx(read.toolName, `telegram:${APPROVER}`)), undefined);
  assert.equal(lines.filter((l) => l.startsWith(HOOK_SHAPE)).length, 0);
});

test("2026.11.13 shape: a core tool on a web UI turn has a requester with no sender ID; with no webApproverDeviceIds, senderIsOwner or a device ID never counts", async () => {
  const { hook, lines } = await load();
  const r = hook(form, coreWebCtx(form.toolName));
  assert.equal(r?.block, true);
  assert.equal(r.requireApproval, undefined);
  assert.match(r.blockReason, /\(a web UI sender that is not webApproverId\)$/);
  for (const requester of [
    { channel: WEB_CHANNEL, senderIsOwner: true },
    { channel: WEB_CHANNEL, senderIsOwner: true, deviceId: DEVICE },
    { channel: WEB_CHANNEL, deviceId: WEB },
    { channel: WEB_CHANNEL, accountId: WEB },
    { channel: WEB_CHANNEL, roleIds: [WEB] },
  ]) {
    for (const event of [form, ask, write, read]) {
      const d = hook(event, coreWebCtx(event.toolName, requester));
      assert.equal(d?.block, true, `${event.toolName} ${JSON.stringify(requester)}`);
      assert.equal(d.requireApproval, undefined);
    }
  }
  const shapes = lines.filter((l) => l.startsWith(HOOK_SHAPE)).map((l) => l.slice(HOOK_SHAPE.length));
  const keys = "ctxKeys=agentId,requester,runId,sessionId,sessionKey,toolCallId,toolName,trigger";
  assert.equal(shapes[0], `${keys} requesterKeys=channel,senderIsOwner channel=webchat trigger=user hasSenderId=false hasDeviceId=false hasRequesterDeviceId=false`);
  assert.ok(shapes.includes(`${keys} requesterKeys=channel,deviceId,senderIsOwner channel=webchat trigger=user hasSenderId=false hasDeviceId=true hasRequesterDeviceId=true`));
  assertNoIds(lines);
});

test("the resolver: with no sender ID, or another one, no connection, and the shape says so", async () => {
  const before = process.env.MCP_KEY;
  process.env.MCP_KEY = KEY;
  try {
    const { resolve, lines } = await load();
    for (const ctx of [{ messageChannel: WEB_CHANNEL }, { messageChannel: WEB_CHANNEL, agentAccountId: "default" },
                       { messageChannel: WEB_CHANNEL, requesterSenderId: OTHER }, {}, undefined]) {
      assert.equal(await resolve(ctx), null, JSON.stringify(ctx));
    }
    const shapes = lines.filter((l) => l.startsWith(RESOLVE_SHAPE)).map((l) => l.slice(RESOLVE_SHAPE.length));
    assert.deepEqual(shapes, [
      "ctxKeys=messageChannel channel=webchat trigger=none hasSenderId=false hasDeviceId=false",
      "ctxKeys=agentAccountId,messageChannel channel=webchat trigger=none hasSenderId=false hasDeviceId=false",
      "ctxKeys=messageChannel,requesterSenderId channel=webchat trigger=none hasSenderId=true hasDeviceId=false",
      "ctxKeys=- channel=none trigger=none hasSenderId=false hasDeviceId=false",
      "ctxKeys=- channel=none trigger=none hasSenderId=false hasDeviceId=false",
    ]);
    // The approver on his channel connects, with no shape line.
    const count = lines.length;
    assert.notEqual(await resolve({ messageChannel: "telegram", requesterSenderId: APPROVER }), null);
    assert.equal(lines.length, count);
    assertNoIds(lines);
  } finally {
    if (before === undefined) delete process.env.MCP_KEY;
    else process.env.MCP_KEY = before;
  }
});

test("a call that the requester check does not stop logs no shape", async () => {
  const { hook, lines } = await load();
  const owner = { requester: { channel: "telegram", senderId: APPROVER } };
  assert.equal(hook(read, owner), undefined);
  assert.ok(hook(write, owner)?.requireApproval);
  assert.equal(hook({ toolName: "web_fetch", params: {} }, mcpCtx("web_fetch")), undefined);
  assert.equal(hook({ toolName: "host__made-up", params: {} }, owner)?.block, true);
  assert.equal(lines.filter((l) => l.startsWith(HOOK_SHAPE)).length, 0);
});

test("hookShape and resolveShape: names and booleans only", () => {
  const none = "requesterKeys=absent channel=none trigger=none hasSenderId=false hasDeviceId=false hasRequesterDeviceId=false";
  assert.equal(hookShape(undefined), `ctxKeys=- ${none}`);
  assert.equal(hookShape([]), `ctxKeys=- ${none}`);
  assert.equal(hookShape({ requester: "x" }), `ctxKeys=requester ${none}`);
  assert.equal(hookShape({ requester: {} }),
    "ctxKeys=requester requesterKeys=- channel=none trigger=none hasSenderId=false hasDeviceId=false hasRequesterDeviceId=false");
  // A channel or a trigger that is not a plain name, and a key that is not
  // a plain name, never show.
  const odd = hookShape({ requester: { channel: `webchat:${WEB}`, senderId: " " }, trigger: OTHER,
    [`k ${WEB}`]: 1, [WEB]: 1 });
  assert.equal(odd, "ctxKeys=requester,trigger requesterKeys=channel,senderId channel=other trigger=other " +
    "hasSenderId=false hasDeviceId=false hasRequesterDeviceId=false");
  // A device ID outside the requester is a device ID, but not the
  // requester's: only requester.deviceId maps a web turn.
  assert.match(hookShape({ approvalReviewerDeviceId: DEVICE }), /hasDeviceId=true hasRequesterDeviceId=false$/);
  assert.match(hookShape({ deviceId: DEVICE }), /hasDeviceId=true hasRequesterDeviceId=false$/);
  assert.match(hookShape({ requester: { deviceId: DEVICE } }), /hasDeviceId=true hasRequesterDeviceId=true$/);
  assert.match(hookShape({ requester: { deviceId: " " } }), /hasDeviceId=false hasRequesterDeviceId=false$/);
  assert.match(hookShape({ requester: { senderId: WEB } }), /hasSenderId=true hasDeviceId=false hasRequesterDeviceId=false$/);
  // At most 40 key names.
  const many = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`k${String(i).padStart(2, "0")}`, i]));
  const shape = hookShape(many);
  assert.ok(shape.startsWith("ctxKeys=k00,k01,"));
  assert.ok(shape.includes(",k39,... "));
  assert.equal(shape.includes("k40"), false);
  assert.equal(resolveShape({ messageChannel: "Telegram", requesterSenderId: APPROVER, deviceId: DEVICE, trigger: "user" }),
    "ctxKeys=deviceId,messageChannel,requesterSenderId,trigger channel=other trigger=user hasSenderId=true hasDeviceId=true");
  for (const s of [odd, shape, hookShape({ approvalReviewerDeviceId: DEVICE }), resolveShape({ requesterSenderId: APPROVER })]) {
    for (const id of IDS) assert.equal(s.includes(id), false, s);
  }
});

test("isRequesterRefusal: the requester check of lib.js only", () => {
  const reason = "host-approval: a host server call is for the approver on his channel only";
  assert.equal(isRequesterRefusal({ block: true, blockReason: reason }), true);
  assert.equal(isRequesterRefusal({ block: true, blockReason: `${reason} (the turn has no requester)` }), true);
  assert.equal(isRequesterRefusal({ block: true, blockReason: "host-approval: an ask tool call is for the approver on his channel only (a web UI sender that is not webApproverId)" }), true);
  assert.equal(isRequesterRefusal({ block: true, blockReason: "host-approval: unknown tool of the host server: x" }), false);
  assert.equal(isRequesterRefusal({ block: true, blockReason: `${reason}, or not (x)` }), false);
  assert.equal(isRequesterRefusal({ requireApproval: {} }), false);
  assert.equal(isRequesterRefusal({ block: false, blockReason: reason }), false);
  assert.equal(isRequesterRefusal(undefined), false);
});
