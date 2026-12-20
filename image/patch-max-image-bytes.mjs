// Raises the image cap of chat attachments when the pod opts in.
//
// The product caps each image at 6 MiB (MAX_IMAGE_BYTES of media-core),
// whatever agents.defaults.mediaMaxMb says. The gateway advertises
// min(mediaMaxMb, frame budget, 6 MiB) to the Control UI, which refuses a
// bigger photo with "File too large" before it sends anything, and the
// gateway refuses one that comes through anyway
// (src/gateway/chat-attachment-policy.ts and src/gateway/chat-attachments.ts
// of the release). A phone camera photo is often 8 to 12 MB. This step
// changes the definition of the constant: with TNWKS_MAX_IMAGE_MB set to a
// positive number the cap is that many MiB. With the var unset, or not a
// positive number, the product behaves as released. README.md, "The image
// cap of chat attachments".
//
// The bundle can hold the definition in more than one file, so the step
// patches each one and stops the build when it finds none: a product update
// that moves or changes it needs a person to look. It then checks the
// attachment policy of the gateway both ways. The marker file gets the path
// of the policy file, then the paths of the patched files, for the image test.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const DIST = process.argv[2] ?? "/app/dist";
const MARKER = process.argv[3] ?? "/opt/openclaw/max-image-bytes.patched";
const ROOTS = [DIST, path.join(path.dirname(DIST), "node_modules", "@openclaw")];
const ENV = "TNWKS_MAX_IMAGE_MB";
const RELEASED = 6 * 1024 * 1024;
const DEFINITION =
  /\b(const|let|var)(\s+)(MAX_IMAGE_BYTES(?:\$\d+)?)(\s*)=\s*(?:6\s*\*\s*1024\s*\*\s*1024|6291456)(?=\s*[;,\n])/g;
const EXPRESSION =
  "((mb) => Number.isFinite(mb) && mb > 0 ? Math.floor(mb * 1048576) : " +
  RELEASED +
  ")(Number(globalThis.process?.env?." +
  ENV +
  "))";
const POLICY = "resolveChatAttachmentPolicy";

function fail(message) {
  console.error("max-image-bytes result=failed reason=" + message);
  process.exit(1);
}

// The expression alone: the released cap unless the var is a positive number,
// and the released cap in a browser, where there is no process.
const evaluate = (globalObject) => new Function("globalThis", "return " + EXPRESSION)(globalObject);
const cases = [
  [{ process: { env: {} } }, RELEASED],
  [{ process: { env: { [ENV]: "16" } } }, 16 * 1024 * 1024],
  [{ process: { env: { [ENV]: "0" } } }, RELEASED],
  [{ process: { env: { [ENV]: "-4" } } }, RELEASED],
  [{ process: { env: { [ENV]: "big" } } }, RELEASED],
  [{ process: { env: { [ENV]: "" } } }, RELEASED],
  [{}, RELEASED],
];
for (const [globalObject, want] of cases) {
  const got = evaluate(globalObject);
  if (got !== want) fail("expression=" + got + " want=" + want + " for " + JSON.stringify(globalObject));
}

const files = [];
const seen = new Set();
function walk(dir) {
  let real;
  try {
    real = fs.realpathSync(dir);
  } catch {
    return;
  }
  if (seen.has(real)) return;
  seen.add(real);
  for (const entry of fs.readdirSync(real, { withFileTypes: true })) {
    const file = path.join(real, entry.name);
    let stat = entry;
    if (entry.isSymbolicLink()) {
      try {
        stat = fs.statSync(file);
      } catch {
        continue;
      }
    }
    if (stat.isDirectory()) walk(file);
    else if (/\.[cm]?js$/.test(entry.name)) files.push(fs.realpathSync(file));
  }
}
for (const root of ROOTS) if (fs.existsSync(root)) walk(root);

const patched = [];
const policies = [];
for (const file of new Set(files)) {
  const text = fs.readFileSync(file, "utf8");
  if (text.includes("function " + POLICY + "(")) policies.push(file);
  if (!text.includes("MAX_IMAGE_BYTES")) continue;
  const count = [...text.matchAll(DEFINITION)].length;
  if (count === 0) continue;
  const next = text.replace(
    DEFINITION,
    (_all, kind, space, name, before) => kind + space + name + before + "= " + EXPRESSION,
  );
  fs.writeFileSync(file, next);
  try {
    execFileSync(process.execPath, ["--check", file], { stdio: "pipe" });
  } catch (error) {
    fail("syntax file=" + file + " " + String(error.stderr ?? error).slice(0, 200));
  }
  patched.push(file);
}
if (patched.length === 0) fail("no definition of MAX_IMAGE_BYTES in " + ROOTS.join(","));
if (policies.length !== 1) fail("policy files=" + policies.length + " (want 1 file that defines " + POLICY + ")");
const [policy] = policies;

// The policy of the gateway, in a new process each time, because the cap is
// read when the module loads.
function maxImageBytes(value) {
  const env = { ...process.env };
  delete env[ENV];
  if (value !== undefined) env[ENV] = value;
  const script =
    "const m = await import(" + JSON.stringify(pathToFileURL(policy).href) + ");" +
    "const f = Object.values(m).find((v) => typeof v === 'function' && v.name === " + JSON.stringify(POLICY) + ");" +
    "if (!f) { console.log('null'); } else { const p = f({}); console.log(JSON.stringify({ image: p.maxImageBytes, all: p.maxBytes })); }";
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], { env, timeout: 60000 })
    .toString()
    .trim()
    .split("\n")
    .pop();
  const result = JSON.parse(out);
  if (!result) fail("no export named " + POLICY + " in " + policy);
  return result;
}
const unset = maxImageBytes(undefined);
if (unset.image !== Math.min(unset.all, RELEASED)) fail("unset image=" + unset.image + " all=" + unset.all);
const set = maxImageBytes("16");
if (set.image !== Math.min(set.all, 16 * 1024 * 1024) || set.image <= RELEASED)
  fail("set image=" + set.image + " all=" + set.all);

fs.writeFileSync(MARKER, [policy, ...patched].join("\n") + "\n");
console.log(
  "max-image-bytes result=patched files=" + patched.length + " policy=" + policy +
    " unset=" + unset.image + " set16=" + set.image + " all=" + set.all,
);
