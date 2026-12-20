// The voice turns of a Talk chat change their thinking level by voice when
// the pod opts in.
//
// The product runs each split STT/TTS Talk turn (chat.send with
// useTalkSettings) and each realtime consult at talk.consultThinkingLevel, an
// override for one turn that typed chat never gets. A spoken /think is no
// command there. With TNWKS_TALK_VOICE_THINKING set to "1", a phrase at the
// start of what was said sets the level of that turn and of every later voice
// turn of the same chat: "think hard", "think harder", "think high" or "high
// thinking" set high; "back to low", "back to normal", "think low", "low
// thinking" or "normal thinking" go back to talk.consultThinkingLevel. Typed
// turns never read or change it, and the phrase stays in the message. The
// level lives in the memory of the gateway, so a restart goes back to
// consultThinkingLevel. With the var unset, or with no
// talk.consultThinkingLevel, the product behaves as released. README.md,
// "The thinking level of Talk by voice".
//
// One place changes: normalizeChatSendRequest gets the thinking of the turn
// from tnwksTalkVoiceThinking, which this step appends to the same file. The
// place must match exactly once in the dist of the product, or the build
// stops: a product update that moves or changes it needs a person to look.
// The path of the patched file goes to MARKER for the image test.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const DIST = process.argv[2] ?? "/app/dist";
const MARKER = "/opt/openclaw/talk-voice-thinking.patched";
const ENV = "TNWKS_TALK_VOICE_THINKING";
const ID = "[A-Za-z_$][\\w$]*";
// At 2026.12.16: const T=w&&s.useTalkSettings?e.talkSettings:void 0;
// const E=s.thinking??T?.consultThinkingLevel;
const PLACE = new RegExp(
  "const (" + ID + ")=(" + ID + ")&&(" + ID + ")\\.useTalkSettings\\?(" + ID + ")\\.talkSettings:void 0;" +
    "const (" + ID + ")=\\3\\.thinking\\?\\?\\1\\?\\.consultThinkingLevel;",
  "g",
);

function fail(message) {
  console.error(`talk-voice-thinking result=failed reason=${message}`);
  process.exit(1);
}

// The level of a voice turn: p is the chat.send request, talk the Talk
// settings on a split Talk turn, level what the product would use. Its
// source goes into the dist as it is, so it uses nothing outside itself.
function tnwksTalkVoiceThinking(p, talk, level) {
  if (process.env.TNWKS_TALK_VOICE_THINKING !== "1") return level;
  const from = p.systemInputProvenance;
  const consult =
    from?.kind === "internal_system" &&
    from.sourceTool === "openclaw_agent_consult" &&
    p.thinking !== undefined;
  const split = talk?.consultThinkingLevel !== undefined && p.thinking === undefined;
  const key = typeof p.sessionKey === "string" ? p.sessionKey.trim() : "";
  if ((!consult && !split) || !key) return level;
  const levels = (globalThis.__tnwksTalkVoiceThinking ??= new Map());
  const said = String(p.message ?? "")
    .toLowerCase()
    .replace(/[-_]+/g, " ")
    .replace(/^[^a-z]+/, "")
    .replace(/\s+/g, " ");
  const phrases = [
    ["think harder", "high"],
    ["think hard", "high"],
    ["think high", "high"],
    ["high thinking", "high"],
    ["back to normal", "reset"],
    ["back to low", "reset"],
    ["normal thinking", "reset"],
    ["low thinking", "reset"],
    ["think low", "reset"],
  ];
  const hit = phrases.find(
    ([phrase]) => said.startsWith(phrase) && !/[a-z0-9']/.test(said.charAt(phrase.length)),
  );
  if (hit?.[1] === "high") {
    levels.delete(key);
    levels.set(key, "high");
    if (levels.size > 256) levels.delete(levels.keys().next().value);
  } else if (hit) {
    levels.delete(key);
  }
  const voice = levels.get(key);
  const used = voice ?? level;
  const source = hit ? `said:${hit[0].replace(/ /g, "_")}` : voice ? "sticky" : "default";
  console.log(
    `talk-voice-thinking session=${key} turn=${consult ? "consult" : "split"} thinking=${used} source=${source}`,
  );
  return used;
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
  if (!text.includes(".consultThinkingLevel")) continue;
  const count = [...text.matchAll(PLACE)].length;
  if (count) hits.push({ file, text, count });
}
if (hits.length !== 1) fail(`files=${hits.length} (want 1)`);
const [{ file, text, count }] = hits;
if (count !== 1) fail(`matches=${count} in ${file} (want 1)`);
if (text.includes("tnwksTalkVoiceThinking")) fail(`already patched: ${file}`);

// The switch behaves as meant before it goes in: the var unset changes
// nothing, a spoken switch holds for later voice turns and realtime consults
// of the chat, a typed turn and another chat keep their level, and "back to
// low" returns to consultThinkingLevel.
const KEY = "agent:test:dashboard:talk";
const talk = { consultThinkingLevel: "low" };
const turn = (message, extra = {}) => ({ sessionKey: KEY, message, ...extra });
const consult = {
  thinking: "low",
  systemInputProvenance: { kind: "internal_system", sourceTool: "openclaw_agent_consult" },
};
const lines = [];
const log = console.log;
const got = {};
try {
  console.log = (line) => lines.push(String(line));
  delete process.env[ENV];
  got.unset = tnwksTalkVoiceThinking(turn("Think hard, why?"), talk, "low");
  process.env[ENV] = "1";
  got.said = tnwksTalkVoiceThinking(turn("Think hard. Why?"), talk, "low");
  got.later = tnwksTalkVoiceThinking(turn("And then?"), talk, "low");
  got.typed = tnwksTalkVoiceThinking(turn("Think hard"), undefined, undefined) ?? null;
  got.consult = tnwksTalkVoiceThinking(turn("Check the pods", consult), undefined, "low");
  got.other = tnwksTalkVoiceThinking({ sessionKey: "agent:test:dashboard:other", message: "Hi" }, talk, "low");
  got.back = tnwksTalkVoiceThinking(turn("Back to low."), talk, "low");
  got.after = tnwksTalkVoiceThinking(turn("One more?"), talk, "low");
} finally {
  console.log = log;
  delete process.env[ENV];
  delete globalThis.__tnwksTalkVoiceThinking;
}
const want = {
  unset: "low",
  said: "high",
  later: "high",
  typed: null,
  consult: "high",
  other: "low",
  back: "low",
  after: "low",
};
if (JSON.stringify(got) !== JSON.stringify(want)) fail(`check got=${JSON.stringify(got)}`);
if (!lines.includes(`talk-voice-thinking session=${KEY} turn=split thinking=high source=said:think_hard`)) {
  fail("no log line for the switch");
}

fs.writeFileSync(
  file,
  text.replace(
    PLACE,
    (_all, settings, ordinary, p, params, level) =>
      `const ${settings}=${ordinary}&&${p}.useTalkSettings?${params}.talkSettings:void 0;` +
      `const ${level}=tnwksTalkVoiceThinking(${p},${settings},${p}.thinking??${settings}?.consultThinkingLevel);`,
  ) + `\n${tnwksTalkVoiceThinking.toString()}\n`,
);
const syntax = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
if (syntax.status !== 0) fail(`syntax ${String(syntax.stderr).replace(/\s+/g, "_").slice(0, 300)}`);

fs.writeFileSync(MARKER, `${file}\n`);
console.log(`talk-voice-thinking result=patched file=${file}`);
