// Opens the skill_workshop tool to sandboxed runs when the pod opts in.
//
// The product builds no skill_workshop tool for a sandboxed run
// (extensions/skill-workshop/src/tool-availability.ts), and with no tool the
// background review of the workshop never runs. This step changes that one
// check: a sandboxed run gets the tool when the env var
// TNWKS_SKILL_WORKSHOP_SANDBOXED is "1". With the var unset the product
// behaves as released. README.md, "The skill workshop in sandboxed runs".
//
// The check must match exactly once in the dist of the product, or the build
// stops: a product update that moves or changes it needs a person to look.
// The path of the patched file goes to MARKER for the image test.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const DIST = process.argv[2] ?? "/app/dist";
const MARKER = "/opt/openclaw/skill-workshop-sandbox.patched";
const ENV = "TNWKS_SKILL_WORKSHOP_SANDBOXED";
const NAME = "resolveSkillWorkshopToolConstructionBlock";
const CHECK = new RegExp(
  `function ${NAME}\\(([A-Za-z_$][\\w$]*)\\)\\{if\\(\\1\\.sandboxed\\)return\\{`,
  "g",
);

function fail(message) {
  console.error(`skill-workshop-sandbox result=failed reason=${message}`);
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

const hits = [];
for (const file of files) {
  const text = fs.readFileSync(file, "utf8");
  if (!text.includes(`function ${NAME}(`)) continue;
  const matches = [...text.matchAll(CHECK)];
  hits.push({ file, text, count: matches.length });
}
if (hits.length !== 1) fail(`files=${hits.length} (want 1 file that defines ${NAME})`);
const [hit] = hits;
if (hit.count !== 1) fail(`matches=${hit.count} in ${hit.file} (want 1)`);

const patched = hit.text.replace(
  CHECK,
  (_all, arg) =>
    `function ${NAME}(${arg}){if(${arg}.sandboxed&&process.env.${ENV}!=="1")return{`,
);
fs.writeFileSync(hit.file, patched);

// The patched check behaves as meant: blocked by default, open with the var.
const mod = await import(pathToFileURL(hit.file).href);
const check = Object.values(mod).find((value) => value?.name === NAME);
if (typeof check !== "function") fail(`no export named ${NAME} in ${hit.file}`);
delete process.env[ENV];
if (!check({ sandboxed: true })) fail("a sandboxed run is open with the var unset");
if (check({ sandboxed: false })) fail("an unsandboxed run is blocked");
process.env[ENV] = "1";
if (check({ sandboxed: true })) fail("a sandboxed run is blocked with the var set");
delete process.env[ENV];

fs.writeFileSync(MARKER, `${hit.file}\n`);
console.log(`skill-workshop-sandbox result=patched file=${hit.file}`);
