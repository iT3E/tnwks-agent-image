// The background review of the skill workshop waits only for its own chat
// when the pod opts in.
//
// The product queues a review after a turn and starts it only when no
// session run is active anywhere on the gateway: the scheduler calls
// isSystemActive, which is hasActiveSessionRuns of the host runtime. With
// several chats in long tool loops a review rarely starts. This step changes
// two places of the dist: the review timer passes the session key of the
// reviewed chat, and hasActiveSessionRuns, given a key and with
// TNWKS_SKILL_WORKSHOP_REVIEW_PER_SESSION set to "1", asks only whether that
// chat has an active run (isSessionRunActiveForKey of the product). With no
// key, or with the var unset, it behaves as released. Reviews still run one
// at a time, and each still waits 30 s after the last turn of its chat.
// README.md, "The skill workshop review and other chats".
//
// Each place must match exactly once in the dist of the product, or the
// build stops: a product update that moves or changes one needs a person to
// look. The paths of the patched files go to MARKER for the image test.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const DIST = process.argv[2] ?? "/app/dist";
const MARKER = "/opt/openclaw/skill-workshop-review-idle.patched";
const ENV = "TNWKS_SKILL_WORKSHOP_REVIEW_PER_SESSION";
const ID = "[A-Za-z_$][\\w$]*";
const HOST = new RegExp(
  "async function hasActiveSessionRuns\\(\\)\\{const\\{getActiveSessionRunCount:(" + ID + ")\\}" +
    "=await import\\(([`\"'][^`\"']+[`\"'])\\);return \\1\\(\\)>0\\}",
  "g",
);
const TIMER = new RegExp(
  "if\\((" + ID + ")\\.get\\((" + ID + ")\\)!==(" + ID + ")\\)return;\\3\\.cancelTimer=void 0;" +
    "let (" + ID + ");return\\(async\\(\\)=>\\{const (" + ID + ")=await (" + ID + ")\\.isSystemActive\\(\\);",
  "g",
);

function fail(message) {
  console.error(`skill-workshop-review-idle result=failed reason=${message}`);
  process.exit(1);
}

const files = [];
(function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(file);
    else if (/\.m?js$/.test(entry.name)) files.push(file);
  }
})(DIST);

function findOne(re, word, label) {
  const hits = [];
  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    if (!text.includes(word)) continue;
    const count = [...text.matchAll(re)].length;
    if (count) hits.push({ file, text, count });
  }
  if (hits.length !== 1) fail(`${label}-files=${hits.length} (want 1)`);
  if (hits[0].count !== 1) fail(`${label}-matches=${hits[0].count} in ${hits[0].file} (want 1)`);
  return hits[0];
}

const host = findOne(HOST, "async function hasActiveSessionRuns", "host");
const timer = findOne(TIMER, ".isSystemActive()", "timer");
if (host.file === timer.file) fail(`both places in ${host.file}`);

fs.writeFileSync(
  host.file,
  host.text.replace(
    HOST,
    (_all, count, spec) =>
      `async function hasActiveSessionRuns(k){const{getActiveSessionRunCount:${count},` +
      `isSessionRunActiveForKey:tnwksBusy}=await import(${spec});` +
      `if(typeof k==="string"&&k!==""&&process.env.${ENV}==="1")return tnwksBusy(k);` +
      `return ${count}()>0}`,
  ),
);
fs.writeFileSync(
  timer.file,
  timer.text.replace(TIMER, (all, _map, _key, pending) =>
    all.replace(/\.isSystemActive\(\);$/, () => `.isSystemActive(${pending}.candidate?.source?.sessionKey);`),
  ),
);

// The patched wait behaves as meant: at build time no run is active, the key
// is ignored with the var unset, and with the var set the product function
// of the key answers (it throws if the product no longer exports it).
const mod = await import(pathToFileURL(host.file).href);
const check = Object.values(mod).find((value) => value?.name === "hasActiveSessionRuns");
if (typeof check !== "function") fail(`no export named hasActiveSessionRuns in ${host.file}`);
const KEY = "agent:test:dashboard:review";
try {
  delete process.env[ENV];
  if (await check()) fail("a run is active at build time");
  if (await check(KEY)) fail("a chat is busy with the var unset");
  process.env[ENV] = "1";
  if (await check(KEY)) fail("an idle chat is busy with the var set");
} catch (error) {
  fail(`check threw ${String(error?.message ?? error).replace(/\s+/g, "_")}`);
}
delete process.env[ENV];
if (!fs.readFileSync(timer.file, "utf8").includes(".candidate?.source?.sessionKey);")) {
  fail("the timer does not pass the session key");
}

fs.writeFileSync(MARKER, `${host.file}\n${timer.file}\n`);
console.log(`skill-workshop-review-idle result=patched host=${host.file} timer=${timer.file}`);
