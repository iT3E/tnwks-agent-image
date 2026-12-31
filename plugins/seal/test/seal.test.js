import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import plugin from "../index.js";
import { GUARD_REASONS, entryNameOf, manifestOf, parseConfig, parseTargets } from "../lib.js";
import { guardBody, tellGuard } from "../handoff.js";
import { runSops, sopsArgs } from "../sops.js";
import { copy, marker, openDummy, throwawayKey } from "./age.js";
import { harness, login, made, target } from "./helpers.js";

const read = (name) => JSON.parse(readFileSync(new URL("../" + name, import.meta.url), "utf8"));
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const valueOf = (file, identity) => Buffer.from(openDummy(file, identity).data.value, "base64").toString("utf8");
const RECORD_FIELDS = [
  "action", "agent", "args_sha256", "card_id", "event", "request_id", "result", "session", "target",
];

const KMS_KEY = "arn:aws:kms:eu-west-1:" + "0".repeat(12) + ":key/mrk-dummy";
const KMS_ROLE = "arn:aws:iam::" + "0".repeat(12) + ":role/dummy-decrypt";

// No text that left the plugin holds the value, its base64 or a ciphertext.
function nothingLeaks(h, ...values) {
  const all = h.seen.join("\n");
  for (const value of values) {
    assert.ok(!all.includes(value), "a value left the plugin");
    assert.ok(!all.includes(Buffer.from(value).toString("base64")), "a value left the plugin as base64");
  }
  assert.ok(!/ENC\[|BEGIN AGE/.test(all), "a ciphertext left the plugin");
}

test("the manifest, the package, the lock file and the plugin agree", () => {
  const manifest = read("openclaw.plugin.json");
  assert.equal(manifest.id, plugin.id);
  assert.deepEqual(manifest.contracts.tools, ["seal"]);
  assert.equal(manifest.toolMetadata.seal.optional, true);
  assert.deepEqual(manifest.configSchema, plugin.configSchema);
  const pkg = read("package.json");
  assert.deepEqual(pkg.openclaw.extensions, ["./index.js"]);
  assert.deepEqual(read("package-lock.json").packages[""].dependencies, pkg.dependencies);
});

test("the tool is optional and holds the workspace only for its call", () => {
  const h = harness({ targets: [] });
  assert.deepEqual(h.tools[0].opts, { name: "seal", optional: true, workspaceAccess: "execute" });
  assert.deepEqual(h.hooks.map((x) => x.name), ["before_tool_call"]);
});

test("a seal writes each copy, tells the guard, deletes the entry and returns metadata only", async () => {
  const key = throwawayKey();
  const value = marker() + " $" + "{X} \u00e9\n";
  const order = [];
  const h = harness({
    targets: [target(key.recipient)],
    deps: {
      resolve: async (entry) => (order.push("resolve " + entry), value),
      tell: async (_guard, body) => order.push("tell " + body.target),
      remove: async (entry) => order.push("delete " + entry),
    },
  });
  const { result, text } = await h.call({ action: "seal", target: "dummy-typed", entry: "SEAL_DUMMY_TYPED" });
  assert.deepEqual(order, ["resolve SEAL_DUMMY_TYPED", "tell dummy-typed", "delete SEAL_DUMMY_TYPED"]);
  assert.deepEqual(Object.keys(result).sort(), ["files", "request_id", "result"]);
  assert.deepEqual(JSON.parse(text), result);
  assert.equal(result.result, "sealed");
  assert.equal(result.files.length, 2);
  for (const file of result.files) {
    assert.deepEqual(Object.keys(file).sort(), ["path", "sha256"]);
    const full = h.file(result.request_id, file.path);
    assert.equal(hash(readFileSync(full)), file.sha256);
    assert.equal(valueOf(full, key.identity), value);
  }
  const records = h.records();
  assert.equal(records.length, 1);
  assert.deepEqual(Object.keys(records[0]).sort(), RECORD_FIELDS);
  assert.equal(records[0].request_id, result.request_id);
  assert.deepEqual(
    [records[0].agent, records[0].session, records[0].action, records[0].target, records[0].result],
    ["infra", "session-1", "seal", "dummy-typed", "sealed"],
  );
  assert.match(records[0].args_sha256, /^[0-9a-f]{64}$/);
  nothingLeaks(h, value, value.trim());
});

test("a rotation gives every copy the same new value, with no card", async () => {
  const key = throwawayKey();
  const h = harness({ targets: [made(key.recipient)] });
  const first = await h.call({ action: "rotate", target: "dummy-made" });
  const second = await h.call({ action: "rotate", target: "dummy-made" });
  const values = [first, second].map(({ result }) =>
    result.files.map((f) => valueOf(h.file(result.request_id, f.path), key.identity)));
  assert.equal(values[0][0], values[0][1]);
  assert.equal(values[1][0], values[1][1]);
  assert.notEqual(values[0][0], values[1][0]);
  assert.match(values[0][0], /^[a-z0-9]{48}$/);
  assert.deepEqual(h.removed, []);
  nothingLeaks(h, values[0][0], values[1][0]);
});

const loginOf = (file, identity) => {
  const { data, ...rest } = openDummy(file, identity);
  const text = Object.fromEntries(Object.entries(data).map(([k, v]) => [k, Buffer.from(v, "base64").toString("utf8")]));
  return { ...rest, data: text };
};

test("a login has one password in all copies, and each copy opens for its own recipient only", async () => {
  const keys = [throwawayKey(), throwawayKey()];
  // The real sops, behind a script that writes down its arguments and its
  // environment.
  const h = harness({
    targets: [login(keys[0].recipient, keys[1].recipient)],
    deps: { sops: (o) => runSops({ ...o, sopsPath: join(h.root, "sops") }) },
  });
  const trace = join(h.root, "trace");
  writeFileSync(join(h.root, "sops"),
    "#!/bin/sh\n{ echo \"$@\"; env; } >> " + trace + "\nexec /usr/local/bin/sops \"$@\"\n", { mode: 0o755 });
  const calls = [
    await h.call({ action: "create", target: "dummy-login" }, "allow-once"),
    await h.call({ action: "rotate", target: "dummy-login" }),
  ];
  const passwords = calls.map(({ result }) => {
    assert.deepEqual(result.files.map((f) => f.path), login("", "").copies.map((c) => c.path));
    const files = result.files.map((f) => h.file(result.request_id, f.path));
    const found = files.map((file, i) => {
      assert.throws(() => openDummy(file, keys[1 - i].identity), "the key of the other copy opens this one");
      assert.equal(hash(readFileSync(file)), result.files[i].sha256);
      return loginOf(file, keys[i].identity);
    });
    const { password } = found[0].data;
    assert.match(password, /^[a-z0-9]{48}$/);
    for (const [i, name] of ["login-one", "login-two"].entries()) {
      assert.deepEqual(found[i], {
        apiVersion: "v1", kind: "Secret", metadata: { name, namespace: "example" },
        type: "kubernetes.io/basic-auth", data: { username: "dummy_user", password },
      });
    }
    for (const text of [...files, trace].map((file) => readFileSync(file, "utf8"))) {
      assert.ok(!text.includes(password) && !text.includes(Buffer.from(password).toString("base64")));
    }
    return password;
  });
  assert.equal(readFileSync(trace, "utf8").match(/^encrypt /gm).length, 4);
  assert.notEqual(passwords[0], passwords[1]);
  assert.deepEqual(h.told.map((b) => [b.action, b.files.length]), [["create", 2], ["rotate", 2]]);
  nothingLeaks(h, ...passwords);
});

test("one bad copy of a login leaves no file of any copy", async () => {
  const keys = [throwawayKey(), throwawayKey()];
  const second = (o) => o.path.includes("login-two");
  const edit = (from, to) => async (o) => {
    const sealed = (await runSops(o)).toString();
    if (!second(o)) return Buffer.from(sealed);
    assert.notEqual(sealed.replace(from, to), sealed, "the edit changes nothing");
    return Buffer.from(sealed.replace(from, to));
  };
  const wrong = (recipients) => (o) => runSops(second(o) ? { ...o, recipients } : o);
  for (const [sops, code] of [
    // The recipient of the first copy, both of them, and no usable one.
    [wrong({ age: [keys[0].recipient], kms: [] }), /bad-sealed-file/],
    [wrong({ age: keys.map((k) => k.recipient), kms: [] }), /bad-sealed-file/],
    [wrong({ age: ["age1none"], kms: [] }), /sops-failed/],
    [edit(/username: ENC\[[^\n]*/, "username: dummy_user"), /bad-sealed-file/],
    [edit(/password: ENC\[[^\n]*/, "password: plain"), /bad-sealed-file/],
    [edit(/ *username: [^\n]*\n/, ""), /bad-sealed-file/],
    [edit("type: kubernetes.io/basic-auth", "type: Opaque"), /bad-sealed-file/],
    [edit("type: kubernetes.io/basic-auth\n", ""), /bad-sealed-file/],
  ]) {
    for (const action of ["create", "rotate"]) {
      let made = 0;
      const h = harness({
        targets: [login(keys[0].recipient, keys[1].recipient)],
        deps: { sops: (o) => ((made += 1), sops(o)) },
      });
      const { error } = await h.call({ action, target: "dummy-login" }, "allow-once");
      assert.match(error, code);
      assert.equal(made, 2, "the first copy was good");
      assert.deepEqual([h.outbox(), h.told], [[], []]);
      nothingLeaks(h);
    }
  }
  // The second file can not be written, because its folder is the first file.
  const [one, two] = login(keys[0].recipient, keys[1].recipient).copies;
  const h = harness({ targets: [login("", "", { copies: [one, { ...two, path: one.path + "/two.sops.yaml" }] })] });
  assert.match((await h.call({ action: "rotate", target: "dummy-login" })).error, /outbox-failed/);
  assert.deepEqual([h.outbox(), h.told], [[], []]);
  // A KMS key at one copy only still needs the session.
  const kms = { ...two, recipients: { ...two.recipients, kms: [KMS_KEY + "+" + KMS_ROLE] } };
  const k = harness({ targets: [login("", "", { copies: [one, kms] })] });
  assert.match((await k.call({ action: "rotate", target: "dummy-login" })).error, /kms-session-missing/);
  assert.deepEqual([k.outbox(), k.told], [[], []]);
});

test("a target with no username keeps its form", () => {
  assert.equal(manifestOf(copy("dummy-one"), "x"),
    'apiVersion: v1\nkind: Secret\nmetadata:\n    name: "dummy-one"\n    namespace: "example"\ndata:\n    "value": "eA=="\n');
});

test("an unknown field fails, and its content is in no text", async () => {
  const value = marker();
  const h = harness({ targets: [target(throwawayKey().recipient)] });
  const base = { action: "seal", target: "dummy-typed", entry: "SEAL_DUMMY_TYPED" };
  for (const params of [{ ...base, value }, { ...base, [value]: 1 }, { ...base, recipients: [value] }]) {
    assert.match((await h.call(params)).error, /unknown-field/);
  }
  const change = { kind: "delete", paths: [".sops.yaml"], digest: "0".repeat(64), note: value };
  assert.match((await h.call({ action: "card", target: "dummy-typed", change })).error, /unknown-field/);
  assert.equal(h.records().length, 4);
  assert.ok(h.records().every((r) => r.result === "failed:unknown-field" && r.target === null));
  assert.deepEqual(h.outbox(), []);
  nothingLeaks(h, value);
});

test("an unknown target fails, and so does an argument that does not fit", async () => {
  const h = harness({ targets: [target(throwawayKey().recipient), made(throwawayKey().recipient)] });
  assert.match((await h.call({ action: "seal", target: "no-such", entry: "SEAL_DUMMY_TYPED" })).error, /unknown-target/);
  const cases = [
    [{}, /bad-arguments/],
    [{ action: "decrypt", target: "dummy-typed" }, /bad-arguments/],
    [{ action: "seal", target: "Dummy_Typed", entry: "SEAL_DUMMY_TYPED" }, /bad-arguments/],
    [{ action: "seal", target: "dummy-typed", entry: "lower" }, /bad-arguments/],
    [{ action: "rotate", target: "dummy-made", entry: "SEAL_DUMMY_TYPED" }, /bad-arguments/],
    [{ action: "card", target: "dummy-made" }, /bad-arguments/],
    [{ action: "seal", target: "dummy-typed" }, /wrong-action/],
    [{ action: "seal", target: "dummy-made", entry: "SEAL_DUMMY_TYPED" }, /wrong-action/],
    [{ action: "rotate", target: "dummy-typed" }, /wrong-action/],
    [{ action: "create", target: "dummy-typed" }, /wrong-action/],
    [{ action: "create", target: "dummy-made", entry: "SEAL_DUMMY_TYPED" }, /wrong-action/],
  ];
  for (const [params, expected] of cases) assert.match((await h.call(params)).error, expected);
  assert.deepEqual(h.outbox(), []);
  assert.deepEqual(h.told, []);
});

test("an entry of another name is neither resolved nor deleted", async () => {
  const key = throwawayKey();
  const touched = [];
  const h = harness({
    targets: [
      target(key.recipient),
      target(key.recipient, { name: "dummy-other", copies: [{ ...target(key.recipient).copies[0], path: "kubernetes/a/o.sops.yaml" }] }),
    ],
    deps: {
      resolve: async (entry) => (touched.push("resolve " + entry), marker()),
      remove: async (entry) => touched.push("delete " + entry),
    },
  });
  // Another secret, the entry of another target, and near misses.
  const wrong = ["LITELLM_API_KEY", "SEAL_DUMMY_OTHER", "DUMMY_TYPED", "SEAL_DUMMY_TYPED_", "SEAL_DUMMYTYPED", "SEAL_"];
  for (const entry of wrong) {
    for (const action of ["seal", "create"]) {
      const { error, answer } = await h.call({ action, target: "dummy-typed", entry }, "allow-once");
      assert.match(error, /wrong-entry/);
      assert.equal(answer, undefined, "no card opens for a wrong entry");
    }
  }
  assert.deepEqual([touched, h.told, h.outbox()], [[], [], []]);
  assert.ok(h.records().every((r) => r.result === "failed:wrong-entry"));
  await h.call({ action: "seal", target: "dummy-typed", entry: "SEAL_DUMMY_TYPED" });
  assert.deepEqual(touched, ["resolve SEAL_DUMMY_TYPED", "delete SEAL_DUMMY_TYPED"]);
});

test("two targets never share an entry", () => {
  const { recipient } = throwawayKey();
  assert.equal(entryNameOf("a-b2-c"), "SEAL_A_B2_C");
  const named = (name, path) => target(recipient, { name, copies: [{ ...target(recipient).copies[0], path }] });
  const list = (...names) => JSON.stringify({ targets: names.map((n, i) => named(n, "kubernetes/a/" + i + ".sops.yaml")) });
  assert.equal(parseTargets(list("a-b", "ab", "a-b-c")).length, 3);
  // Only names that the name rule refuses can map to the entry of another one.
  for (const pair of [["a-b", "a-b"], ["a-b", "a_b"], ["a-b", "A-b"]]) {
    assert.throws(() => parseTargets(list(...pair)), { code: "bad-target-list" });
  }
});

test("wrong recipients fail: a file for another key never leaves the plugin", async () => {
  const [right, wrong] = [throwawayKey(), throwawayKey()];
  const value = marker();
  const swaps = [
    () => ({ age: [wrong.recipient], kms: [] }),
    (r) => ({ age: [...r.age, wrong.recipient], kms: [] }),
  ];
  for (const swap of swaps) {
    const h = harness({
      targets: [target(right.recipient)],
      deps: { resolve: async () => value, sops: (o) => runSops({ ...o, recipients: swap(o.recipients) }) },
    });
    const { error } = await h.call({ action: "seal", target: "dummy-typed", entry: "SEAL_DUMMY_TYPED" });
    assert.match(error, /bad-sealed-file/);
    assert.deepEqual([h.outbox(), h.told, h.removed], [[], [], []]);
    nothingLeaks(h, value);
  }
  // A missing recipient fails too, and a second key does not open a good file.
  const both = harness({
    targets: [target(right.recipient, { recipients: { age: [right.recipient, wrong.recipient] } })],
    deps: { resolve: async () => value, sops: (o) => runSops({ ...o, recipients: { age: [right.recipient], kms: [] } }) },
  });
  assert.match((await both.call({ action: "seal", target: "dummy-typed", entry: "SEAL_DUMMY_TYPED" })).error, /bad-sealed-file/);
  const good = harness({ targets: [target(right.recipient)], deps: { resolve: async () => value } });
  const { result } = await good.call({ action: "seal", target: "dummy-typed", entry: "SEAL_DUMMY_TYPED" });
  assert.throws(() => openDummy(good.file(result.request_id, result.files[0].path), wrong.identity));
});

test("a file with plain text, another Secret or another rule is dropped", async () => {
  const key = throwawayKey();
  const value = marker();
  const edits = [
    (s) => s.replace("apiVersion: v1", "apiVersion: v1\nnote: " + value),
    (s) => s.replace("name: dummy-one", "name: other"),
    (s) => s.replace(/value: ENC\[[^\n]*/, "value: plain"),
    (s) => s.replace("encrypted_regex: ^(data|stringData)$", "encrypted_regex: ^(none)$"),
  ];
  for (const edit of edits) {
    const h = harness({
      targets: [target(key.recipient)],
      deps: { resolve: async () => value, sops: async (o) => Buffer.from(edit((await runSops(o)).toString())) },
    });
    const { error } = await h.call({ action: "seal", target: "dummy-typed", entry: "SEAL_DUMMY_TYPED" });
    assert.match(error, /bad-sealed-file/);
    assert.deepEqual(h.outbox(), []);
    nothingLeaks(h, value);
  }
});

test("a fault of the store, sops, the guard or the delete shows a code only", async () => {
  const key = throwawayKey();
  const value = marker();
  const call = { action: "seal", target: "dummy-typed", entry: "SEAL_DUMMY_TYPED" };
  const boom = async () => {
    throw new Error("fault with " + value, { cause: value });
  };
  const run = async (deps) => {
    const h = harness({ targets: [target(key.recipient)], deps: { resolve: async () => value, ...deps } });
    const out = await h.call(call);
    nothingLeaks(h, value);
    return { h, out };
  };
  for (const [deps, code] of [
    [{ resolve: boom }, /internal/],
    [{ resolve: async () => undefined }, /no-value/],
    [{ resolve: async () => "" }, /no-value/],
    [{ sops: boom }, /internal/],
    [{ sops: (o) => runSops({ ...o, recipients: { age: ["age1" + value], kms: [] } }) }, /sops-failed/],
    [{ sops: (o) => runSops({ ...o, sopsPath: "/nonexistent/sops" }) }, /sops-failed/],
    [{ tell: boom }, /internal/],
  ]) {
    const { h, out } = await run(deps);
    assert.match(out.error, code);
    assert.deepEqual([h.outbox(), h.removed], [[], []]);
    assert.equal(h.records().length, 1);
  }
  const kept = await run({ remove: boom });
  assert.equal(kept.out.result.result, "sealed-entry-kept");
  assert.equal(kept.h.outbox().length, 1);
});

test("each refusal or fault of the write guard clears the outbox and keeps the entry", async () => {
  const key = throwawayKey();
  const value = marker();
  const refuse = (reason) => (id) => ({ status: 403, json: async () => ({ request_id: id, result: "refused", reason }) });
  const cases = [
    ...GUARD_REASONS.map((reason) => [refuse(reason), new RegExp("^seal: guard-refused-" + reason + ":")]),
    [refuse(value), /^seal: guard-failed:/],
    [refuse(["path-on-main"]), /^seal: guard-failed:/],
    [() => ({ status: 403, json: async () => ({ request_id: "other", result: "refused", reason: "bad-request" }) }), /^seal: guard-failed:/],
    [(id) => ({ status: 403, json: async () => ({ request_id: id, result: "accepted" }) }), /^seal: guard-failed:/],
    [() => ({ status: 502, json: async () => JSON.parse("<html>" + value) }), /^seal: guard-failed:/],
    [() => Promise.reject(new Error("connect " + value)), /^seal: guard-failed:/],
  ];
  for (const [answer, expected] of cases) {
    let calls = 0;
    const h = harness({
      targets: [target(key.recipient)],
      deps: {
        resolve: async () => value,
        tell: (guard, body) => tellGuard(guard, body, async () => ((calls += 1), answer(body.request_id))),
      },
    });
    const { error } = await h.call({ action: "seal", target: "dummy-typed", entry: "SEAL_DUMMY_TYPED" });
    assert.match(error, expected);
    assert.equal(calls, 1);
    assert.deepEqual([h.outbox(), h.removed], [[], []]);
    assert.match(h.records()[0].result, /^failed:guard-/);
    nothingLeaks(h, value);
  }
  // The table of HANDOFF.md and the code name the same reasons.
  const doc = readFileSync(new URL("../HANDOFF.md", import.meta.url), "utf8");
  const table = doc.slice(doc.indexOf("| Reason |")).split("\n\n")[0].split("\n").slice(2);
  assert.deepEqual(table.map((row) => row.split("|")[1].trim()), GUARD_REASONS);
});

test("a KMS recipient with no session fails before the value is read", async () => {
  const key = throwawayKey();
  let reads = 0;
  const h = harness({
    targets: [target(key.recipient, { recipients: { age: [key.recipient], kms: [KMS_KEY + "+" + KMS_ROLE] } })],
    deps: { resolve: async () => ((reads += 1), marker()) },
  });
  const { error } = await h.call({ action: "seal", target: "dummy-typed", entry: "SEAL_DUMMY_TYPED" });
  assert.match(error, /kms-session-missing/);
  assert.equal(reads, 0);
  assert.deepEqual(h.outbox(), []);
});

// KMS itself is not tested: no role and no key exist for it. sops seals to the
// age key alone, and the test adds the entry that sops would write for the key.
const withKmsEntry = (bytes, over = "") =>
  Buffer.from(bytes.toString("utf8").replace(/^sops:\n/m,
    "sops:\n    kms:\n        - arn: " + KMS_KEY + over +
    "\n          created_at: \"2026-01-01T00:00:00Z\"\n          enc: ZHVtbXk=\n          aws_profile: \"\"\n"));
const ageOnly = (o) => runSops({ ...o, recipients: { age: o.recipients.age, kms: [] } });

test("sops gets the KMS key and never the role of a decrypt", () => {
  const args = sopsArgs("p", { age: ["a"], kms: [{ arn: KMS_KEY, role: KMS_ROLE }] });
  assert.deepEqual(args.slice(-2), ["--kms", KMS_KEY]);
  assert.ok(!args.join(" ").includes("role/"));
});

test("the plugin names the role on the KMS entry, and the MAC of sops still holds", async () => {
  const key = throwawayKey();
  const value = marker();
  const h = harness({
    targets: [target(key.recipient, { recipients: { age: [key.recipient], kms: [KMS_KEY + "+" + KMS_ROLE] } })],
    config: { kms: { credentialsFile: "/nonexistent" } },
    deps: { resolve: async () => value, sops: async (o) => withKmsEntry(await ageOnly(o)) },
  });
  const { result } = await h.call({ action: "seal", target: "dummy-typed", entry: "SEAL_DUMMY_TYPED" });
  assert.equal(result.result, "sealed");
  const full = h.file(result.request_id, result.files[0].path);
  const source = readFileSync(full, "utf8");
  assert.ok(source.includes("        - arn: " + KMS_KEY + "\n          role: " + KMS_ROLE + "\n"));
  assert.equal(hash(source), result.files[0].sha256);
  // sops checks the MAC on each decrypt. It holds with the entry and its role,
  // and with another role.
  assert.equal(valueOf(full, key.identity), value);
  const other = join(h.root, "other.yaml");
  writeFileSync(other, source.replace(KMS_ROLE, KMS_ROLE + "-other"));
  assert.equal(valueOf(other, key.identity), value);
  // The control: a change of one plain value of the file breaks the MAC.
  writeFileSync(other, source.replace("namespace: example", "namespace: changed"));
  assert.throws(() => openDummy(other, key.identity));
});

test("a KMS entry with no role, another role, another key or no entry is dropped", async () => {
  const key = throwawayKey();
  const sealers = [
    async (o) => ageOnly(o),
    async (o) => withKmsEntry(await ageOnly(o), "\n          role: " + KMS_ROLE + "-other"),
    async (o) => withKmsEntry(await ageOnly(o), "0"),
    async (o) => withKmsEntry(withKmsEntry(await ageOnly(o)), "0"),
  ];
  for (const sops of sealers) {
    const h = harness({
      targets: [target(key.recipient, { recipients: { age: [key.recipient], kms: [KMS_KEY + "+" + KMS_ROLE] } })],
      config: { kms: { credentialsFile: "/nonexistent" } },
      deps: { resolve: async () => marker(), sops },
    });
    const { error } = await h.call({ action: "seal", target: "dummy-typed", entry: "SEAL_DUMMY_TYPED" });
    assert.match(error, /bad-sealed-file/);
    assert.deepEqual([h.outbox(), h.told, h.removed], [[], [], []]);
  }
});

test("create, another domain, card: true and a staged diff wait for a card", async () => {
  const key = throwawayKey();
  const targets = [
    target(key.recipient),
    made(key.recipient, { name: "other-domain", domain: "example", copies: [target(key.recipient).copies[0]].map((c) => ({ ...c, path: "kubernetes/a/b.sops.yaml" })) }),
    made(key.recipient, { name: "always-card", card: true, copies: [{ ...target(key.recipient).copies[0], path: "kubernetes/a/c.sops.yaml" }] }),
  ];
  const change = { kind: "recipients", paths: [".sops.yaml", "kubernetes/a/b.sops.yaml"], digest: "a".repeat(64) };
  const calls = [
    { action: "create", target: "dummy-typed", entry: "SEAL_DUMMY_TYPED" },
    { action: "rotate", target: "other-domain" },
    { action: "rotate", target: "always-card" },
    { action: "card", target: "dummy-typed", change },
  ];
  const value = marker();
  const h = harness({ targets, deps: { resolve: async () => value } });
  for (const params of calls) {
    const { answer, result } = await h.call(params, "allow-once");
    const card = answer.requireApproval;
    assert.deepEqual(card.allowedDecisions, ["allow-once", "deny"]);
    assert.ok(card.description.includes("target: " + params.target) && card.description.includes("domain: "));
    assert.equal(result.result, params.action === "card" ? "approved" : "sealed");
  }
  const last = (await h.ask(calls[3], "call-x")).requireApproval.description;
  for (const path of change.paths) assert.ok(last.includes("path: " + path));
  assert.ok(last.includes(change.digest));
  assert.equal(h.told.length, 3);
  const other = { ...change, paths: ["kubernetes/not/listed.sops.yaml"] };
  assert.match((await h.call({ action: "card", target: "dummy-typed", change: other })).error, /bad-path/);
  nothingLeaks(h, value);
});

test("a card holds for its own call and its exact arguments, once", async () => {
  const key = throwawayKey();
  const h = harness({ targets: [made(key.recipient, { card: true })] });
  const params = { action: "rotate", target: "dummy-made" };
  assert.match((await h.run(params, "call-a")).error, /no-card/);
  (await h.ask(params, "call-b")).requireApproval.onResolution("allow-once");
  assert.match((await h.run(params, "call-c")).error, /no-card/);
  assert.match((await h.run({ action: "create", target: "dummy-made" }, "call-b")).error, /no-card/);
  assert.match((await h.run(params, "call-b")).error, /no-card/);
  (await h.ask(params, "call-d")).requireApproval.onResolution("allow-once");
  writeFileSync(join(h.root, "targets.yaml"), JSON.stringify({ targets: [made(throwawayKey().recipient, { card: true })] }));
  assert.match((await h.run(params, "call-d")).error, /no-card/);
  assert.deepEqual(h.outbox(), []);
});

test("a call that needed a card has an approval ID in the record and at the guard", async () => {
  const key = throwawayKey();
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  const copies = (n) => [{ ...target(key.recipient).copies[0], path: "kubernetes/a/" + n + ".sops.yaml" }];
  const h = harness({
    targets: [
      made(key.recipient),
      made(key.recipient, { name: "other-domain", domain: "example", copies: copies("b") }),
      made(key.recipient, { name: "always-card", card: true, copies: copies("c") }),
    ],
  });
  const change = { kind: "policy", paths: [".sops.yaml"], digest: "a".repeat(64) };
  const calls = [
    { action: "create", target: "dummy-made" },
    { action: "rotate", target: "other-domain" },
    { action: "rotate", target: "always-card" },
    { action: "card", target: "dummy-made", change },
  ];
  for (const params of calls) await h.call(params, "allow-once");
  const ids = h.records().map((r) => r.card_id);
  assert.equal(new Set(ids).size, 4);
  for (const r of h.records()) {
    assert.match(r.card_id, UUID);
    assert.notEqual(r.card_id, r.request_id);
  }
  assert.deepEqual(h.told.map((b) => b.card_id), ids.slice(0, 3));
  // No card needed: null on both sides.
  await h.call({ action: "rotate", target: "dummy-made" });
  assert.equal(h.records().at(-1).card_id, null);
  assert.equal(h.told.at(-1).card_id, null);
  // A card needed and not approved: the guard hears nothing.
  await h.call({ action: "rotate", target: "always-card" }, "deny");
  await h.run({ action: "rotate", target: "always-card" }, "call-without-card");
  assert.equal(h.told.length, 4);
  assert.ok(h.told.every((b) => b.card_id !== null || (b.action === "rotate" && b.target === "dummy-made")));
});

test("a card that is denied, times out or does not fit gives no file", async () => {
  const key = throwawayKey();
  const h = harness({ targets: [made(key.recipient, { card: true })] });
  const params = { action: "rotate", target: "dummy-made" };
  for (const decision of ["deny", "timeout", "cancelled", "allow-always"]) {
    assert.equal((await h.call(params, decision)).blocked, true);
  }
  assert.deepEqual(h.records().map((r) => r.result), ["denied", "timed-out", "cancelled", "denied"]);
  assert.equal((await h.ask(params, undefined)).block, true);
  const paths = Array.from({ length: 8 }, (_, i) => "kubernetes/" + "x".repeat(80) + "/" + i + ".sops.yaml");
  const long = made(key.recipient, { card: true, copies: paths.map((path) => ({ ...target(key.recipient).copies[0], path })) });
  const l = harness({ targets: [long] });
  assert.match((await l.call(params)).error, /card-too-long/);
  assert.deepEqual([h.outbox(), l.outbox()], [[], []]);
});

test("the outbox is a real folder of the workspace", async () => {
  const h = harness({ targets: [made(throwawayKey().recipient)] });
  const elsewhere = join(h.root, "elsewhere");
  mkdirSync(elsewhere);
  symlinkSync(elsewhere, join(h.workspaceDir, "seal-outbox"));
  assert.match((await h.call({ action: "rotate", target: "dummy-made" })).error, /outbox-failed/);
  assert.deepEqual(readdirSync(elsewhere), []);
  const none = harness({ targets: [made(throwawayKey().recipient)], ctx: { workspaceDir: undefined } });
  assert.match((await none.call({ action: "rotate", target: "dummy-made" })).error, /no-workspace/);
});

test("the target list is closed", () => {
  const { recipient } = throwawayKey();
  const good = target(recipient);
  const list = (...targets) => JSON.stringify({ targets });
  assert.equal(parseTargets(list(good, made(recipient))).length, 2);
  const yaml = "targets:\n  - {name: a, domain: infra, kind: typed, card: false, recipients: {age: [" + recipient +
    "]}, copies: [{path: kubernetes/a/a.sops.yaml, secret: a, namespace: a, key: a}]}\n";
  assert.equal(parseTargets(yaml)[0].name, "a");
  const bad = [
    { ...good, owner: "x" },
    { ...good, card: undefined },
    { ...good, length: 40 },
    { ...good, recipients: { age: [] } },
    { ...good, recipients: { age: ["age1short"] } },
    { ...good, recipients: { age: [recipient], kms: ["arn:aws:s3:::x"] } },
    { ...good, recipients: { age: [recipient], kms: [KMS_KEY] } },
    { ...good, recipients: { age: [recipient], kms: [KMS_KEY + "+" + KMS_ROLE, KMS_KEY + "+" + KMS_ROLE + "-b"] } },
    { ...good, recipients: { age: [recipient], pgp: ["x"] } },
    { ...good, copies: [] },
    { ...good, copies: [{ ...good.copies[0], path: "kubernetes/../x.sops.yaml" }] },
    { ...good, copies: [{ ...good.copies[0], path: "/kubernetes/x.sops.yaml" }] },
    { ...good, copies: [{ ...good.copies[0], path: "kubernetes/x.yaml" }] },
    { ...good, copies: [good.copies[0], good.copies[0]] },
    made(recipient, { length: 8 }),
    made(recipient, { alphabet: "aab" }),
    // A username goes with a made password, and with nothing else.
    { ...good, username: "dummy_user" },
    made(recipient, { username: "dummy_user" }),
    ...["", "Dummy", "a b", "a:b", "1a", "$" + "{A}", "a".repeat(64), 7, null].map((username) => login(recipient, recipient, { username })),
    // The recipients are at the target or at each copy: not at both, not at
    // some of the copies, and not at none.
    login(recipient, recipient, { recipients: { age: [recipient] } }),
    login(recipient, recipient, { recipients: null }),
    login(recipient, recipient, { copies: login(recipient, recipient).copies.map((c, i) => (i ? c : { ...c, recipients: undefined })) }),
    login(recipient, recipient, { copies: login(recipient, recipient).copies.map((c) => ({ ...c, recipients: { age: [] } })) }),
    { ...good, recipients: undefined },
  ];
  assert.equal(parseTargets(list(login(recipient, recipient)))[0].username, "dummy_user");
  for (const one of bad) assert.throws(() => parseTargets(list(one)), { code: "bad-target-list" });
  assert.throws(() => parseTargets(list(good, good)), { code: "bad-target-list" });
  assert.throws(() => parseTargets("targets: [&a {}, *a]"), { code: "bad-target-list" });
  assert.throws(() => parseTargets("- ["), { code: "bad-target-list" });
});

test("with no complete config each call fails", async () => {
  const h = harness({ targets: [made(throwawayKey().recipient)], config: { guard: undefined } });
  assert.match((await h.call({ action: "rotate", target: "dummy-made" })).error, /not-configured/);
  const guard = { url: "https://guard.invalid/seals", tokenFile: "/run/guard" };
  assert.ok(parseConfig({ targetsFile: "/a", guard }));
  for (const raw of [undefined, {}, { targetsFile: "a", guard }, { targetsFile: "/a", guard, more: 1 },
    { targetsFile: "/a", guard: { ...guard, url: "file:///x" } }, { targetsFile: "/a", guard, kms: {} }]) {
    assert.equal(parseConfig(raw), null);
  }
});

test("the call to the write guard has the form of HANDOFF.md", async () => {
  const h = harness({ targets: [] });
  const guard = { url: "http://guard.invalid/seals", tokenFile: join(h.root, "guard") };
  const files = [{ path: "kubernetes/a.sops.yaml", digest: "b".repeat(64), bytes: Buffer.from("not sent") }];
  const body = guardBody({ requestId: "r-1", action: "rotate", target: "t", files });
  assert.deepEqual(body, {
    version: 1, request_id: "r-1", action: "rotate", target: "t", card_id: null,
    files: [{ path: "kubernetes/a.sops.yaml", sha256: "b".repeat(64) }],
  });
  const reply = (status, json) => async (url, init) => {
    assert.equal(url, guard.url);
    assert.equal(init.method, "POST");
    assert.equal(init.redirect, "error");
    assert.equal(init.headers.authorization, "Bearer dummy-guard-bearer");
    assert.deepEqual(JSON.parse(init.body), body);
    return { status, json: async () => json };
  };
  await tellGuard(guard, body, reply(200, { request_id: "r-1", result: "accepted" }));
  for (const [status, json] of [[409, {}], [200, {}], [200, { request_id: "r-2", result: "accepted" }], [201, { request_id: "r-1", result: "accepted" }]]) {
    await assert.rejects(tellGuard(guard, body, reply(status, json)), { code: "guard-failed" });
  }
  await assert.rejects(tellGuard({ ...guard, tokenFile: "/nonexistent" }, body, reply(200, {})), { code: "guard-failed" });
  assert.ok(existsSync(guard.tokenFile));
});
