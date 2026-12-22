// The check of the seal plugin in the built image (tests/test_image.py), with
// no network and dummy values only: the product loads the plugin, and the
// plugin resolves a dummy entry of a real store by the name that the call
// gives, seals it with the sops of the image, and hands it over by HTTP.
//
// Not covered: the delete of the entry (it needs an agent run in a gateway,
// so a fake stands in), and KMS.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { copy, marker, openDummy, throwawayKey } from "./age.js";

const root = mkdtempSync("/tmp/seal-check-");
const state = join(root, "state");
const workspaceDir = join(root, "workspace");
mkdirSync(state);
mkdirSync(workspaceDir);
const key = throwawayKey();
const value = marker();
const target = { name: "dummy", domain: "infra", kind: "typed", copies: [copy("dummy")], recipients: { age: [key.recipient] }, card: false };
writeFileSync(join(root, "targets.yaml"), JSON.stringify({ targets: [target] }));
writeFileSync(join(root, "guard"), "dummy-guard-bearer");
writeFileSync(join(root, "value"), value);

const told = [];
const server = createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    told.push({ authorization: req.headers.authorization, body });
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ request_id: JSON.parse(body).request_id, result: "accepted" }));
  });
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

const path = "/opt/openclaw/local-plugins/seal";
const pluginConfig = {
  targetsFile: join(root, "targets.yaml"),
  guard: { url: "http://127.0.0.1:" + server.address().port + "/seals", tokenFile: join(root, "guard") },
};
writeFileSync(join(state, "openclaw.json"), JSON.stringify({
  plugins: { allow: ["seal"], load: { paths: [path] }, entries: { seal: { enabled: true, config: pluginConfig } } },
}));
Object.assign(process.env, {
  OPENCLAW_STATE_DIR: state,
  OPENCLAW_CONFIG_PATH: join(state, "openclaw.json"),
  OPENCLAW_NO_AUTO_UPDATE: "1",
  DO_NOT_TRACK: "1",
});
const openclaw = (...args) => execFileSync("node", ["/app/openclaw.mjs", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });

const listed = openclaw("plugins", "list", "--json");
const entry = JSON.parse(listed.slice(listed.indexOf("{"))).plugins.find((p) => p.id === "seal");
assert.equal(entry?.status, "loaded", "the product did not load the plugin");
console.log("seal check: the product loads the plugin");

openclaw("secrets", "store", "set", "SEAL_DUMMY", "--value-file", join(root, "value"));

// Outside a gateway nothing maps the SDK of the product for the plugin.
registerHooks({
  resolve(specifier, context, next) {
    const sdk = /^openclaw\/plugin-sdk\/([a-z-]+)$/.exec(specifier);
    return next(sdk ? "file:///app/dist/plugin-sdk/" + sdk[1] + ".js" : specifier, context);
  },
});
const { makePlugin } = await import(path + "/index.js");
const seen = [];
const removed = [];
let factory;
const log = (line) => seen.push(String(line));
makePlugin({ remove: async (name) => removed.push(name) }).register({
  pluginConfig,
  logger: { info: log, warn: log, error: log },
  registerTool: (made) => (factory = made),
  on: () => {},
});
const tool = factory({ agentId: "infra", sessionId: "check", workspaceDir, config: {} });
const { details, content } = await tool.execute("call-1", { action: "seal", target: "dummy", entry: "SEAL_DUMMY" });
seen.push(JSON.stringify({ details, content }), JSON.stringify(told));
assert.equal(details.result, "sealed");
assert.deepEqual(removed, ["SEAL_DUMMY"]);
assert.equal(told.length, 1);
assert.equal(told[0].authorization, "Bearer dummy-guard-bearer");
const file = join(workspaceDir, "seal-outbox", details.request_id, details.files[0].path);
assert.equal(Buffer.from(openDummy(file, key.identity).data.value, "base64").toString("utf8"), value);
await assert.rejects(tool.execute("call-2", { action: "seal", target: "dummy", entry: "SEAL_OTHER" }), (error) => {
  seen.push(String(error.stack));
  return /wrong-entry/.test(error.message);
});
assert.equal(removed.length, 1);
const all = seen.join("\n");
assert.ok(!all.includes(value) && !all.includes(Buffer.from(value).toString("base64")) && !all.includes("ENC["));
console.log("seal check: ok");
process.exit(0);
