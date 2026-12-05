import { test } from "node:test";
import assert from "node:assert/strict";
import { isIP } from "node:net";
import { readFile } from "node:fs/promises";
import { parseConfig } from "../lib.js";
import defaultPlugin, { MAX_SESSIONS, WEB_CHANNEL, agentTurn, makePlugin, splitWebApprover } from "../index.js";

// Turns of the agent itself (webAgentTurnSessions): a web turn with no sender
// ID and no device in a listed session asks for a promptTools tool, as a turn
// of the approver does. At OpenClaw 2026.12.1 the end of a sub-agent and the
// wake of a watcher have this shape: trigger "user", and a requester with the
// channel and senderIsOwner only.

// Lab values, not real IDs. No log line may hold one of them.
const APPROVER = "1000001";
const DEVICE = "dev-5c1a9e0b7d";
const OTHER_DEVICE = "dev-ffff000011";
const SESSION = "agent:infra:dashboard:c0ffee11";
const OTHER_SESSION = "agent:infra:dashboard:c0ffee22";
const KEY = "k".repeat(64);
const IDS = [APPROVER, DEVICE, OTHER_DEVICE, SESSION, OTHER_SESSION, KEY];

const RAW = {
  serverPrefixes: ["host__"],
  readProfile: "agent",
  readList: ["uptime"],
  promptTools: ["browser__browser_fill_form", "github_ask__create_branch"],
  approverId: APPROVER,
  approvalChannel: "telegram",
  mcpUrl: "http://agw:3000/main-host/mcp",
  mcpKeyEnv: "MCP_KEY",
};
const RAW_DEV = { ...RAW, webApproverDeviceIds: [DEVICE] };
const RAW_AGENT = { ...RAW_DEV, webAgentTurnSessions: [SESSION] };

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

// Each log line of each load, for the check that no line holds an ID.
const allLines = [];

async function load(pluginConfig, config = PRODUCT) {
  const plugin = makePlugin({ lookup, retryMs: [5] });
  const hooks = [];
  const lines = [];
  const log = (m) => {
    lines.push(m);
    allLines.push(m);
  };
  const logger = { info: log, error: log, debug: log };
  plugin.register({ pluginConfig, config, logger, on: (n, h) => hooks.push(h),
    registerMcpServerConnectionResolver: () => {} });
  await plugin.ready;
  return { hook: hooks[0], lines };
}

function assertNoIds(lines) {
  for (const line of lines) {
    for (const id of IDS) assert.equal(line.includes(id), false, line);
  }
}

const read = { toolName: "host__read-command", params: { command: "uptime", profile: "agent" } };
const write = { toolName: "host__run-command", params: { command: "id", profile: "agent" } };
const form = { toolName: "browser__browser_fill_form", params: { fields: [] } };
const ask = { toolName: "github_ask__create_branch", params: { owner: "o", repo: "r", branch: "b" } };
const PROMPTS = [form, ask];

// A turn of the agent in a session, with no sender ID and no device.
const agentTurnIn = (sessionKey, requester = {}) => ({
  agentId: "infra", sessionKey, toolCallId: "call-1", trigger: "user",
  requester: { channel: WEB_CHANNEL, senderIsOwner: true, ...requester },
});
const OWNER = { requester: { channel: "telegram", senderId: APPROVER } };
const REFUSAL = "host-approval: an ask tool call is for the approver on his channel only";

function assertCard(r, event, label) {
  assert.ok(r?.requireApproval, `${event.toolName} ${label}`);
  assert.equal(r.block, undefined);
  assert.deepEqual(r.requireApproval.allowedDecisions, ["allow-once", "deny"]);
  assert.deepEqual(r.params, event.params);
}

function assertRefused(hook, ctx, label) {
  for (const event of [...PROMPTS, write, read]) {
    const r = hook(event, ctx);
    assert.equal(r?.block, true, `${event.toolName} ${label}`);
    assert.equal(r.requireApproval, undefined);
  }
}

test("a turn of the agent in a listed session asks for a prompt tool, and a host server call stays refused", async () => {
  const { hook, lines } = await load(RAW_AGENT);
  const ctx = agentTurnIn(SESSION);
  for (const event of PROMPTS) assertCard(hook(event, ctx), event, "agent turn");
  for (const event of [write, read]) assert.equal(hook(event, ctx)?.block, true, event.toolName);
  // With no senderIsOwner, or with another trigger, the same: neither decides.
  for (const event of PROMPTS) {
    assertCard(hook(event, { ...ctx, requester: { channel: WEB_CHANNEL } }), event, "no senderIsOwner");
    assertCard(hook(event, { ...ctx, trigger: "cron" }), event, "cron");
  }
  // The listed device and the approver on his channel ask as before.
  for (const event of [...PROMPTS, write]) {
    assertCard(hook(event, agentTurnIn(SESSION, { deviceId: DEVICE })), event, "device");
    assertCard(hook(event, OWNER), event, "owner");
  }
  assert.ok(lines.some((l) => l.includes("with a web approver, with agent turns in listed sessions")));
  assertNoIds(lines);
});

test("outside a listed session, with a sender ID, or with any device field, the turn is refused as before", async () => {
  const { hook, lines } = await load(RAW_AGENT);
  const cases = [
    ["another session", agentTurnIn(OTHER_SESSION), "a web turn with no verified device"],
    ["a session key with a space", agentTurnIn(` ${SESSION}`), "a web turn with no verified device"],
    ["a longer session key", agentTurnIn(`${SESSION}:x`), "a web turn with no verified device"],
    ["no session key", agentTurnIn(undefined), "a web turn with no verified device"],
    ["a sender ID", agentTurnIn(SESSION, { senderId: "someone" }), "a web turn with no verified device"],
    ["another device", agentTurnIn(SESSION, { deviceId: OTHER_DEVICE }), "a web device that is not in webApproverDeviceIds"],
  ];
  for (const [label, ctx, why] of cases) {
    assertRefused(hook, ctx, label);
    assert.equal(hook(ask, ctx).blockReason, `${REFUSAL} (${why})`, label);
  }
  for (const deviceId of [null, "", " ", 5, [DEVICE], { id: DEVICE }]) {
    assertRefused(hook, agentTurnIn(SESSION, { deviceId }), JSON.stringify(deviceId));
  }
  for (const senderId of [null, "", APPROVER, `${WEB_CHANNEL}:${APPROVER}`]) {
    assertRefused(hook, agentTurnIn(SESSION, { senderId }), JSON.stringify(senderId));
  }
  // Another channel, or no requester, in the listed session.
  assertRefused(hook, { ...agentTurnIn(SESSION), requester: { channel: "telegram" } }, "telegram, no sender");
  assertRefused(hook, { agentId: "infra", sessionKey: SESSION, trigger: "user" }, "no requester");
  assertRefused(hook, { ...agentTurnIn(SESSION), requester: "webchat" }, "a requester that is not an object");
  assertNoIds(lines);
});

test("without the list, a turn of the agent is refused in any session", async () => {
  for (const raw of [RAW_DEV, { ...RAW_DEV, webAgentTurnSessions: [] }]) {
    const { hook, lines } = await load(raw);
    for (const s of [SESSION, OTHER_SESSION]) assertRefused(hook, agentTurnIn(s), s);
    assert.equal(lines.some((l) => l.includes("agent turns")), false);
  }
});

test("the config schema and the manifest take at most 8 session keys, only with a device list", async () => {
  assert.equal(MAX_SESSIONS, 8);
  const m = JSON.parse(await readFile(new URL("../openclaw.plugin.json", import.meta.url), "utf8"));
  assert.deepEqual(defaultPlugin.configSchema.jsonSchema.properties.webAgentTurnSessions,
    m.configSchema.properties.webAgentTurnSessions);
  const eight = Array.from({ length: 8 }, (_, i) => `agent:infra:s${i}`);
  const good = [[], [SESSION], [SESSION, OTHER_SESSION], eight, ["agent:infra:subagent:0f0e0d0c-0000-4000-8000-0001"]];
  for (const list of good) {
    const label = JSON.stringify(list);
    assert.equal(defaultPlugin.configSchema.safeParse({ ...RAW_DEV, webAgentTurnSessions: list }).success, true, label);
    const r = splitWebApprover({ ...RAW_DEV, webAgentTurnSessions: list });
    assert.deepEqual(r.errors, [], label);
    assert.deepEqual(r.sessions, list, label);
    assert.equal(Object.isFrozen(r.sessions), true, label);
    assert.equal(Object.hasOwn(r.rest, "webAgentTurnSessions"), false, label);
  }
  const bad = [SESSION, [""], ["agent:infra"], ["infra:dashboard:x"], ["agent:Infra:x"], [` ${SESSION}`],
    [`${SESSION} `], ["agent:infra:a b"], [5], [null], [...eight, "agent:infra:s8"]];
  for (const list of bad) {
    const label = JSON.stringify(list);
    const parsed = defaultPlugin.configSchema.safeParse({ ...RAW_DEV, webAgentTurnSessions: list });
    assert.equal(parsed.success, false, label);
    assert.match(parsed.error.issues[0].message, /^webAgentTurnSessions: /, label);
    assert.equal(parsed.error.issues.some((i) => i.message.includes("agent:infra:")), false, label);
    const r = splitWebApprover({ ...RAW_DEV, webAgentTurnSessions: list });
    assert.equal(r.errors.length, 1, label);
    assert.deepEqual(r.sessions, [], label);
  }
  // A list that is not empty needs a device list that is not empty.
  for (const raw of [{ ...RAW, webAgentTurnSessions: [SESSION] },
    { ...RAW, webApproverDeviceIds: [], webAgentTurnSessions: [SESSION] }]) {
    assert.deepEqual(splitWebApprover(raw).errors, ["webAgentTurnSessions: only with webApproverDeviceIds"]);
    assert.equal(defaultPlugin.configSchema.safeParse(raw).success, false);
  }
  assert.deepEqual(splitWebApprover({ ...RAW, webAgentTurnSessions: [] }).errors, []);
});

test("a bad session list refuses each tool call, and the error holds no session key", async () => {
  const { hook, lines } = await load({ ...RAW_DEV, webAgentTurnSessions: [SESSION, `${OTHER_SESSION} x`] });
  assert.equal(hook(read, OWNER)?.block, true);
  assert.equal(hook(ask, agentTurnIn(SESSION))?.block, true);
  assert.equal(hook(ask, agentTurnIn(SESSION, { deviceId: DEVICE }))?.block, true);
  assert.ok(lines.some((l) => l.includes("refusing each tool call") && l.includes("webAgentTurnSessions")));
  assertNoIds(lines);
});

test("agentTurn maps only a web turn with no sender and no device in a listed session, for a prompt tool", () => {
  const parsed = parseConfig(RAW);
  assert.equal(parsed.ok, true);
  const config = parsed.config;
  const ctx = agentTurnIn(SESSION);
  const mapped = agentTurn([SESSION], config, ctx, "github_ask__create_branch");
  assert.deepEqual(mapped.requester, { channel: "telegram", senderIsOwner: true, senderId: APPROVER });
  assert.equal(mapped.sessionKey, SESSION);
  // The context it gets stays as it is.
  assert.deepEqual(ctx.requester, { channel: WEB_CHANNEL, senderIsOwner: true });
  const cases = [
    ["no list", [[], config, ctx, "github_ask__create_branch"]],
    ["no config", [[SESSION], undefined, ctx, "github_ask__create_branch"]],
    ["a host tool", [[SESSION], config, ctx, "host__run-command"]],
    ["a tool of no list", [[SESSION], config, ctx, "web_fetch"]],
    ["no tool name", [[SESSION], config, ctx, undefined]],
    ["another session", [[OTHER_SESSION], config, ctx, "github_ask__create_branch"]],
  ];
  for (const [label, args] of cases) assert.equal(agentTurn(...args), ctx, label);
});

test("no log line of these tests holds an ID", () => {
  assert.ok(allLines.length > 0);
  assertNoIds(allLines);
});
