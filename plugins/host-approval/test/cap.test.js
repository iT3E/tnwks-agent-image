// The unit tests of the result cap (cap.js; effort 0007 in tnwks-coe, WS8).
// Lab values only. The check of the image (tests/host-approval-check) runs
// the cap in the product and reads the next model request and the stored
// transcript.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CUT_MARK, NEVER_CAPPED, capResult, cutText, innerToolName, matcherOf, parseResultCaps, readMoreHint,
  safeCapResult,
} from "../cap.js";
import { SHAPE_NOTE, makeMarks, parseHouseholdConfig, persistHousehold } from "../household.js";
import { makePlugin } from "../index.js";
import { parseConfig } from "../lib.js";

const CAPS_RAW = {
  infra: { maxChars: 4000, tools: ["exec", "cluster__pods_log", "github__list_pull_requests"] },
  finance: { maxChars: 4000, tools: ["exec", "fin_firefly__get_transactions"] },
};
const caps = () => {
  const p = parseResultCaps(CAPS_RAW);
  assert.equal(p.ok, true, JSON.stringify(p.errors));
  return p.caps;
};
const INFRA = { agentId: "infra", sessionKey: "agent:infra:main", runtime: "openclaw" };
const lines = (n) => Array.from({ length: n }, (_, i) => `line ${String(i + 1).padStart(5, "0")} ${"x".repeat(40)}`).join("\n");
const textResult = (text, details) => ({ content: [{ type: "text", text }], details });
const direct = (toolName, text, extra = {}) => ({ toolCallId: "c1", toolName, args: {}, result: textResult(text), ...extra });
// A call of the tool search as the product returns it: the { tool, result }
// envelope in the text, and the call result in the details.
const dispatched = (inner, text) => {
  const tool = { id: `mcp:${inner.split("__")[0]}:${inner}`, name: inner, source: "mcp" };
  const envelope = { tool, result: { content: [{ type: "text", text }] } };
  return {
    toolCallId: "c2",
    toolName: "dispatch_action",
    args: { id: inner, args: {} },
    result: textResult(JSON.stringify(envelope), { tool, result: { content: [{ type: "text", text }], details: {} } }),
  };
};

test("parseResultCaps: no key is no cap", () => {
  const p = parseResultCaps(undefined);
  assert.equal(p.ok, true);
  assert.equal(p.caps.size, 0);
});

test("parseResultCaps: a wrong value is an error", () => {
  for (const raw of [
    {}, [], "x", { infra: { maxChars: 999, tools: ["exec"] } }, { infra: { maxChars: 64001, tools: ["exec"] } },
    { infra: { maxChars: 4000.5, tools: ["exec"] } }, { infra: { maxChars: 4000, tools: [] } },
    { infra: { maxChars: 4000, tools: ["a b"] } }, { infra: { maxChars: 4000, tools: ["exec"], other: 1 } },
    { "Bad Agent": { maxChars: 4000, tools: ["exec"] } }, { infra: null },
  ]) {
    const p = parseResultCaps(raw);
    assert.equal(p.ok, false, JSON.stringify(raw));
    assert.ok(p.errors.length > 0);
  }
});

test("parseResultCaps: the answers of another agent and the tool search controls are never cut", () => {
  for (const t of NEVER_CAPPED) {
    const p = parseResultCaps({ coordinator: { maxChars: 4000, tools: [t] } });
    assert.equal(p.ok, false, t);
    assert.match(p.errors.join(";"), /is never cut/);
  }
});

test("both modes take resultCaps, and refuse a wrong one", () => {
  const host = {
    serverPrefixes: ["host__"], readProfile: "agent", readList: ["uptime"], promptTools: [],
    approverId: "1000001", approvalChannel: "telegram", mcpUrl: "http://agw:3000/main-host/mcp", mcpKeyEnv: "MCP_KEY",
  };
  assert.equal(parseConfig(host).config.resultCaps.size, 0);
  assert.equal(parseConfig({ ...host, resultCaps: CAPS_RAW }).config.resultCaps.get("infra").maxChars, 4000);
  assert.equal(parseConfig({ ...host, resultCaps: { infra: { maxChars: 1 } } }).ok, false);
  const household = {
    mode: "household", writeTools: ["fin_firefly__create_tag"],
    writeSessions: { "agent:finance:direct:adult1": "adult1" }, answerAgents: ["finance"], askTools: ["message"],
  };
  assert.equal(parseHouseholdConfig(household).config.resultCaps.size, 0);
  assert.equal(parseHouseholdConfig({ ...household, resultCaps: CAPS_RAW }).config.resultCaps.has("finance"), true);
  assert.equal(parseHouseholdConfig({ ...household, resultCaps: { finance: { maxChars: 4000, tools: ["sessions_send"] } } }).ok, false);
});

test("a result at or under the limit is left as it is", () => {
  assert.equal(capResult(caps(), direct("exec", "x".repeat(4000)), INFRA), undefined);
  assert.equal(capResult(caps(), direct("exec", "short"), INFRA), undefined);
});

test("a text in the details (host_call, for a Code Mode cell) is cut as the content is", () => {
  const text = lines(400);
  const e = direct("cluster__pods_log", text);
  e.result.details = { tool: "read-command", isError: false, text };
  const out = capResult(caps(), e, INFRA);
  assert.equal(out.result.details.text, out.result.content[0].text);
  assert.ok(out.result.details.text.length < text.length);
  assert.equal(out.result.details.tool, "read-command");
  // No text in the details: they stay as they are.
  assert.equal(capResult(caps(), direct("cluster__pods_log", text), INFRA).result.details, undefined);
});

test("a long result keeps its start and its end, and one line says it was cut, the size and how to read more", () => {
  const text = lines(400);
  const out = capResult(caps(), direct("cluster__pods_log", text), INFRA);
  const cut = out.result.content[0].text;
  assert.equal(out.result.content.length, 1);
  assert.ok(cut.startsWith(text.slice(0, 2000)));
  assert.ok(cut.endsWith(text.slice(-2000)));
  assert.ok(cut.length < 4000 + 400);
  const note = cut.split("\n").filter((l) => l.startsWith(CUT_MARK));
  assert.equal(note.length, 1);
  assert.match(note[0], /of cluster__pods_log: it kept the first 2000 and the last 2000 of \d+ characters/);
  assert.ok(note[0].includes(String(text.length)));
  assert.match(note[0], /call cluster__pods_log again with a smaller tail/);
  // Nothing of the middle stays.
  assert.equal(cut.includes("line 00200 "), false);
});

test("the details stay, so the product still reads the outcome of the call", () => {
  const e = direct("exec", lines(300));
  e.result.details = { status: "completed", exitCode: 0 };
  assert.deepEqual(capResult(caps(), e, INFRA).result.details, { status: "completed", exitCode: 0 });
});

test("an MCP call through the tool search is cut by its inner tool", () => {
  const e = dispatched("github__list_pull_requests", lines(500));
  assert.equal(innerToolName(e), "github__list_pull_requests");
  const out = capResult(caps(), e, INFRA);
  assert.match(out.result.content[0].text, /of github__list_pull_requests: .* perPage and the next page/);
  // The inner tool from the arguments when the details have none.
  assert.equal(innerToolName({ toolName: "dispatch_action", args: { id: "mcp:cluster:cluster__pods_log" } }), "cluster__pods_log");
  assert.equal(innerToolName({ toolName: "tool_call", args: { id: "exec" } }), "exec");
});

test("a tool or an agent that is not listed is left as it is", () => {
  assert.equal(capResult(caps(), direct("github__get_file_contents", lines(500)), INFRA), undefined);
  assert.equal(capResult(caps(), dispatched("github__get_file_contents", lines(500)), INFRA), undefined);
  assert.equal(capResult(caps(), direct("exec", lines(500)), { agentId: "coordinator" }), undefined);
  assert.equal(capResult(caps(), direct("exec", lines(500)), {}), undefined);
  assert.equal(capResult(caps(), direct("cluster__pods_log", lines(500)), { agentId: "finance" }), undefined);
});

test("images and other blocks that are not text are left as they are", () => {
  const e = direct("exec", lines(500));
  e.result.content.push({ type: "image", data: "aGVsbG8=", mimeType: "image/png" });
  assert.equal(capResult(caps(), e, INFRA), undefined);
  const only = { toolName: "exec", args: {}, result: { content: [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }] } };
  assert.equal(capResult(caps(), only, INFRA), undefined);
  assert.equal(capResult(caps(), { toolName: "exec", result: { content: [] } }, INFRA), undefined);
});

test("an error and a result that was cut already are left as they are", () => {
  assert.equal(capResult(caps(), direct("exec", lines(500), { isError: true }), INFRA), undefined);
  const once = capResult(caps(), direct("exec", lines(500)), INFRA).result.content[0].text;
  const twice = capResult(caps(), direct("exec", once + lines(500)), INFRA);
  assert.equal(twice, undefined);
});

test("the cut never splits a surrogate pair", () => {
  const text = "\u{1F600}".repeat(3000);
  const cut = cutText(text, 4001, "exec");
  assert.equal(cut.includes("�"), false);
  for (const part of [cut.split("\n\n")[0], cut.split("\n\n").at(-1)]) {
    assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(part), false);
  }
});

test("the hint names the paging arguments of the pinned servers", () => {
  assert.match(readMoreHint("cluster2__pods_list_in_namespace"), /limit, and then the continue token/);
  assert.match(readMoreHint("fin_firefly__get_transactions"), /limit and the next page/);
  assert.match(readMoreHint("exec"), /head, tail, sed -n or grep/);
  assert.match(readMoreHint("github__get_job_logs"), /tail_lines/);
  assert.match(readMoreHint("flux2__get_kubernetes_logs"), /smaller limit of lines, or grep or since/);
  assert.match(readMoreHint("flux__get_kubernetes_resources"), /smaller limit, or the filter arguments/);
  assert.match(readMoreHint("grafana__query_loki_logs"), /narrower logql/);
  assert.match(readMoreHint("other__tool"), /paging or range arguments/);
});

test("a fault in the cap leaves the result as it is", () => {
  const log = [];
  const evil = { get toolName() { throw new Error("boom"); } };
  assert.equal(safeCapResult(caps(), evil, INFRA, (l) => log.push(l)), undefined);
  assert.match(log.join(";"), /the result cap failed/);
  // The log line names the tool and the agent, never text of the result.
  const lines2 = [];
  safeCapResult(caps(), direct("exec", "SECRET-LOOKING ".repeat(400)), INFRA, (l) => lines2.push(l));
  assert.equal(lines2.length, 1);
  assert.equal(lines2[0].includes("SECRET-LOOKING"), false);
});

test("allToolsMaxChars: each other tool is cut at the larger limit, a listed tool at its own", () => {
  const p = parseResultCaps({ infra: { maxChars: 4000, tools: ["exec"], allToolsMaxChars: 40000 } });
  assert.equal(p.ok, true, JSON.stringify(p.errors));
  const big = "z".repeat(60000);
  // A tool that is not listed: cut at 40,000, with the hint of the file read.
  const out = capResult(p.caps, dispatched("github__get_file_contents", big), INFRA);
  const cut = out.result.content[0].text;
  assert.ok(cut.length > 40000 && cut.length < 40600);
  assert.match(cut, /of github__get_file_contents: it kept the first 20000 and the last 20000 of \d+ characters/);
  assert.match(cut, /no range .* search_code/);
  // Under the larger limit: as it was.
  assert.equal(capResult(p.caps, direct("memory_search", "m".repeat(30000)), INFRA), undefined);
  // A listed tool keeps its own limit.
  assert.ok(capResult(p.caps, direct("exec", "e".repeat(5000)), INFRA).result.content[0].text.length < 4600);
  // Never: the answers of another agent, whatever their size.
  assert.equal(capResult(p.caps, direct("sessions_send", big), INFRA), undefined);
  // The matcher is every tool.
  assert.equal(matcherOf(p.caps), undefined);
  // allToolsMaxChars alone is a config.
  assert.equal(parseResultCaps({ finance: { allToolsMaxChars: 40000 } }).ok, true);
  // Wrong values.
  for (const raw of [
    { infra: { maxChars: 4000, tools: ["exec"], allToolsMaxChars: 3000 } },
    { infra: { allToolsMaxChars: 64001 } }, { infra: { maxChars: 4000 } }, { infra: {} },
  ]) assert.equal(parseResultCaps(raw).ok, false, JSON.stringify(raw));
});

test("the middleware with allToolsMaxChars is registered with no matcher", () => {
  const { middlewares } = registerWith({ ...HOUSEHOLD, resultCaps: { finance: { allToolsMaxChars: 40000 } } }, HOUSEHOLD_PRODUCT);
  assert.equal(middlewares.length, 1);
  assert.equal("matcher" in middlewares[0].opts, false);
});

test("the matcher holds each listed tool and the dispatcher", () => {
  const m = matcherOf(caps());
  for (const t of ["dispatch_action", "tool_call", "exec", "cluster__pods_log", "fin_firefly__get_transactions"]) {
    assert.ok(m.includes(t), t);
  }
});

// The register step, with a fake API.
function registerWith(pluginConfig, product = {}) {
  const plugin = makePlugin({ lookup: async () => [{ address: "10.0.0.9", family: 4 }], retryMs: [5] });
  const middlewares = [];
  const logger = { info: () => {}, error: () => {}, debug: () => {} };
  plugin.register({
    pluginConfig, config: product, logger,
    on: () => {},
    registerMcpServerConnectionResolver: () => {},
    registerAgentToolResultMiddleware: (handler, opts) => middlewares.push({ handler, opts }),
  });
  return { plugin, middlewares };
}

const HOUSEHOLD = {
  mode: "household", writeTools: ["fin_firefly__create_tag"],
  writeSessions: { "agent:finance:direct:adult1": "adult1" }, answerAgents: ["finance", "health"],
  askTools: ["message"],
};
const HOUSEHOLD_PRODUCT = {
  approvals: { plugin: { enabled: true, mode: "session" } },
  session: { identityLinks: { adult1: ["telegram:1000001"] } },
};

test("the middleware is registered for the openclaw runtime only when the config sets resultCaps", () => {
  assert.equal(registerWith(HOUSEHOLD, HOUSEHOLD_PRODUCT).middlewares.length, 0);
  const { middlewares } = registerWith({ ...HOUSEHOLD, resultCaps: CAPS_RAW }, HOUSEHOLD_PRODUCT);
  assert.equal(middlewares.length, 1);
  assert.deepEqual(middlewares[0].opts.runtimes, ["openclaw"]);
  assert.ok(middlewares[0].opts.matcher.includes("fin_firefly__get_transactions"));
  const out = middlewares[0].handler(direct("exec", lines(500)), { agentId: "finance" });
  assert.match(out.result.content[0].text, /The approval plugin cut this result of exec/);
  // A wrong cap config registers nothing (and the plugin refuses each call).
  assert.equal(registerWith({ ...HOUSEHOLD, resultCaps: { finance: { maxChars: 1, tools: ["exec"] } } }, HOUSEHOLD_PRODUCT).middlewares.length, 0);
});

test("the middleware is registered in the host mode too", () => {
  const host = {
    serverPrefixes: ["host__"], readProfile: "agent", readList: ["uptime"], promptTools: [],
    approverId: "1000001", approvalChannel: "telegram", mcpUrl: "http://agw:3000/main-host/mcp", mcpKeyEnv: "MCP_KEY",
    resultCaps: { main: { maxChars: 2000, tools: ["host__read-command"] } },
  };
  const { middlewares } = registerWith(host);
  assert.equal(middlewares.length, 1);
  assert.ok(middlewares[0].opts.matcher.includes("host__read-command"));
});

// The order in the product: the middleware runs when the tool returns, and
// tool_result_persist runs when the product stores the result. The shape
// check of the household mode reads the answers of sessions_send, which the
// cap never takes, so it sees them whole.
test("the shape check still runs after the cap, on the whole answer", () => {
  const p = parseHouseholdConfig({ ...HOUSEHOLD, resultCaps: { coordinator: { maxChars: 1000, tools: ["exec"] } } });
  assert.equal(p.ok, true);
  const state = { config: p.config };
  const marks = makeMarks();
  const reply = "not the answer shape " + "y".repeat(5000);
  const payload = { runId: "r", status: "ok", reply, sessionKey: "agent:finance:main" };
  const send = { toolCallId: "s1", toolName: "sessions_send", args: {}, result: textResult(JSON.stringify(payload), payload) };
  const ctx = { agentId: "coordinator", sessionKey: "agent:coordinator:direct:adult1" };
  // 1. The middleware: not a listed tool, so the answer stays whole.
  assert.equal(capResult(state.config.resultCaps, send, ctx), undefined);
  // 2. tool_result_persist: the shape check replaces the bad answer.
  const out = persistHousehold(state, marks, { toolName: "sessions_send", toolCallId: "s1", message: { role: "toolResult", ...send.result } }, ctx);
  assert.equal(JSON.parse(out.message.content[0].text).reply, SHAPE_NOTE);
  assert.equal(marks.sessions.has(ctx.sessionKey), true);
  // A cut exec result goes through the persist step as it is.
  const cut = capResult(state.config.resultCaps, direct("exec", lines(500)), ctx);
  assert.ok(cut);
  assert.equal(persistHousehold(state, marks, { toolName: "exec", toolCallId: "e1", message: { role: "toolResult", ...cut.result } }, ctx), undefined);
});
