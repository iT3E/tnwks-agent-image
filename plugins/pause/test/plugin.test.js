import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import plugin, { makePlugin } from "../index.js";

const manifest = JSON.parse(readFileSync(new URL("../openclaw.plugin.json", import.meta.url), "utf8"));
const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

function fakeApi(pluginConfig) {
  const api = { pluginConfig, tools: [], hooks: [], logs: [] };
  api.registerTool = (tool, opts) => api.tools.push({ tool, opts });
  api.on = (name, handler, opts) => api.hooks.push({ name, handler, opts });
  const log = (level) => (line) => api.logs.push([level, line]);
  api.logger = { info: log("info"), warn: log("warn"), error: log("error") };
  return api;
}

test("the manifest, the package and the plugin agree", () => {
  assert.equal(manifest.id, plugin.id);
  assert.deepEqual(manifest.contracts.tools, ["pause"]);
  assert.deepEqual(manifest.configSchema, plugin.configSchema);
  assert.deepEqual(pkg.openclaw.extensions, ["./index.js"]);
});

test("register adds the pause tool, independent of the workspace, and one hook", () => {
  const api = fakeApi(undefined);
  makePlugin().register(api);
  assert.equal(api.tools.length, 1);
  assert.equal(api.tools[0].tool.name, "pause");
  assert.equal(api.tools[0].opts.workspaceAccess, false);
  assert.match(api.tools[0].opts.promptGuidance, /Never wait with an exec sleep/);
  assert.deepEqual(api.hooks.map((h) => h.name), ["before_tool_call"]);
  assert.deepEqual(api.logs, [["info", "pause: loaded, pause 1 to 55s, sleep limit 5s"]]);
});

test("the hook blocks an exec sleep and logs no command", () => {
  const api = fakeApi({ maxSeconds: 40 });
  makePlugin().register(api);
  const hook = api.hooks[0].handler;
  const result = hook({ toolName: "exec", params: { command: "sleep 60 # secret-ish" } }, {});
  assert.equal(result.block, true);
  assert.match(result.blockReason, /seconds 1 to 40/);
  assert.equal(hook({ toolName: "exec", params: { command: "ls" } }, {}), undefined);
  const line = api.logs.at(-1)[1];
  assert.equal(line, "pause: refused \"exec\" (a sleep of 60s)");
});

test("a bad config logs an error and keeps the defaults", () => {
  const api = fakeApi({ maxSeconds: 9999 });
  makePlugin().register(api);
  assert.equal(api.logs[0][0], "error");
  assert.match(api.logs[0][1], /maxSeconds is not an integer from 1 to 300/);
  assert.equal(api.tools[0].tool.parameters.properties.seconds.maximum, 55);
});

test("the registered tool pauses with the given timer", async () => {
  let fired = 0;
  const api = fakeApi({});
  makePlugin({ setTimer: (fn, ms) => { fired = ms; queueMicrotask(fn); return 1; }, clearTimer: () => {} }).register(api);
  const result = await api.tools[0].tool.execute("call-9", { seconds: 3 });
  assert.equal(fired, 3000);
  assert.equal(result.details.seconds, 3);
});
