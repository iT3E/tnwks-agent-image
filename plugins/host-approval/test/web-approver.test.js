import { test } from "node:test";
import assert from "node:assert/strict";
import { isIP } from "node:net";
import { readFile } from "node:fs/promises";
import { parseConfig } from "../lib.js";
import defaultPlugin, {
  WEB_CHANNEL, explainRefusal, makePlugin, splitWebApprover, webConnection, webTurn,
} from "../index.js";

// Lab values, not real IDs.
const APPROVER = "1000001";
const WEB = "0f0e0d0c-0000-4000-8000-000000000001";
const KEY = "k".repeat(64);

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
const RAW_WEB = { ...RAW, webApproverId: WEB };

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

async function load(pluginConfig) {
  const plugin = makePlugin({ lookup, retryMs: [5] });
  const hooks = [];
  const resolvers = [];
  const lines = [];
  const logger = { info: (m) => lines.push(m), error: (m) => lines.push(m), debug: (m) => lines.push(m) };
  plugin.register({ pluginConfig, config: PRODUCT, logger, on: (n, h) => hooks.push(h),
    registerMcpServerConnectionResolver: (r) => resolvers.push(r) });
  await plugin.ready;
  return { hook: hooks[0], resolve: resolvers[0].resolve, lines };
}

const read = { toolName: "host__read-command", params: { command: "uptime", profile: "agent" } };
const write = { toolName: "host__run-command", params: { command: "id", profile: "agent" } };
const form = { toolName: "browser__browser_fill_form", params: { fields: [] } };
const ask = { toolName: "github_ask__create_branch", params: { owner: "o", repo: "r", branch: "b" } };
const webTurnOf = (senderId) => ({ requester: { channel: WEB_CHANNEL, senderId }, channelId: WEB_CHANNEL,
  sessionKey: "agent:infra:dashboard:x" });
const OWNER = { requester: { channel: "telegram", senderId: APPROVER } };

test("splitWebApprover: no key leaves the config as it is", () => {
  const r = splitWebApprover(RAW);
  assert.equal(r.rest, RAW);
  assert.equal(r.id, undefined);
  assert.deepEqual(r.errors, []);
  for (const raw of [undefined, null, [], "x"]) assert.deepEqual(splitWebApprover(raw).errors, []);
});

test("splitWebApprover: a good ID comes out, and lib.js parses the rest", () => {
  const r = splitWebApprover(RAW_WEB);
  assert.equal(r.id, WEB);
  assert.deepEqual(r.errors, []);
  assert.equal(Object.hasOwn(r.rest, "webApproverId"), false);
  assert.ok(parseConfig(r.rest).ok);
  // lib.js alone still refuses the key: only index.js takes it.
  assert.equal(parseConfig(RAW_WEB).ok, false);
});

test("splitWebApprover: a bad ID is an error", () => {
  for (const bad of ["", " ", ` ${WEB}`, `${WEB} `, `webchat:${WEB}`, "a b", "*", "-x", "x".repeat(129), 5, null, [WEB], {}]) {
    const r = splitWebApprover({ ...RAW, webApproverId: bad });
    assert.equal(r.id, undefined, JSON.stringify(bad));
    assert.equal(r.errors.length, 1, JSON.stringify(bad));
  }
});

test("the config schema takes webApproverId in the host mode only", async () => {
  assert.equal(defaultPlugin.configSchema.safeParse(RAW_WEB).success, true);
  assert.equal(defaultPlugin.configSchema.safeParse(RAW).success, true);
  assert.equal(defaultPlugin.configSchema.safeParse({ ...RAW, webApproverId: "" }).success, false);
  assert.equal(defaultPlugin.configSchema.jsonSchema.properties.webApproverId.type, "string");
  const m = JSON.parse(await readFile(new URL("../openclaw.plugin.json", import.meta.url), "utf8"));
  assert.equal(m.configSchema.properties.webApproverId.type, "string");
});

test("a bad webApproverId refuses each tool call", async () => {
  const { hook, lines } = await load({ ...RAW, webApproverId: "a b" });
  assert.equal(hook(read, OWNER)?.block, true);
  assert.equal(hook({ toolName: "web_fetch", params: {} }, OWNER)?.block, true);
  assert.ok(lines.some((l) => l.includes("refusing each tool call") && l.includes("webApproverId")));
});

test("a web turn of the web approver asks, as a turn of the approver does", async () => {
  const { hook } = await load(RAW_WEB);
  for (const senderId of [WEB, `${WEB_CHANNEL}:${WEB}`]) {
    const ctx = webTurnOf(senderId);
    for (const event of [form, ask, write]) {
      const r = hook(event, ctx);
      assert.ok(r?.requireApproval, `${event.toolName} ${senderId}`);
      assert.equal(r.block, undefined);
      assert.deepEqual(r.requireApproval.allowedDecisions, ["allow-once", "deny"]);
      assert.deepEqual(r.params, event.params);
    }
    assert.equal(hook(read, ctx), undefined);
  }
  // The approver on his channel is as before.
  assert.ok(hook(ask, OWNER)?.requireApproval);
  assert.ok(hook(write, { channelId: `telegram:${APPROVER}` })?.requireApproval);
});

test("any other web turn is refused before a card", async () => {
  const { hook } = await load(RAW_WEB);
  const others = [
    webTurnOf("0f0e0d0c-0000-4000-8000-000000000002"),
    webTurnOf(APPROVER),
    webTurnOf(`${WEB}x`),
    webTurnOf(`x${WEB}`),
    webTurnOf(WEB.toUpperCase()),
    webTurnOf(`telegram:${WEB}`),
    webTurnOf(` ${WEB}`),
    webTurnOf(""),
    webTurnOf(undefined),
    { requester: { channel: "Webchat", senderId: WEB } },
    { requester: { channel: "webchat ", senderId: WEB } },
    { requester: { channel: "irc", senderId: WEB } },
    { requester: { channel: "telegram", senderId: WEB } },
    { requester: { senderId: WEB } },
  ];
  for (const ctx of others) {
    for (const event of [form, ask, write, read]) {
      const r = hook(event, ctx);
      assert.equal(r?.block, true, `${event.toolName} ${JSON.stringify(ctx)}`);
      assert.equal(r.requireApproval, undefined);
    }
  }
});

test("a web turn with no requester never counts, whatever its conversation ID or session key", async () => {
  const { hook } = await load(RAW_WEB);
  for (const ctx of [undefined, {}, { channelId: WEB_CHANNEL }, { channelId: `webchat:${WEB}` }, { channelId: WEB },
                     { sessionKey: `agent:infra:webchat:direct:${WEB}` }]) {
    const r = hook(ask, ctx);
    assert.equal(r?.block, true, JSON.stringify(ctx));
    assert.match(r.blockReason, /\(the turn has no requester\)$/);
  }
});

test("with no webApproverId, a web turn stays refused (D188), and the reason says so", async () => {
  const { hook } = await load(RAW);
  const r = hook(ask, webTurnOf(WEB));
  assert.equal(r?.block, true);
  assert.equal(r.blockReason, "host-approval: an ask tool call is for the approver on his channel only " +
    "(a web UI turn, and webApproverId is not set)");
  assert.match(hook(form, webTurnOf(WEB)).blockReason, /browser form call is for the approver/);
});

test("the refusal names the case, with no ID", async () => {
  const { hook, lines } = await load(RAW_WEB);
  const other = "0f0e0d0c-0000-4000-8000-000000000002";
  assert.match(hook(ask, webTurnOf(other)).blockReason, /an ask tool call is for the approver .*\(a web UI sender that is not webApproverId\)$/);
  // Another channel: the reason of lib.js, with no case.
  assert.equal(hook(write, { requester: { channel: "irc", senderId: APPROVER } }).blockReason,
    "host-approval: a host server call is for the approver on his channel only");
  for (const line of lines) {
    for (const id of [WEB, other, APPROVER]) assert.equal(line.includes(id), false, line);
  }
});

test("explainRefusal leaves other decisions as they are", () => {
  const unknown = { block: true, blockReason: "host-approval: unknown tool of the host server: x" };
  assert.equal(explainRefusal(unknown, "host__x", webTurnOf(WEB), WEB), unknown);
  assert.equal(explainRefusal(undefined, "web_fetch", {}, WEB), undefined);
  const card = { requireApproval: {} };
  assert.equal(explainRefusal(card, "github_ask__create_branch", {}, WEB), card);
});

test("webTurn and webConnection map the web approver only", () => {
  const config = parseConfig(RAW).config;
  const mapped = webTurn(WEB, config, webTurnOf(WEB));
  assert.deepEqual(mapped.requester, { channel: "telegram", senderId: APPROVER });
  assert.equal(mapped.sessionKey, "agent:infra:dashboard:x");
  const same = webTurnOf("someone");
  assert.equal(webTurn(WEB, config, same), same);
  assert.equal(webTurn(undefined, config, webTurnOf(WEB)).requester.channel, WEB_CHANNEL);
  assert.equal(webTurn(WEB, undefined, webTurnOf(WEB)).requester.channel, WEB_CHANNEL);
  assert.deepEqual(webConnection(WEB, config, { messageChannel: WEB_CHANNEL, requesterSenderId: WEB }),
    { messageChannel: "telegram", requesterSenderId: APPROVER });
  for (const ctx of [{ messageChannel: "irc", requesterSenderId: WEB }, { messageChannel: WEB_CHANNEL, requesterSenderId: "x" },
                     { requesterSenderId: WEB }, undefined]) {
    assert.equal(webConnection(WEB, config, ctx), ctx);
  }
});

test("the host server resolves for a web turn of the web approver only", async () => {
  const before = process.env.MCP_KEY;
  process.env.MCP_KEY = KEY;
  try {
    const { resolve } = await load(RAW_WEB);
    assert.deepEqual(await resolve({ messageChannel: WEB_CHANNEL, requesterSenderId: WEB }),
      { url: RAW.mcpUrl, headers: { Authorization: `Bearer ${KEY}` } });
    assert.notEqual(await resolve({ messageChannel: "telegram", requesterSenderId: APPROVER }), null);
    for (const ctx of [{ messageChannel: WEB_CHANNEL, requesterSenderId: "x" }, { messageChannel: "irc", requesterSenderId: WEB },
                       { messageChannel: WEB_CHANNEL }, { requesterSenderId: WEB }, {}, undefined]) {
      assert.equal(await resolve(ctx), null, JSON.stringify(ctx));
    }
    const off = await load(RAW);
    assert.equal(await off.resolve({ messageChannel: WEB_CHANNEL, requesterSenderId: WEB }), null);
  } finally {
    if (before === undefined) delete process.env.MCP_KEY;
    else process.env.MCP_KEY = before;
  }
});

test("the web approver does not change where the card goes: the product config check is the same", async () => {
  // A product config that sends cards to the web UI too is still refused.
  const plugin = makePlugin({ lookup, retryMs: [5] });
  const hooks = [];
  const product = { ...PRODUCT, approvals: { plugin: { ...PRODUCT.approvals.plugin,
    targets: [...PRODUCT.approvals.plugin.targets, { channel: WEB_CHANNEL, to: WEB }] } } };
  plugin.register({ pluginConfig: RAW_WEB, config: product, logger: {}, on: (n, h) => hooks.push(h),
    registerMcpServerConnectionResolver: () => {} });
  await plugin.ready;
  assert.equal(hooks[0](ask, webTurnOf(WEB))?.block, true);
  assert.equal(hooks[0](ask, OWNER)?.block, true);
  // And chat commands on the web UI channel are still refused.
  const p2 = makePlugin({ lookup, retryMs: [5] });
  const hooks2 = [];
  p2.register({ pluginConfig: RAW_WEB, config: { ...PRODUCT, commands: { ...PRODUCT.commands,
    allowFrom: { ...PRODUCT.commands.allowFrom, webchat: [WEB] } } }, logger: {}, on: (n, h) => hooks2.push(h),
    registerMcpServerConnectionResolver: () => {} });
  await p2.ready;
  assert.equal(hooks2[0](ask, webTurnOf(WEB))?.block, true);
});
