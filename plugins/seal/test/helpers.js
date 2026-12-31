import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makePlugin } from "../index.js";
import { copy } from "./age.js";

export function target(recipient, over = {}) {
  return {
    name: "dummy-typed",
    domain: "infra",
    kind: "typed",
    copies: [copy("dummy-one"), copy("dummy-two")],
    recipients: { age: [recipient] },
    card: false,
    ...over,
  };
}

export const made = (recipient, over = {}) =>
  target(recipient, {
    name: "dummy-made",
    kind: "made",
    length: 48,
    alphabet: "abcdefghijklmnopqrstuvwxyz0123456789",
    copies: [copy("made-one"), copy("made-two")],
    ...over,
  });

// A database login: a fixed username, one made password, and two copies with
// recipients of their own.
export const login = (first, second, over = {}) =>
  made(first, {
    name: "dummy-login",
    username: "dummy_user",
    copies: [["login-one", first], ["login-two", second]].map(([name, recipient]) =>
      ({ ...copy(name), key: "password", recipients: { age: [recipient] } })),
    recipients: undefined,
    ...over,
  });

// The plugin on a fake product: the hook, then the tool, as the product runs
// one call. seen holds each text that leaves the plugin.
export function harness({ targets, deps = {}, config = {}, ctx = {} }) {
  const root = mkdtempSync(join(tmpdir(), "seal-test-"));
  const workspaceDir = mkdtempSync(join(root, "workspace-"));
  writeFileSync(join(root, "targets.yaml"), typeof targets === "string" ? targets : JSON.stringify({ targets }));
  writeFileSync(join(root, "guard"), "dummy-guard-bearer\n");
  const h = { root, workspaceDir, seen: [], logs: [], removed: [], told: [], tools: [], hooks: [], next: 0 };
  const log = (line) => {
    h.logs.push(String(line));
    h.seen.push(String(line));
  };
  const api = {
    pluginConfig: {
      targetsFile: join(root, "targets.yaml"),
      guard: { url: "http://guard.invalid/seals", tokenFile: join(root, "guard") },
      ...config,
    },
    logger: { info: log, warn: log, error: log },
    registerTool: (factory, opts) => h.tools.push({ factory, opts }),
    on: (name, handler) => h.hooks.push({ name, handler }),
  };
  makePlugin({
    resolve: async () => "unset",
    remove: async (entry) => h.removed.push(entry),
    tell: async (_guard, body) => h.told.push(body),
    ...deps,
  }).register(api);
  const context = { agentId: "infra", sessionId: "session-1", workspaceDir, config: {}, ...ctx };
  const tool = h.tools[0].factory(context);
  h.ask = async (params, callId) => {
    const answer = await h.hooks[0].handler({ toolName: "seal", params, toolCallId: callId }, context);
    if (answer?.requireApproval) h.seen.push(answer.requireApproval.title, answer.requireApproval.description);
    return answer;
  };
  h.run = async (params, callId, signal) => {
    try {
      const result = await tool.execute(callId, params, signal);
      h.seen.push(JSON.stringify(result));
      return { result: result.details, text: result.content[0].text };
    } catch (error) {
      h.seen.push(String(error), String(error.stack), JSON.stringify(error), String(error.cause ?? ""));
      return { error: error.message };
    }
  };
  h.call = async (params, decision) => {
    h.next += 1;
    const callId = "call-" + h.next;
    const answer = await h.ask(params, callId);
    if (answer?.requireApproval) {
      if (decision) answer.requireApproval.onResolution(decision);
      if (decision !== "allow-once") return { blocked: true, answer };
    }
    return { answer, ...(await h.run(answer?.params ?? params, callId)) };
  };
  h.records = () => h.logs.filter((l) => l.startsWith("{")).map((l) => JSON.parse(l));
  h.outbox = () => {
    try {
      return readdirSync(join(workspaceDir, "seal-outbox"));
    } catch {
      return [];
    }
  };
  h.file = (requestId, path) => join(workspaceDir, "seal-outbox", requestId, path);
  return h;
}
