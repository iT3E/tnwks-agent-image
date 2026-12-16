import { test } from "node:test";
import assert from "node:assert/strict";
import { isIP } from "node:net";
import { readFile } from "node:fs/promises";
import { checkProductConfig, parseConfig } from "../lib.js";
import defaultPlugin, {
  MAX_DEVICES, WEB_CHANNEL, explainRefusal, makePlugin, splitWebApprover, webConnection, webTurn,
} from "../index.js";

// The paired devices of the approver (webApproverDeviceIds): a web turn
// whose requester.deviceId is listed counts as a turn of the approver
// (OpenClaw 2026.12.1, "Device-aware policy").

// Lab values, not real IDs. No log line may hold one of them.
const APPROVER = "1000001";
const WEB = "0f0e0d0c-0000-4000-8000-000000000001";
const DEVICE = "dev-5c1a9e0b7d";
const DEVICE2 = "dev-0a1b2c3d4e";
const OTHER_DEVICE = "dev-ffff000011";
const SESSION = "agent:infra:dashboard:c0ffee11";
const KEY = "k".repeat(64);
const IDS = [APPROVER, WEB, DEVICE, DEVICE2, OTHER_DEVICE, SESSION, KEY];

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
const RAW_DEV = { ...RAW, webApproverDeviceIds: [DEVICE, DEVICE2] };
const RAW_BOTH_KEYS = { ...RAW_DEV, webApproverId: WEB };

const PRODUCT = {
  approvals: { plugin: { enabled: true, mode: "targets", targets: [{ channel: "telegram", to: APPROVER }] } },
  channels: { telegram: { execApprovals: { enabled: true, approvers: [APPROVER] } } },
  commands: { ownerAllowFrom: [`telegram:${APPROVER}`], allowFrom: { telegram: [APPROVER], "*": [] } },
};
const withMode = (mode, extra = {}) => ({ ...PRODUCT, approvals: { plugin: { ...PRODUCT.approvals.plugin, mode, ...extra } } });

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
  const resolvers = [];
  const lines = [];
  const log = (m) => {
    lines.push(m);
    allLines.push(m);
  };
  const logger = { info: log, error: log, debug: log };
  plugin.register({ pluginConfig, config, logger, on: (n, h) => hooks.push(h),
    registerMcpServerConnectionResolver: (r) => resolvers.push(r) });
  await plugin.ready;
  return { hook: hooks[0], resolve: resolvers[0].resolve, lines };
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
const ASKS = [form, ask, write];

// A web turn of a core tool at 2026.12.1: the requester of the Control UI
// with the verified device, and no sender ID.
const webTurnOf = (requester) => ({
  agentId: "infra", sessionKey: SESSION, toolCallId: "call-1", trigger: "user",
  requester: { channel: WEB_CHANNEL, senderIsOwner: true, ...requester },
});
const deviceTurn = (deviceId) => webTurnOf({ deviceId });
const OWNER = { requester: { channel: "telegram", senderId: APPROVER } };
const REFUSAL = "host-approval: an ask tool call is for the approver on his channel only";

function assertAsks(hook, ctx, label) {
  for (const event of ASKS) {
    const r = hook(event, ctx);
    assert.ok(r?.requireApproval, `${event.toolName} ${label}`);
    assert.equal(r.block, undefined);
    assert.deepEqual(r.requireApproval.allowedDecisions, ["allow-once", "deny"]);
    assert.deepEqual(r.params, event.params);
  }
  assert.equal(hook(read, ctx), undefined, `read ${label}`);
}

function assertRefused(hook, ctx, label) {
  for (const event of [...ASKS, read]) {
    const r = hook(event, ctx);
    assert.equal(r?.block, true, `${event.toolName} ${label}`);
    assert.equal(r.requireApproval, undefined);
  }
}

test("a web turn of a listed device asks, as a turn of the approver does; a listed read passes", async () => {
  for (const raw of [RAW_DEV, RAW_BOTH_KEYS]) {
    const { hook, lines } = await load(raw);
    for (const deviceId of [DEVICE, DEVICE2]) assertAsks(hook, deviceTurn(deviceId), deviceId);
    // With another sender ID on the same turn, the device still decides.
    assertAsks(hook, webTurnOf({ deviceId: DEVICE, senderId: "someone" }), "device and another sender");
    // The approver on his channel is as before.
    assertAsks(hook, OWNER, "owner");
    assert.ok(hook(write, { channelId: `telegram:${APPROVER}` })?.requireApproval);
    assert.ok(lines.some((l) => l.includes("loaded, 1 read lines, with a web approver")));
  }
});

test("a web turn of a device that is not listed is refused before a card, and the reason says so", async () => {
  const { hook, lines } = await load(RAW_DEV);
  for (const deviceId of [OTHER_DEVICE, DEVICE.toUpperCase(), `${DEVICE}x`, `x${DEVICE}`, ` ${DEVICE}`, `${DEVICE} `,
                          `${WEB_CHANNEL}:${DEVICE}`, `${DEVICE},${DEVICE2}`]) {
    assertRefused(hook, deviceTurn(deviceId), deviceId);
    assert.equal(hook(ask, deviceTurn(deviceId)).blockReason, `${REFUSAL} (a web device that is not in webApproverDeviceIds)`);
  }
  // A device ID that is not a string is no device.
  for (const deviceId of [[DEVICE], { id: DEVICE }, 5, null, true]) {
    assertRefused(hook, deviceTurn(deviceId), JSON.stringify(deviceId));
    assert.equal(hook(ask, deviceTurn(deviceId)).blockReason, `${REFUSAL} (a web turn with no verified device)`);
  }
  for (const deviceId of [undefined, "", " "]) {
    assertRefused(hook, deviceTurn(deviceId), JSON.stringify(deviceId));
    assert.equal(hook(ask, deviceTurn(deviceId)).blockReason, `${REFUSAL} (a web turn with no verified device)`);
  }
  // The browser form tool keeps its own words.
  assert.match(hook(form, deviceTurn(OTHER_DEVICE)).blockReason,
    /^host-approval: a browser form call is for the approver .*\(a web device that is not in webApproverDeviceIds\)$/);
  // The shape line says that the requester had a device ID, and holds none.
  assert.ok(lines.some((l) => l.includes("shape of the stopped turn:") && l.endsWith("hasDeviceId=true hasRequesterDeviceId=true")));
  assertNoIds(lines);
});

test("with both keys, the refusal names both cases", async () => {
  const { hook } = await load(RAW_BOTH_KEYS);
  assert.equal(hook(ask, deviceTurn(OTHER_DEVICE)).blockReason,
    `${REFUSAL} (a web UI sender that is not webApproverId, and a web device that is not in webApproverDeviceIds)`);
  assert.equal(hook(ask, webTurnOf({ senderId: "someone" })).blockReason,
    `${REFUSAL} (a web UI sender that is not webApproverId, and a web turn with no verified device)`);
});

test("a listed device on another channel is not mapped by this rule", async () => {
  const { hook } = await load(RAW_DEV);
  const others = [
    { requester: { channel: "telegram", deviceId: DEVICE } },
    { requester: { channel: "irc", deviceId: DEVICE } },
    { requester: { channel: "Webchat", deviceId: DEVICE } },
    { requester: { channel: "webchat ", deviceId: DEVICE } },
    { requester: { channel: `${WEB_CHANNEL}:${DEVICE}`, deviceId: DEVICE } },
    { requester: { deviceId: DEVICE } },
    { requester: { channel: null, deviceId: DEVICE } },
    { requester: { channel: "telegram", senderId: DEVICE, deviceId: DEVICE } },
  ];
  for (const ctx of others) assertRefused(hook, ctx, JSON.stringify(ctx));
  // Another channel: the reason of lib.js, with no case.
  assert.equal(hook(write, others[1]).blockReason, "host-approval: a host server call is for the approver on his channel only");
});

test("a requester with a sender ID and no device: webApproverId works as before", async () => {
  const { hook } = await load(RAW_BOTH_KEYS);
  for (const senderId of [WEB, `${WEB_CHANNEL}:${WEB}`]) assertAsks(hook, webTurnOf({ senderId }), senderId);
  for (const senderId of ["someone", APPROVER, DEVICE, `${WEB}x`]) assertRefused(hook, webTurnOf({ senderId }), senderId);
  // With devices only, a sender ID never maps a turn, also one that is a
  // listed device ID.
  const devOnly = await load(RAW_DEV);
  for (const senderId of [WEB, DEVICE, `${WEB_CHANNEL}:${DEVICE}`]) {
    assertRefused(devOnly.hook, webTurnOf({ senderId }), senderId);
    assert.equal(devOnly.hook(ask, webTurnOf({ senderId })).blockReason, `${REFUSAL} (a web turn with no verified device)`);
  }
});

test("a turn with no requester is refused, whatever device IDs it carries elsewhere", async () => {
  const { hook } = await load(RAW_DEV);
  for (const ctx of [undefined, {}, { channelId: WEB_CHANNEL }, { deviceId: DEVICE }, { approvalReviewerDeviceId: DEVICE },
                     { requester: `${WEB_CHANNEL}:${DEVICE}` },
                     // The hook context of a bundle MCP tool at 2026.12.1, by its source.
                     { agentId: "infra", sessionKey: SESSION, toolCallId: "call-1", channelId: WEB_CHANNEL,
                       approvalReviewerDeviceId: DEVICE }]) {
    for (const event of [...ASKS, read]) {
      const r = hook(event, ctx);
      assert.equal(r?.block, true, `${event.toolName} ${JSON.stringify(ctx)}`);
      assert.equal(r.requireApproval, undefined);
      if (event !== read) assert.match(r.blockReason, /\(the turn has no requester\)$/);
    }
  }
});

test("a device ID outside requester.deviceId never maps a turn", async () => {
  const { hook, lines } = await load(RAW_DEV);
  const contexts = [
    { ...webTurnOf({}), approvalReviewerDeviceId: DEVICE },
    { ...webTurnOf({}), deviceId: DEVICE },
    { ...webTurnOf({}), approvalReviewerDeviceId: DEVICE, deviceId: DEVICE2 },
    webTurnOf({ approvalReviewerDeviceId: DEVICE }),
    webTurnOf({ deviceIds: [DEVICE] }),
    webTurnOf({ device: { id: DEVICE } }),
    webTurnOf({ clientName: DEVICE, clientId: DEVICE }),
    webTurnOf({ accountId: DEVICE }),
    { ...webTurnOf({}), channelId: `${WEB_CHANNEL}:${DEVICE}`, sessionKey: `agent:infra:${WEB_CHANNEL}:direct:${DEVICE}` },
  ];
  for (const ctx of contexts) {
    assertRefused(hook, ctx, JSON.stringify(ctx));
    assert.equal(hook(ask, ctx).blockReason, `${REFUSAL} (a web turn with no verified device)`);
  }
  // Nor in a tool parameter.
  const turn = webTurnOf({});
  for (const event of [
    { ...ask, params: { ...ask.params, deviceId: DEVICE } },
    { ...form, params: { fields: [], deviceId: DEVICE, requester: { deviceId: DEVICE } } },
    { ...write, params: { ...write.params, deviceId: DEVICE } },
  ]) {
    const r = hook(event, turn);
    assert.equal(r?.block, true, event.toolName);
    assert.equal(r.requireApproval, undefined);
  }
  assertNoIds(lines);
});

test("an empty list, or no list, maps nothing", async () => {
  const empty = splitWebApprover({ ...RAW, webApproverDeviceIds: [] });
  assert.deepEqual(empty.errors, []);
  assert.deepEqual(empty.devices, []);
  assert.equal(Object.hasOwn(empty.rest, "webApproverDeviceIds"), false);
  assert.ok(parseConfig(empty.rest).ok);
  for (const raw of [{ ...RAW, webApproverDeviceIds: [] }, RAW]) {
    const { hook, lines } = await load(raw);
    assertRefused(hook, deviceTurn(DEVICE), JSON.stringify(raw.webApproverDeviceIds));
    assert.equal(hook(ask, deviceTurn(DEVICE)).blockReason, `${REFUSAL} (a web UI turn, and webApproverId is not set)`);
    assert.ok(lines.some((l) => l.includes("loaded, 1 read lines") && !l.includes("web approver")));
  }
  const config = parseConfig(RAW).config;
  const ctx = deviceTurn(DEVICE);
  for (const devices of [[], undefined, null]) assert.equal(webTurn(undefined, config, ctx, devices), ctx);
});

test("splitWebApprover: the device list comes out frozen, and lib.js parses the rest", () => {
  const raw = { ...RAW_BOTH_KEYS, webApproverDeviceIds: [DEVICE, DEVICE2] };
  const r = splitWebApprover(raw);
  assert.deepEqual(r.errors, []);
  assert.equal(r.id, WEB);
  assert.deepEqual(r.devices, [DEVICE, DEVICE2]);
  assert.ok(Object.isFrozen(r.devices));
  assert.notEqual(r.devices, raw.webApproverDeviceIds);
  assert.equal(Object.hasOwn(r.rest, "webApproverDeviceIds"), false);
  assert.equal(Object.hasOwn(r.rest, "webApproverId"), false);
  assert.ok(parseConfig(r.rest).ok);
  // lib.js alone still refuses the key: only index.js takes it.
  assert.equal(parseConfig(RAW_DEV).ok, false);
  // A bad webApproverId drops the devices too.
  const bad = splitWebApprover({ ...RAW_DEV, webApproverId: "a b" });
  assert.equal(bad.errors.length, 1);
  assert.deepEqual(bad.devices, []);
});

test("a change of the config after the load changes no decision", async () => {
  const raw = { ...RAW, webApproverDeviceIds: [DEVICE] };
  const { hook } = await load(raw);
  raw.webApproverDeviceIds.push(OTHER_DEVICE);
  assertRefused(hook, deviceTurn(OTHER_DEVICE), "pushed after the load");
  assertAsks(hook, deviceTurn(DEVICE), "listed at the load");
});

// The checks of a JSON schema that the device list uses, for the manifest.
const SCHEMA_KEYS = new Set(["type", "maxItems", "items", "minLength", "maxLength", "pattern"]);
function matches(schema, value) {
  for (const key of Object.keys(schema)) assert.ok(SCHEMA_KEYS.has(key), `a schema key the test does not check: ${key}`);
  if (schema.type === "array") {
    if (!Array.isArray(value)) return false;
    if (schema.maxItems !== undefined && value.length > schema.maxItems) return false;
    return value.every((v) => matches(schema.items, v));
  }
  if (schema.type === "string") {
    if (typeof value !== "string") return false;
    const length = [...value].length;
    if (schema.minLength !== undefined && length < schema.minLength) return false;
    if (schema.maxLength !== undefined && length > schema.maxLength) return false;
    return schema.pattern === undefined || new RegExp(schema.pattern, "u").test(value);
  }
  throw new Error(`a schema type the test does not check: ${schema.type}`);
}

const many = (n) => Array.from({ length: n }, (_, i) => `dev-${String(i).padStart(10, "0")}`);
const GOOD_LISTS = [[], [DEVICE], [DEVICE, DEVICE2], many(MAX_DEVICES), ["x".repeat(256)], ["a:b/c+d=="]];
const BAD_LISTS = [DEVICE, `${DEVICE},${DEVICE2}`, {}, { 0: DEVICE }, 5, null, true, [""], [" "], ["a b"], [` ${DEVICE}`],
  [`${DEVICE} `], [`${DEVICE}\n`], [`${DEVICE}\t`], [DEVICE, ""], many(MAX_DEVICES + 1), [5], [null], [[DEVICE]],
  [{ id: DEVICE }], [DEVICE, 5], ["x".repeat(257)]];

test("the config schema and the manifest take a list of at most 8 device IDs with no space", async () => {
  assert.equal(MAX_DEVICES, 8);
  const m = JSON.parse(await readFile(new URL("../openclaw.plugin.json", import.meta.url), "utf8"));
  const manifest = m.configSchema.properties.webApproverDeviceIds;
  assert.deepEqual(defaultPlugin.configSchema.jsonSchema.properties.webApproverDeviceIds, manifest);
  for (const list of GOOD_LISTS) {
    const label = JSON.stringify(list);
    assert.equal(defaultPlugin.configSchema.safeParse({ ...RAW, webApproverDeviceIds: list }).success, true, label);
    assert.equal(matches(manifest, list), true, label);
    assert.deepEqual(splitWebApprover({ ...RAW, webApproverDeviceIds: list }).errors, [], label);
  }
  for (const list of BAD_LISTS) {
    const label = JSON.stringify(list);
    const parsed = defaultPlugin.configSchema.safeParse({ ...RAW, webApproverDeviceIds: list });
    assert.equal(parsed.success, false, label);
    assert.match(parsed.error.issues[0].message, /^webApproverDeviceIds: /, label);
    assert.equal(matches(manifest, list), false, label);
    const r = splitWebApprover({ ...RAW, webApproverDeviceIds: list });
    assert.equal(r.errors.length, 1, label);
    assert.deepEqual(r.devices, [], label);
  }
});

test("a bad device list refuses each tool call, and the error holds no device ID", async () => {
  const { hook, lines } = await load({ ...RAW, webApproverDeviceIds: [DEVICE, `${OTHER_DEVICE} x`] });
  assert.equal(hook(read, OWNER)?.block, true);
  assert.equal(hook(ask, deviceTurn(DEVICE))?.block, true);
  assert.equal(hook({ toolName: "web_fetch", params: {} }, OWNER)?.block, true);
  assert.ok(lines.some((l) => l.includes("refusing each tool call") && l.includes("webApproverDeviceIds")));
  assertNoIds(lines);
});

test("checkProductConfig: the mode \"both\" only with allowBoth, and the targets rule under it", () => {
  const cfg = parseConfig(RAW).config;
  const both = withMode("both");
  assert.deepEqual(checkProductConfig(PRODUCT, cfg), []);
  assert.deepEqual(checkProductConfig(PRODUCT, cfg, {}, { allowBoth: true }), []);
  assert.deepEqual(checkProductConfig(both, cfg), ['approvals.plugin.mode must be "targets"']);
  assert.deepEqual(checkProductConfig(both, cfg, {}, { allowBoth: false }), ['approvals.plugin.mode must be "targets"']);
  assert.deepEqual(checkProductConfig(both, cfg, {}, { allowBoth: true }), []);
  for (const mode of ["Both", "both ", "Session", "session ", "all", undefined, null]) {
    assert.ok(checkProductConfig(withMode(mode), cfg).length > 0, String(mode));
    assert.deepEqual(checkProductConfig(withMode(mode), cfg, {}, { allowBoth: true }),
      ['approvals.plugin.mode must be "targets", "both" or "session"'], String(mode));
  }
  // Under "both" the targets stay the approver only, in his direct chat.
  const targets = "approvals.plugin.targets must be the approver only, in his direct chat";
  for (const bad of [
    [],
    [{ channel: "telegram", to: "-100" }],
    [{ channel: "telegram", to: APPROVER }, { channel: WEB_CHANNEL, to: WEB }],
    [{ channel: WEB_CHANNEL, to: APPROVER }],
    [{ channel: "telegram", to: APPROVER, threadId: 7 }],
  ]) {
    assert.ok(checkProductConfig(withMode("both", { targets: bad }), cfg, {}, { allowBoth: true }).includes(targets),
      JSON.stringify(bad));
  }
  assert.ok(checkProductConfig(withMode("both", { enabled: false }), cfg, {}, { allowBoth: true })
    .includes("approvals.plugin.enabled must be true"));
});

test("checkProductConfig: the mode \"session\" only with allowBoth, and with no targets", () => {
  const cfg = parseConfig(RAW).config;
  const noTargets = (extra = {}) => {
    const { targets, ...plugin } = PRODUCT.approvals.plugin;
    return { ...PRODUCT, approvals: { plugin: { ...plugin, mode: "session", ...extra } } };
  };
  // Without allowBoth (no paired device of the approver) it stays refused,
  // and the targets rule of the mode "targets" applies.
  const refused = ['approvals.plugin.mode must be "targets"',
    "approvals.plugin.targets must be the approver only, in his direct chat"];
  assert.deepEqual(checkProductConfig(noTargets(), cfg), refused);
  assert.deepEqual(checkProductConfig(noTargets({ targets: [] }), cfg, {}, { allowBoth: false }), refused);
  // With allowBoth: no targets key, or an empty list.
  assert.deepEqual(checkProductConfig(noTargets(), cfg, {}, { allowBoth: true }), []);
  assert.deepEqual(checkProductConfig(noTargets({ targets: [] }), cfg, {}, { allowBoth: true }), []);
  // Any target, the approver too, is refused: a card is forwarded nowhere.
  const rule = 'approvals.plugin.targets must be empty or absent under the mode "session"';
  for (const bad of [
    PRODUCT.approvals.plugin.targets,
    [{ channel: WEB_CHANNEL, to: WEB }],
    [{ channel: "telegram", to: "-100" }],
    {},
    null,
    "telegram",
  ]) {
    assert.deepEqual(checkProductConfig(noTargets({ targets: bad }), cfg, {}, { allowBoth: true }), [rule],
      JSON.stringify(bad));
  }
  // The other rules still hold under "session".
  assert.ok(checkProductConfig(noTargets({ enabled: false }), cfg, {}, { allowBoth: true })
    .includes("approvals.plugin.enabled must be true"));
  const noApprovers = { ...noTargets(), channels: { ...PRODUCT.channels,
    telegram: { ...PRODUCT.channels.telegram, execApprovals: { enabled: true, approvers: [] } } } };
  assert.ok(checkProductConfig(noApprovers, cfg, {}, { allowBoth: true })
    .includes("channels.telegram.execApprovals.approvers must be the approver only"));
});

test("the plugin takes the mode \"both\" only with a device list that is not empty", async () => {
  const both = withMode("both");
  const ok = await load(RAW_DEV, both);
  assert.ok(ok.lines.some((l) => l.includes("loaded, 1 read lines, with a web approver")));
  assert.equal(ok.lines.some((l) => l.includes("refusing each tool call")), false);
  assertAsks(ok.hook, deviceTurn(DEVICE), "listed device, mode both");
  assertAsks(ok.hook, OWNER, "owner, mode both");
  for (const raw of [RAW, { ...RAW, webApproverId: WEB }, { ...RAW, webApproverDeviceIds: [] }]) {
    const { hook, lines } = await load(raw, both);
    assert.equal(hook(read, OWNER)?.block, true, JSON.stringify(raw));
    assert.equal(hook(ask, OWNER)?.block, true, JSON.stringify(raw));
    assert.ok(lines.some((l) => l.includes("refusing each tool call") && l.includes('mode must be "targets"')));
  }
  // The mode "session" with the approver as a target stays refused, with
  // devices too: under "session" a card is forwarded nowhere.
  const session = await load(RAW_DEV, withMode("session"));
  assert.equal(session.hook(ask, OWNER)?.block, true);
  assert.equal(session.hook(ask, deviceTurn(DEVICE))?.block, true);
  // And "both" with a second target too.
  const extra = await load(RAW_DEV, withMode("both", { targets: [...PRODUCT.approvals.plugin.targets,
    { channel: WEB_CHANNEL, to: WEB }] }));
  assert.equal(extra.hook(ask, deviceTurn(DEVICE))?.block, true);
  assert.equal(extra.hook(ask, OWNER)?.block, true);
  assertNoIds([...ok.lines, ...session.lines, ...extra.lines]);
});

test("the plugin takes the mode \"session\" with no targets only with a device list that is not empty", async () => {
  const sessionOnly = withMode("session", { targets: [] });
  const ok = await load(RAW_DEV, sessionOnly);
  assert.ok(ok.lines.some((l) => l.includes("loaded, 1 read lines, with a web approver")));
  assert.equal(ok.lines.some((l) => l.includes("refusing each tool call")), false);
  assertAsks(ok.hook, deviceTurn(DEVICE), "listed device, mode session");
  assertAsks(ok.hook, OWNER, "owner, mode session");
  for (const raw of [RAW, { ...RAW, webApproverId: WEB }, { ...RAW, webApproverDeviceIds: [] }]) {
    const { hook, lines } = await load(raw, sessionOnly);
    assert.equal(hook(read, OWNER)?.block, true, JSON.stringify(raw));
    assert.equal(hook(ask, OWNER)?.block, true, JSON.stringify(raw));
    assert.ok(lines.some((l) => l.includes("refusing each tool call") && l.includes('mode must be "targets"')));
  }
  assertNoIds(ok.lines);
});

test("the resolver of the host server never maps by device", async () => {
  const before = process.env.MCP_KEY;
  process.env.MCP_KEY = KEY;
  try {
    for (const raw of [RAW_DEV, RAW_BOTH_KEYS]) {
      const { resolve, lines } = await load(raw);
      for (const ctx of [
        { messageChannel: WEB_CHANNEL, deviceId: DEVICE },
        { messageChannel: WEB_CHANNEL, approvalReviewerDeviceId: DEVICE },
        { messageChannel: WEB_CHANNEL, requesterDeviceId: DEVICE },
        { messageChannel: WEB_CHANNEL, requester: { channel: WEB_CHANNEL, deviceId: DEVICE } },
        { messageChannel: WEB_CHANNEL, requesterSenderId: DEVICE },
        { messageChannel: WEB_CHANNEL, requesterSenderId: "someone", deviceId: DEVICE },
        { requester: { channel: WEB_CHANNEL, deviceId: DEVICE } },
      ]) {
        assert.equal(await resolve(ctx), null, JSON.stringify(ctx));
      }
      // The approver on his channel still connects.
      assert.notEqual(await resolve({ messageChannel: "telegram", requesterSenderId: APPROVER }), null);
      assertNoIds(lines);
    }
    // webConnection has no device rule at all.
    const config = parseConfig(RAW).config;
    const ctx = { messageChannel: WEB_CHANNEL, deviceId: DEVICE, requester: { channel: WEB_CHANNEL, deviceId: DEVICE } };
    assert.equal(webConnection(undefined, config, ctx), ctx);
    assert.equal(webConnection(WEB, config, ctx), ctx);
  } finally {
    if (before === undefined) delete process.env.MCP_KEY;
    else process.env.MCP_KEY = before;
  }
});

test("webTurn maps requester.deviceId of a web turn only, and leaves the context it gets as it is", () => {
  const config = parseConfig(RAW).config;
  const devices = Object.freeze([DEVICE]);
  const ctx = deviceTurn(DEVICE);
  const copy = structuredClone(ctx);
  const mapped = webTurn(undefined, config, ctx, devices);
  assert.equal(mapped.requester.channel, "telegram");
  assert.equal(mapped.requester.senderId, APPROVER);
  assert.equal(mapped.sessionKey, SESSION);
  assert.deepEqual(ctx, copy);
  for (const same of [deviceTurn(OTHER_DEVICE), deviceTurn(undefined), { requester: { channel: "irc", deviceId: DEVICE } },
                      { deviceId: DEVICE }, { approvalReviewerDeviceId: DEVICE }, undefined]) {
    assert.equal(webTurn(undefined, config, same, devices), same, JSON.stringify(same));
  }
  assert.equal(webTurn(undefined, undefined, ctx, devices), ctx);
  // explainRefusal with devices leaves other decisions as they are.
  const unknown = { block: true, blockReason: "host-approval: unknown tool of the host server: x" };
  assert.equal(explainRefusal(unknown, "host__x", deviceTurn(OTHER_DEVICE), undefined, devices), unknown);
  const card = { requireApproval: {} };
  assert.equal(explainRefusal(card, "github_ask__create_branch", deviceTurn(DEVICE), undefined, devices), card);
});

test("no log line of these tests holds an ID", () => {
  assert.ok(allLines.length > 0);
  assertNoIds(allLines);
});
