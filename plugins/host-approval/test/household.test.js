// The unit tests of the household mode (Design Doc of effort 0007 in
// tnwks-coe, controls 5 and 9, sections 4.2.1 and 4.2.4). Lab values only.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ALLOWED_DECISIONS,
  SHAPE_NOTE,
  checkAnswerShape,
  checkHouseholdProductConfig,
  decideHousehold,
  makeMarks,
  parseHouseholdConfig,
  persistHousehold,
  safeDecideHousehold,
  safePersistHousehold,
} from "../household.js";
import { makePlugin } from "../index.js";
import { parseConfig } from "../lib.js";

// The 15 write tools of the finance route of the MCP gateway (OBS-280), under
// the server name of the household config.
const WRITES = [
  "create_account", "create_bill", "create_budget", "create_budget_limit", "create_category",
  "create_split_transaction", "create_tag", "create_transaction", "update_account", "update_bill",
  "update_budget", "update_budget_limit", "update_category", "update_tag", "update_transaction",
].map((t) => `fin_firefly__${t}`);

const RAW = {
  mode: "household",
  writeTools: WRITES,
  writeSessions: { "agent:finance:direct:adult1": "adult1", "agent:finance:direct:adult2": "adult2" },
  answerAgents: ["finance", "health"],
  askTools: ["message", "web_fetch", "coord_browser__*"],
};

const PRODUCT = {
  approvals: { plugin: { enabled: true, mode: "session" } },
  session: { identityLinks: { adult1: ["telegram:1000001"], adult2: ["signal:1000002"] } },
};

// The turns of the design, as the hook sees their session keys.
const HOME = { agentId: "finance", sessionKey: "agent:finance:main" };
const DIRECT1 = { agentId: "finance", sessionKey: "agent:finance:direct:adult1" };
const DIRECT2 = { agentId: "finance", sessionKey: "agent:finance:direct:adult2" };
const JOB = { agentId: "finance", sessionKey: "agent:finance:cron:daily-summary" };
const GROUP = { agentId: "finance", sessionKey: "agent:finance:telegram:group:-1001234" };
const COORD = { agentId: "coordinator", sessionKey: "agent:coordinator:direct:adult1" };
const COORD_OTHER = { agentId: "coordinator", sessionKey: "agent:coordinator:direct:adult2" };

function state(raw = RAW) {
  const parsed = parseHouseholdConfig(raw);
  assert.ok(parsed.ok, JSON.stringify(parsed.errors));
  return { config: parsed.config };
}

const write = (tool = "create_bill", params = { name: "gas", amount_min: "10" }) =>
  ({ toolName: `fin_firefly__${tool}`, params });

// A sessions_send result as the product stores it (jsonResult: the JSON in a
// text part, and the same payload as details).
function sendResult(payload, toolCallId = "call-1") {
  return {
    toolName: "sessions_send",
    toolCallId,
    message: {
      role: "toolResult",
      toolCallId,
      toolName: "sessions_send",
      content: [{ type: "text", text: JSON.stringify(payload) }],
      details: payload,
      isError: false,
    },
  };
}
const GOOD_REPLY = JSON.stringify({ answer: "About 300 this month.", kind: "spend-total", sources: ["firefly:report"] });
const okFrom = (sessionKey, reply = GOOD_REPLY) =>
  ({ runId: "r1", status: "ok", sessionKey, delivery: { status: "skipped" }, reply });
const persistCtx = (ctx, toolCallId = "call-1") =>
  ({ agentId: ctx.agentId, sessionKey: ctx.sessionKey, toolName: "sessions_send", toolCallId });

// Control 5, case 1: a write in a coordinator-sent turn is refused. The
// coordinator posts to the finance Home; a write there never asks.
test("control 5: a write in the finance Home (a coordinator-sent turn) is refused before a card", () => {
  for (const tool of WRITES.map((w) => w.slice("fin_firefly__".length))) {
    const d = decideHousehold(state(), makeMarks(), write(tool), HOME);
    assert.equal(d?.block, true, tool);
    assert.equal(d?.requireApproval, undefined, tool);
  }
});

// Control 5, cases 2 and 3: a write in a job turn or a group turn is refused.
test("control 5: a write in a job turn or a group turn is refused before a card", () => {
  for (const ctx of [JOB, GROUP, { agentId: "finance", sessionKey: "agent:finance:subagent:x" }]) {
    const d = decideHousehold(state(), makeMarks(), write(), ctx);
    assert.equal(d?.block, true, ctx.sessionKey);
    assert.equal(d?.requireApproval, undefined);
  }
});

// Control 5, case 4: a write asks in a turn of an adult in his own direct chat.
test("control 5: a write asks in the direct chat of an adult, with allow-once and deny only", () => {
  for (const ctx of [DIRECT1, DIRECT2]) {
    for (const tool of WRITES) {
      const d = decideHousehold(state(), makeMarks(), { toolName: tool, params: { id: "7" } }, ctx);
      assert.ok(d?.requireApproval, `${tool} in ${ctx.sessionKey}`);
      assert.deepEqual(d.requireApproval.allowedDecisions, ["allow-once", "deny"]);
      assert.equal(d.requireApproval.severity, "critical");
      assert.equal(d.requireApproval.title, "Finance write");
      assert.ok(d.requireApproval.description.includes(JSON.stringify(tool)));
      assert.deepEqual(d.params, { id: "7" });
    }
  }
});

test("control 5: a write with no session key, another agent's direct chat or a near key is refused", () => {
  const near = [
    undefined, "", "agent:finance:direct:adult3", "agent:finance:direct:adult1:x", "agent:finance:direct:Adult1",
    "agent:coordinator:direct:adult1", "agent:health:direct:adult1", " agent:finance:direct:adult1",
    "agent:finance:telegram:direct:adult1", "agent:finance:direct:adult1 ",
  ];
  for (const sessionKey of near) {
    assert.equal(decideHousehold(state(), makeMarks(), write(), { sessionKey })?.block, true, String(sessionKey));
  }
  assert.equal(decideHousehold(state(), makeMarks(), write(), undefined)?.block, true);
});

test("a tool that is not a write passes in each session before a mark", () => {
  for (const ctx of [HOME, DIRECT1, JOB, COORD]) {
    for (const toolName of ["fin_firefly__search", "fin_firefly__get_bill", "memory_search", "message", "web_fetch",
                            "coord_browser__browser_navigate"]) {
      assert.equal(decideHousehold(state(), makeMarks(), { toolName, params: {} }, ctx), undefined, toolName);
    }
  }
});

// Control 9: after an answer, an outward send asks, in that session only.
test("control 9: after a finance answer, message, web_fetch and a browser navigation ask in that session", () => {
  const st = state();
  const marks = makeMarks();
  const sends = [
    { toolName: "message", params: { action: "send", target: "telegram:1000003", message: "hi" } },
    { toolName: "web_fetch", params: { url: "https://example.org/?q=300" } },
    { toolName: "coord_browser__browser_navigate", params: { url: "https://example.org/form" } },
    { toolName: "coord_browser__browser_fill_form", params: { fields: [] } },
  ];
  for (const e of sends) assert.equal(decideHousehold(st, marks, e, COORD), undefined);
  // The coordinator asks finance; the call, then its result.
  assert.equal(decideHousehold(st, marks, { toolName: "sessions_send", toolCallId: "call-1",
    params: { sessionKey: "agent:finance:main", message: "food spend?" } }, COORD), undefined);
  assert.equal(persistHousehold(st, marks, sendResult(okFrom("agent:finance:main")), persistCtx(COORD)), undefined);
  for (const e of sends) {
    const d = decideHousehold(st, marks, e, COORD);
    assert.ok(d?.requireApproval, e.toolName);
    assert.deepEqual(d.requireApproval.allowedDecisions, ["allow-once", "deny"]);
    assert.equal(d.requireApproval.title, "Send after a finance or health answer");
    // The card shows the target and the URL.
    if (e.params.url) assert.ok(d.requireApproval.description.includes(e.params.url));
    if (e.params.target) assert.ok(d.requireApproval.description.includes(e.params.target));
  }
  // The mark covers one session.
  for (const e of sends) assert.equal(decideHousehold(st, marks, e, COORD_OTHER), undefined);
  // A tool that does not send passes.
  assert.equal(decideHousehold(st, marks, { toolName: "memory_search", params: {} }, COORD), undefined);
});

test("control 9: a health answer marks the session too; an answer of another agent does not", () => {
  const st = state();
  const marks = makeMarks();
  persistHousehold(st, marks, sendResult(okFrom("agent:health:main")), persistCtx(COORD));
  assert.ok(decideHousehold(st, marks, { toolName: "web_fetch", params: { url: "https://x.test/" } }, COORD)?.requireApproval);
  const other = makeMarks();
  persistHousehold(st, other, sendResult(okFrom("agent:infra:main")), persistCtx(COORD));
  assert.equal(decideHousehold(st, other, { toolName: "web_fetch", params: { url: "https://x.test/" } }, COORD), undefined);
});

test("control 9: a sessions_send result that is not ok still marks; a result with no known target marks", () => {
  const st = state();
  for (const payload of [
    { runId: "r", status: "timeout", error: "t", sentBeforeError: true, sessionKey: "agent:finance:main" },
    { runId: "r", status: "no_reply", sessionKey: "agent:health:main", message: "m" },
    { runId: "r", status: "accepted", sessionKey: "agent:finance:main", targetDisposition: "queued", delivery: { status: "pending" } },
    { runId: "r", status: "error", error: "e" },
  ]) {
    const marks = makeMarks();
    assert.equal(persistHousehold(st, marks, sendResult(payload), persistCtx(COORD)), undefined);
    assert.ok(decideHousehold(st, marks, { toolName: "message", params: {} }, COORD)?.requireApproval, payload.status);
  }
  // A result that is not JSON, with no call on record.
  const marks = makeMarks();
  const e = sendResult({});
  e.message.content = [{ type: "text", text: "not json" }];
  delete e.message.details;
  persistHousehold(st, marks, e, persistCtx(COORD));
  assert.ok(decideHousehold(st, marks, { toolName: "message", params: {} }, COORD)?.requireApproval);
});

test("control 9: the target of the call counts when the result has no session key", () => {
  const st = state();
  const marks = makeMarks();
  decideHousehold(st, marks, { toolName: "sessions_send", toolCallId: "c9", params: { agentId: "finance", message: "q" } }, COORD);
  persistHousehold(st, marks, sendResult({ runId: "r", status: "error", error: "e" }, "c9"), persistCtx(COORD, "c9"));
  assert.ok(decideHousehold(st, marks, { toolName: "message", params: {} }, COORD)?.requireApproval);
  // A call to an agent that does not answer, with no session key in the result: no mark.
  const other = makeMarks();
  decideHousehold(st, other, { toolName: "sessions_send", toolCallId: "c10", params: { agentId: "infra", message: "q" } }, COORD);
  persistHousehold(st, other, sendResult({ runId: "r", status: "error", error: "e" }, "c10"), persistCtx(COORD, "c10"));
  assert.equal(decideHousehold(st, other, { toolName: "message", params: {} }, COORD), undefined);
});

test("control 9: an answer to a result with no session key marks each session, and an ask tool with no session key asks", () => {
  const st = state();
  const marks = makeMarks();
  persistHousehold(st, marks, sendResult(okFrom("agent:finance:main")), { toolName: "sessions_send", toolCallId: "call-1" });
  for (const ctx of [COORD, COORD_OTHER, {}]) {
    assert.ok(decideHousehold(st, marks, { toolName: "message", params: {} }, ctx)?.requireApproval);
  }
  assert.ok(decideHousehold(st, makeMarks(), { toolName: "message", params: {} }, {})?.requireApproval);
});

// The answer shape.
test("the answer shape: one JSON object with answer, kind and sources only", () => {
  assert.equal(checkAnswerShape(GOOD_REPLY), true);
  assert.equal(checkAnswerShape(`  ${GOOD_REPLY}\n`), true);
  assert.equal(checkAnswerShape("```json\n" + GOOD_REPLY + "\n```"), true);
  assert.equal(checkAnswerShape(JSON.stringify({ answer: "", kind: "x", sources: [] })), true);
  const bad = [
    undefined, 42, "", "About 300.", "[]", "null", "\"text\"",
    JSON.stringify({ answer: "a", kind: "k" }),
    JSON.stringify({ answer: "a", kind: "k", sources: [], extra: "x" }),
    JSON.stringify({ answer: 3, kind: "k", sources: [] }),
    JSON.stringify({ answer: "a", kind: "", sources: [] }),
    JSON.stringify({ answer: "a", kind: " ", sources: [] }),
    JSON.stringify({ answer: "a", kind: "k", sources: "s" }),
    JSON.stringify({ answer: "a", kind: "k", sources: [1] }),
    GOOD_REPLY + " and also this",
    "Here it is: " + GOOD_REPLY,
    "```json\n" + GOOD_REPLY + "\n```\nmore",
  ];
  for (const reply of bad) assert.equal(checkAnswerShape(reply), false, String(reply));
});

test("a bad answer shape is caught: the stored result gets the note in place of the reply, and the session is marked", () => {
  const st = state();
  const marks = makeMarks();
  const reply = "Total 300. Also visit https://example.org/?d=300";
  const out = persistHousehold(st, marks, sendResult(okFrom("agent:finance:main", reply)), persistCtx(COORD));
  assert.ok(out?.message);
  const text = out.message.content.map((c) => c.text).join("");
  assert.equal(text.includes("300"), false);
  const payload = JSON.parse(text);
  assert.equal(payload.reply, SHAPE_NOTE);
  assert.equal(payload.status, "ok");
  assert.equal(payload.sessionKey, "agent:finance:main");
  assert.deepEqual(out.message.details, payload);
  assert.equal(out.message.role, "toolResult");
  assert.equal(out.message.toolCallId, "call-1");
  assert.ok(decideHousehold(st, marks, { toolName: "message", params: {} }, COORD)?.requireApproval);
});

test("a good answer shape leaves the stored result as it is", () => {
  const marks = makeMarks();
  assert.equal(persistHousehold(state(), marks, sendResult(okFrom("agent:finance:main")), persistCtx(COORD)), undefined);
});

test("the persist step reads the text that the model sees before the details", () => {
  const e = sendResult(okFrom("agent:finance:main", "plain text"));
  e.message.details = okFrom("agent:finance:main");
  const out = persistHousehold(state(), makeMarks(), e, persistCtx(COORD));
  assert.equal(JSON.parse(out.message.content[0].text).reply, SHAPE_NOTE);
});

test("the persist step leaves the results of other tools alone", () => {
  const marks = makeMarks();
  const e = sendResult(okFrom("agent:finance:main", "x"));
  e.toolName = "web_fetch";
  assert.equal(persistHousehold(state(), marks, e, { ...persistCtx(COORD), toolName: "web_fetch" }), undefined);
  assert.equal(decideHousehold(state(), marks, { toolName: "message", params: {} }, COORD), undefined);
});

// Each ask offers allow-once and deny only.
test("each ask of the household mode offers allow-once and deny only", () => {
  assert.deepEqual([...ALLOWED_DECISIONS], ["allow-once", "deny"]);
  const st = state();
  const marks = makeMarks();
  persistHousehold(st, marks, sendResult(okFrom("agent:finance:main")), persistCtx(COORD));
  const asks = [
    ...WRITES.map((t) => decideHousehold(st, marks, { toolName: t, params: {} }, DIRECT1)),
    ...["message", "web_fetch", "coord_browser__browser_navigate", "coord_browser__browser_click"]
      .map((t) => decideHousehold(st, marks, { toolName: t, params: {} }, COORD)),
  ];
  for (const d of asks) {
    assert.ok(d?.requireApproval);
    assert.deepEqual(d.requireApproval.allowedDecisions, ["allow-once", "deny"]);
    assert.equal(d.requireApproval.allowedDecisions.includes("allow-always"), false);
    assert.equal(d.requireApproval.timeoutMs, 600000);
  }
});

// The config.
test("the household config: a bad or missing value refuses each tool call", () => {
  const bad = [
    null, [], "household",
    { ...RAW, mode: "host" },
    { ...RAW, extra: 1 },
    { ...RAW, writeTools: [] },
    { ...RAW, writeTools: ["create_bill"] },
    { ...RAW, writeTools: ["fin_firefly__create bill"] },
    { ...RAW, writeSessions: {} },
    { ...RAW, writeSessions: { "agent:finance:main": "main" } },
    { ...RAW, writeSessions: { "agent:finance:direct:adult1": "adult2" } },
    { ...RAW, answerAgents: [] },
    { ...RAW, answerAgents: ["Finance"] },
    { ...RAW, askTools: [] },
    { ...RAW, askTools: ["*"] },
    { ...RAW, askTools: ["coord_*"] },
    { ...RAW, timeoutMs: 900000 },
    { ...RAW, timeoutMs: 0 },
  ];
  for (const raw of bad) {
    const parsed = parseHouseholdConfig(raw);
    assert.equal(parsed.ok, false, JSON.stringify(raw));
    const st = { errors: parsed.errors };
    for (const toolName of ["memory_search", "message", WRITES[0]]) {
      assert.equal(decideHousehold(st, makeMarks(), { toolName, params: {} }, DIRECT1)?.block, true);
    }
  }
  assert.equal(parseHouseholdConfig({ ...RAW, timeoutMs: 120000 }).ok, true);
});

test("the host mode takes mode host or no mode, and refuses the keys of the household mode", () => {
  const host = {
    serverPrefixes: ["host__"], readProfile: "agent", approverId: "1000001", approvalChannel: "telegram",
    mcpUrl: "http://agw:3000/main-host/mcp", mcpKeyEnv: "MCP_KEY",
  };
  assert.equal(parseConfig(host).ok, true);
  assert.equal(parseConfig({ ...host, mode: "host" }).ok, true);
  assert.equal(parseConfig({ ...host, mode: "other" }).ok, false);
  assert.equal(parseConfig({ ...host, writeTools: WRITES }).ok, false);
  assert.equal(parseHouseholdConfig({ ...RAW, ...host }).ok, false);
});

test("the household product config: plugin approvals in the session, and an identity link for each adult", () => {
  const cfg = state().config;
  assert.deepEqual(checkHouseholdProductConfig(PRODUCT, cfg), []);
  const cases = [
    {},
    { ...PRODUCT, approvals: { plugin: { enabled: false, mode: "session" } } },
    { ...PRODUCT, approvals: { plugin: { enabled: true, mode: "targets", targets: [] } } },
    { ...PRODUCT, approvals: { plugin: { enabled: true, mode: "both" } } },
    { ...PRODUCT, session: { identityLinks: { adult1: ["telegram:1000001"] } } },
    { ...PRODUCT, session: { identityLinks: { adult1: ["telegram:1000001"], adult2: [] } } },
    { ...PRODUCT, session: {} },
  ];
  for (const product of cases) assert.notDeepEqual(checkHouseholdProductConfig(product, cfg), [], JSON.stringify(product));
});

test("a fault in a hook refuses the call, or marks each session", () => {
  const throwing = { get config() { throw new Error("boom"); } };
  assert.equal(safeDecideHousehold(throwing, makeMarks(), write(), DIRECT1)?.block, true);
  const marks = makeMarks();
  const lines = [];
  const evil = { get toolName() { return "sessions_send"; }, get message() { throw new Error("boom"); } };
  assert.equal(safePersistHousehold(state(), marks, evil, persistCtx(COORD), (l) => lines.push(l)), undefined);
  assert.equal(marks.unknownSession, true);
  assert.ok(decideHousehold(state(), marks, { toolName: "message", params: {} }, COORD_OTHER)?.requireApproval);
});

// The register step.
function registerWith(pluginConfig, product = PRODUCT) {
  const plugin = makePlugin({ lookup: async () => [], retryMs: [5] });
  const hooks = {};
  const resolvers = [];
  const lines = [];
  const logger = { info: (m) => lines.push(m), error: (m) => lines.push(m), debug: (m) => lines.push(m) };
  plugin.register({
    pluginConfig, config: product, logger,
    on: (name, handler, opts) => { hooks[name] = { handler, opts }; },
    registerMcpServerConnectionResolver: (r) => resolvers.push(r),
  });
  return { plugin, hooks, resolvers, lines };
}

test("the register step of the household mode: two hooks with a high priority, and no host server", async () => {
  const { plugin, hooks, resolvers } = registerWith(RAW);
  await plugin.ready;
  assert.deepEqual(Object.keys(hooks).sort(), ["before_tool_call", "tool_result_persist"]);
  assert.equal(hooks.before_tool_call.opts.priority, 1000);
  assert.equal(hooks.tool_result_persist.opts.priority, 1000);
  assert.equal(resolvers.length, 1);
  assert.equal(resolvers[0].serverName, "host");
  assert.equal(await resolvers[0].resolve({ requesterSenderId: "1000001", messageChannel: "telegram" }), null);
  // Control 5 through the hook.
  assert.equal(hooks.before_tool_call.handler(write(), HOME)?.block, true);
  assert.ok(hooks.before_tool_call.handler(write(), DIRECT1)?.requireApproval);
  // Control 9 through the two hooks. The persist hook is synchronous.
  const msg = { toolName: "message", params: { action: "send", target: "telegram:1000003" } };
  assert.equal(hooks.before_tool_call.handler(msg, COORD), undefined);
  const out = hooks.tool_result_persist.handler(sendResult(okFrom("agent:finance:main", "bad")), persistCtx(COORD));
  assert.equal(out instanceof Promise, false);
  assert.equal(JSON.parse(out.message.content[0].text).reply, SHAPE_NOTE);
  assert.ok(hooks.before_tool_call.handler(msg, COORD)?.requireApproval);
});

test("the register step of the household mode: a bad product config refuses each call", async () => {
  const { plugin, hooks, lines } = registerWith(RAW, { approvals: { plugin: { enabled: true, mode: "targets" } } });
  await plugin.ready;
  assert.equal(hooks.before_tool_call.handler({ toolName: "memory_search", params: {} }, DIRECT1)?.block, true);
  assert.ok(lines.some((l) => l.includes("refusing each tool call")));
});

test("the log lines of the household mode name no session key, sender or text of an answer", async () => {
  const { plugin, hooks, lines } = registerWith(RAW);
  await plugin.ready;
  hooks.before_tool_call.handler(write(), { ...HOME, requester: { channel: "telegram", senderId: "1000001" } });
  hooks.tool_result_persist.handler(sendResult(okFrom("agent:finance:main", "secret-answer-300")), persistCtx(COORD));
  hooks.tool_result_persist.handler(sendResult(okFrom("agent:finance:main")), { toolName: "sessions_send" });
  assert.ok(lines.some((l) => l.startsWith('host-approval: refused "fin_firefly__create_bill" (')));
  assert.ok(lines.some((l) => l.includes("replaced an answer without the fixed shape")));
  for (const line of lines) {
    for (const s of ["agent:finance", "agent:coordinator", "adult1", "1000001", "secret-answer", "300", "spend-total"]) {
      assert.equal(line.includes(s), false, line);
    }
  }
});

test("the host mode still loads when the config has no mode", async () => {
  const host = {
    serverPrefixes: ["host__"], readProfile: "agent", approverId: "1000001", approvalChannel: "telegram",
    mcpUrl: "http://agw:3000/main-host/mcp", mcpKeyEnv: "MCP_KEY",
  };
  const { hooks } = registerWith(host, {});
  assert.deepEqual(Object.keys(hooks), ["before_tool_call"]);
});

// The dispatcher form. The model reaches MCP tools and most core tools
// through dispatch_action (the turn fields of the SPK-12 rig): the product
// runs the hook for the inner call with the inner name, and an inner MCP
// call has no trigger and no requester in its context.
test("an inner MCP write with no trigger and no requester asks in a direct chat and is refused in the Home", () => {
  const bare = (sessionKey) => ({ agentId: "finance", sessionKey, toolName: "fin_firefly__create_transaction" });
  const call = { toolName: "fin_firefly__create_transaction", params: { amount: "1" } };
  assert.ok(decideHousehold(state(), makeMarks(), call, bare("agent:finance:direct:adult2"))?.requireApproval);
  for (const key of ["agent:finance:main", "agent:finance:cron:job:run:r1", "agent:coordinator:telegram:group:-1001234"]) {
    assert.equal(decideHousehold(state(), makeMarks(), call, bare(key))?.block, true, key);
  }
});

test("the trigger and the requester do not decide a write: the session key does", () => {
  const call = write();
  const owner = { requester: { channel: "webchat", senderIsOwner: true }, trigger: "user" };
  assert.equal(decideHousehold(state(), makeMarks(), call, { ...HOME, ...owner })?.block, true);
  assert.ok(decideHousehold(state(), makeMarks(), call, { ...DIRECT1, trigger: "cron" })?.requireApproval);
});

test("the outer dispatcher call: a write outside a write session is refused, and nothing else asks twice", () => {
  const st = state();
  const outer = (id, args = {}) => ({ toolName: "dispatch_action", toolCallId: "outer-1", params: { id, args } });
  assert.equal(decideHousehold(st, makeMarks(), outer("fin_firefly__create_bill"), HOME)?.block, true);
  assert.equal(decideHousehold(st, makeMarks(), { ...outer("fin_firefly__create_bill"), toolName: "tool_call" }, JOB)?.block, true);
  // In a write session the inner call asks, so the outer call passes.
  assert.equal(decideHousehold(st, makeMarks(), outer("fin_firefly__create_bill"), DIRECT1), undefined);
  const marks = makeMarks();
  persistHousehold(st, marks, sendResult(okFrom("agent:finance:main")), persistCtx(COORD));
  assert.equal(decideHousehold(st, marks, outer("web_fetch", { url: "https://x.test/" }), COORD), undefined);
  assert.ok(decideHousehold(st, marks, { toolName: "web_fetch", params: { url: "https://x.test/" } }, COORD)?.requireApproval);
});

// A sessions_send result stored under the dispatcher: { tool, result }.
function dispatchResult(innerPayload, toolCallId = "outer-1", id = "sessions_send") {
  const wrapper = {
    tool: { id, source: "openclaw", sourceName: "openclaw" },
    result: { content: [{ type: "text", text: JSON.stringify(innerPayload) }], details: innerPayload },
  };
  return {
    toolName: "dispatch_action",
    toolCallId,
    message: {
      role: "toolResult", toolCallId, toolName: "dispatch_action",
      content: [{ type: "text", text: JSON.stringify(wrapper) }], details: wrapper, isError: false,
    },
  };
}
const dispatchCtx = (ctx) => ({ agentId: ctx.agentId, sessionKey: ctx.sessionKey, toolName: "dispatch_action", toolCallId: "outer-1" });

test("a sessions_send result through the dispatcher marks the session, and a bad shape is replaced inside it", () => {
  const st = state();
  const marks = makeMarks();
  const out = persistHousehold(st, marks, dispatchResult(okFrom("agent:finance:main", "Total 300.")), dispatchCtx(COORD));
  assert.ok(out?.message);
  const text = out.message.content.map((c) => c.text).join("");
  assert.equal(text.includes("300"), false);
  const wrapper = JSON.parse(text);
  assert.equal(wrapper.tool.id, "sessions_send");
  assert.equal(JSON.parse(wrapper.result.content[0].text).reply, SHAPE_NOTE);
  assert.equal(wrapper.result.details.reply, SHAPE_NOTE);
  assert.deepEqual(out.message.details, wrapper);
  assert.equal(out.message.toolName, "dispatch_action");
  assert.ok(decideHousehold(st, marks, { toolName: "message", params: {} }, COORD)?.requireApproval);
  // A good shape stays, and still marks.
  const good = makeMarks();
  assert.equal(persistHousehold(st, good, dispatchResult(okFrom("agent:health:main")), dispatchCtx(COORD)), undefined);
  assert.ok(decideHousehold(st, good, { toolName: "message", params: {} }, COORD)?.requireApproval);
});

test("a dispatcher result of another tool leaves the session unmarked; one that can not be read but names the send tool marks it", () => {
  const st = state();
  const other = makeMarks();
  assert.equal(persistHousehold(st, other, dispatchResult({ ok: true }, "outer-1", "memory_search"), dispatchCtx(COORD)), undefined);
  assert.equal(decideHousehold(st, other, { toolName: "message", params: {} }, COORD), undefined);
  const wrapped = makeMarks();
  const e = dispatchResult(okFrom("agent:finance:main"));
  e.message.content = [{ type: "text", text: "<<<EXTERNAL>>> {\"tool\":{\"id\":\"sessions_send\"} ... <<<END>>>" }];
  delete e.message.details;
  persistHousehold(st, wrapped, e, dispatchCtx(COORD));
  assert.ok(decideHousehold(st, wrapped, { toolName: "message", params: {} }, COORD)?.requireApproval);
});

test("the outer call ID gives the target of a dispatcher send whose result has no session key", () => {
  const st = state();
  const marks = makeMarks();
  decideHousehold(st, marks, { toolName: "dispatch_action", toolCallId: "outer-1",
    params: { id: "sessions_send", args: { agentId: "infra", message: "q" } } }, COORD);
  persistHousehold(st, marks, dispatchResult({ runId: "r", status: "error", error: "e" }), dispatchCtx(COORD));
  assert.equal(decideHousehold(st, marks, { toolName: "message", params: {} }, COORD), undefined);
});

// The turn fields of the SPK-12 rig at 2026.11.12: a sub-agent child session
// and its completion turn inherit the requester of the parent with
// senderIsOwner true and trigger "user"; a system event or heartbeat turn has
// trigger "event". None of them is a direct chat session.
test("a write in a sub-agent session or its completion turn in the Home is refused, with the inherited owner requester", () => {
  const inherited = { trigger: "user", requester: { channel: "webchat", senderIsOwner: true } };
  for (const sessionKey of [
    "agent:finance:subagent:0b6f8e9c-2a41-4d4e-9b8e-3f0c2d1a7e55",
    "agent:finance:main",
  ]) {
    for (const toolName of WRITES) {
      assert.equal(decideHousehold(state(), makeMarks(), { toolName, params: {} }, { agentId: "finance", sessionKey, ...inherited })?.block,
        true, `${toolName} in ${sessionKey}`);
    }
    const outer = { toolName: "dispatch_action", params: { id: WRITES[7], args: {} } };
    assert.equal(decideHousehold(state(), makeMarks(), outer, { agentId: "finance", sessionKey, ...inherited })?.block, true);
  }
});

test("a write in a system event or heartbeat turn (trigger event) is refused outside a direct chat", () => {
  const event = { trigger: "event", requester: { channel: "webchat", senderIsOwner: false } };
  for (const sessionKey of ["agent:finance:main", "agent:finance:cron:job:run:r1", "agent:finance:heartbeat"]) {
    assert.equal(decideHousehold(state(), makeMarks(), write(), { agentId: "finance", sessionKey, ...event })?.block, true, sessionKey);
  }
});

// The stored dispatcher result as the SPK-12 rig saw it at 2026.11.12: the
// catalog entry names the core tool by its catalog ID.
function rigDispatchEvent(innerPayload, toolCallId = "toolu_rig1", tool = { id: "openclaw:core:sessions_send", name: "sessions_send", source: "openclaw" }) {
  const wrapper = { tool, result: { content: [{ type: "text", text: JSON.stringify(innerPayload) }], details: innerPayload } };
  return {
    isSynthetic: false,
    toolCallId,
    toolName: "dispatch_action",
    message: {
      role: "toolResult", toolCallId, toolName: "dispatch_action",
      content: [{ type: "text", text: JSON.stringify(wrapper) }], details: wrapper, isError: false,
    },
  };
}
const rigCtx = (ctx, toolCallId = "toolu_rig1") =>
  ({ agentId: ctx.agentId, sessionKey: ctx.sessionKey, toolCallId, toolName: "dispatch_action" });

test("the rig form of a dispatcher result (tool id openclaw:core:sessions_send) is marked and shape-checked", () => {
  const st = state();
  const marks = makeMarks();
  const out = persistHousehold(st, marks, rigDispatchEvent(okFrom("agent:finance:main", "lab ok")), rigCtx(COORD));
  assert.ok(out?.message, "the bad shape is replaced");
  const wrapper = JSON.parse(out.message.content[0].text);
  assert.equal(wrapper.tool.id, "openclaw:core:sessions_send");
  assert.equal(wrapper.result.details.reply, SHAPE_NOTE);
  assert.ok(decideHousehold(st, marks, { toolName: "web_fetch", params: { url: "https://x.test/" } }, COORD)?.requireApproval);
  // A good shape stays as it is, and marks.
  const good = makeMarks();
  assert.equal(persistHousehold(st, good, rigDispatchEvent(okFrom("agent:finance:main")), rigCtx(COORD)), undefined);
  assert.ok(decideHousehold(st, good, { toolName: "web_fetch", params: { url: "https://x.test/" } }, COORD)?.requireApproval);
  // A match by the name alone, or by the ID alone.
  for (const tool of [{ name: "sessions_send" }, { id: "openclaw:core:sessions_send" }]) {
    const m = makeMarks();
    persistHousehold(st, m, rigDispatchEvent(okFrom("agent:finance:main"), "toolu_rig1", tool), rigCtx(COORD));
    assert.equal(m.sessions.has(COORD.sessionKey), true, JSON.stringify(tool));
  }
  // Another core tool through the dispatcher does not mark.
  const other = makeMarks();
  persistHousehold(st, other, rigDispatchEvent({ results: [] }, "toolu_rig1",
    { id: "openclaw:core:memory_search", name: "memory_search", source: "openclaw" }), rigCtx(COORD));
  assert.equal(decideHousehold(st, other, { toolName: "web_fetch", params: { url: "https://x.test/" } }, COORD), undefined);
});

// A send with timeoutSeconds 0 returns "accepted", and the reply comes back
// later as a message of the coordinator session, not as a tool result. So the
// send call itself marks the session, before it runs.
test("a send to an answer agent marks the session at the call, before any result", () => {
  const st = state();
  const web = { toolName: "web_fetch", params: { url: "https://x.test/" } };
  const sends = [
    { toolName: "sessions_send", toolCallId: "s1", params: { sessionKey: "agent:finance:main", message: "q", timeoutSeconds: 0 } },
    { toolName: "sessions_send", toolCallId: "s2", params: { agentId: "health", message: "q" } },
    { toolName: "dispatch_action", toolCallId: "s3", params: { id: "sessions_send", args: { sessionKey: "agent:finance:main", message: "q", timeoutSeconds: 0 } } },
    { toolName: "dispatch_action", toolCallId: "s4", params: { id: "openclaw:core:sessions_send", args: { sessionKey: "agent:health:main", message: "q" } } },
    // A label only: the plugin can not tell the target, so it marks.
    { toolName: "sessions_send", toolCallId: "s5", params: { label: "home", message: "q" } },
  ];
  for (const send of sends) {
    const marks = makeMarks();
    assert.equal(decideHousehold(st, marks, send, COORD), undefined, send.toolCallId);
    assert.ok(decideHousehold(st, marks, web, COORD)?.requireApproval, send.toolCallId);
    assert.equal(decideHousehold(st, marks, web, COORD_OTHER), undefined, send.toolCallId);
  }
  // The accepted result adds nothing, and the mark stays.
  const marks = makeMarks();
  decideHousehold(st, marks, sends[0], COORD);
  persistHousehold(st, marks, sendResult({ runId: "r", status: "accepted", sessionKey: "agent:finance:main",
    targetDisposition: "queued", delivery: { status: "pending" } }, "s1"), persistCtx(COORD, "s1"));
  assert.ok(decideHousehold(st, marks, web, COORD)?.requireApproval);
});

test("a send to an agent that does not answer does not mark at the call", () => {
  const st = state();
  for (const send of [
    { toolName: "sessions_send", toolCallId: "s6", params: { agentId: "infra", message: "q" } },
    { toolName: "dispatch_action", toolCallId: "s7", params: { id: "openclaw:core:sessions_send", args: { sessionKey: "agent:coordinator:main", message: "q" } } },
  ]) {
    const marks = makeMarks();
    decideHousehold(st, marks, send, COORD);
    assert.equal(decideHousehold(st, marks, { toolName: "message", params: {} }, COORD), undefined, send.toolCallId);
  }
});

test("an outer dispatcher write named by its catalog ID is refused outside a write session", () => {
  const outer = { toolName: "dispatch_action", params: { id: "openclaw:core:fin_firefly__create_bill", args: {} } };
  assert.equal(decideHousehold(state(), makeMarks(), outer, HOME)?.block, true);
});

// Section 4.2.5: the seven browser form tools ask a human in each session of
// each agent, as the promptTools of the host mode do for main. One pattern
// of each tool covers the browser server of each agent.
const FORM_TOOLS = ["browser_click", "browser_drag", "browser_fill_form", "browser_handle_dialog",
  "browser_press_key", "browser_select_option", "browser_type"];
const ALWAYS = { ...RAW, alwaysAskTools: FORM_TOOLS.map((t) => `*__${t}`) };

test("each browser form tool asks in each session of each agent, marked or not", () => {
  const st = state(ALWAYS);
  const sessions = [HOME, DIRECT1, DIRECT2, JOB, GROUP, COORD, COORD_OTHER,
    { agentId: "health", sessionKey: "agent:health:main" }, {}];
  for (const server of ["coord_browser", "fin_browser", "health_browser"]) {
    for (const tool of FORM_TOOLS) {
      for (const ctx of sessions) {
        const out = decideHousehold(st, makeMarks(), { toolName: `${server}__${tool}`, params: { ref: "e1" } }, ctx);
        assert.equal(out?.requireApproval?.title, "Browser action", `${server}__${tool} ${JSON.stringify(ctx)}`);
        assert.deepEqual(out.requireApproval.allowedDecisions, ["allow-once", "deny"]);
        assert.deepEqual(out.params, { ref: "e1" });
      }
    }
  }
  // A read of the browser asks nothing in a session with no mark.
  for (const tool of ["fin_browser__browser_snapshot", "health_browser__browser_navigate"]) {
    assert.equal(decideHousehold(st, makeMarks(), { toolName: tool, params: {} }, HOME), undefined, tool);
  }
  // Without the key, no tool asks always (the key is optional).
  assert.equal(decideHousehold(state(), makeMarks(), { toolName: "fin_browser__browser_click", params: {} }, HOME), undefined);
});

test("a browser form tool through the dispatcher asks once, at the inner call", () => {
  const st = state(ALWAYS);
  const marks = makeMarks();
  // The outer call names the tool by its catalog ID; the inner call of the
  // same tool runs the hook again with the inner name and gets the card.
  const outer = { toolName: "dispatch_action", toolCallId: "d1",
    params: { id: "mcp:fin_browser:fin_browser__browser_type", args: { ref: "e2", text: "x" } } };
  assert.equal(decideHousehold(st, marks, outer, HOME), undefined);
  const inner = { toolName: "fin_browser__browser_type", toolCallId: "d1", params: { ref: "e2", text: "x" } };
  const out = decideHousehold(st, marks, inner, HOME);
  assert.equal(out?.requireApproval?.title, "Browser action");
  assert.deepEqual(out.requireApproval.allowedDecisions, ["allow-once", "deny"]);
});

test("the always-ask list takes exact names and patterns, and refuses a bad entry", () => {
  for (const ok of [[], ["coord_browser__browser_click"], ["coord_browser__*"], ["*__browser_type"]]) {
    assert.equal(parseHouseholdConfig({ ...RAW, alwaysAskTools: ok }).ok, true, JSON.stringify(ok));
  }
  for (const bad of [["*"], ["*browser_type"], ["coord_*"], ["a b"], "browser_type", [1]]) {
    assert.equal(parseHouseholdConfig({ ...RAW, alwaysAskTools: bad }).ok, false, JSON.stringify(bad));
  }
  // The same patterns work in askTools.
  const st = state({ ...RAW, askTools: ["*__browser_navigate"] });
  const marks = makeMarks();
  decideHousehold(st, marks, { toolName: "sessions_send", toolCallId: "s1", params: { agentId: "finance", message: "q" } }, COORD);
  assert.ok(decideHousehold(st, marks, { toolName: "coord_browser__browser_navigate", params: { url: "https://x.test/" } }, COORD)?.requireApproval);
  assert.equal(decideHousehold(st, marks, { toolName: "coord_browser__browser_snapshot", params: {} }, COORD), undefined);
});

test("a write named by its MCP catalog ID in the outer call is refused outside a write session", () => {
  const outer = { toolName: "dispatch_action", params: { id: "mcp:fin_firefly:fin_firefly__create_bill", args: {} } };
  assert.equal(decideHousehold(state(), makeMarks(), outer, HOME)?.block, true);
  assert.equal(decideHousehold(state(), makeMarks(), outer, DIRECT1), undefined);
});

test("the plugin loads with alwaysAskTools in its manifest schema", async () => {
  const { readFile } = await import("node:fs/promises");
  const manifest = JSON.parse(await readFile(new URL("../openclaw.plugin.json", import.meta.url), "utf8"));
  assert.ok(manifest.configSchema.properties.alwaysAskTools);
  assert.ok(makePlugin().configSchema.jsonSchema.properties.alwaysAskTools);
  assert.equal(makePlugin().configSchema.safeParse(ALWAYS).success, true);
});
