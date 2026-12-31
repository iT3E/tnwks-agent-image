// The logic of the seal plugin, with no import of the product: the arguments
// (contract C5), the target list (C2), the card, the made value and the seal
// record (C7). Contracts and design: effort 0012 of tnwks-coe.
//
// Rule of this file: an error has a code and a fixed text. It never repeats
// what the caller, the store, sops or the write guard gave.
import { createHash, randomInt } from "node:crypto";
import { parse } from "yaml";

export const PLUGIN_ID = "seal";
export const TOOL_NAME = "seal";
export const ACTIONS = ["seal", "rotate", "create", "card"];
export const CHANGE_KINDS = ["delete", "recipients", "policy", "cross-domain"];
export const SOPS_CONFIG_PATH = ".sops.yaml";
export const CARD_TIMEOUT_MS = 600_000;
export const MAX_VALUE_BYTES = 65_536;

const MESSAGES = {
  "bad-arguments": "an argument is missing, or does not fit the schema",
  "unknown-field": "the call has a field that the schema does not name",
  "unknown-target": "the target is not in the target list",
  "wrong-action": "the action, or its entry field, does not fit the kind of the target",
  "wrong-entry": "the entry is not the one of the target: SEAL_ and the target name in uppercase, with _ for each hyphen",
  "bad-path": "a path of the change is not in the target list",
  "bad-target-list": "the target list does not fit its schema",
  "not-configured": "the plugin config is not complete",
  "no-card": "the call needs an approved card for these exact arguments",
  "card-too-long": "the card does not fit its size limit, so name fewer paths",
  "no-workspace": "the call has no workspace",
  "no-value": "the store gave no usable value for the entry",
  "kms-session-missing": "the target has a KMS recipient, and the plugin has no session for the seal role",
  "sops-failed": "sops did not encrypt the file",
  "bad-sealed-file": "the output of sops does not match the target, so it was dropped",
  "outbox-failed": "the outbox could not be written",
  "guard-failed": "the write guard gave no valid answer, so the outbox was cleared and the entry is kept",
  internal: "an unexpected fault",
};

// The reasons of the write guard (contract C8). The plugin repeats a reason of
// this list only.
export const GUARD_REASONS = [
  "bad-request", "request-id-reused", "unknown-target", "path-not-a-copy", "copies-incomplete", "path-not-on-main",
  "path-on-main", "approval-missing", "unavailable",
];
for (const reason of GUARD_REASONS) {
  MESSAGES["guard-refused-" + reason] = "the write guard refused the seal, so the outbox was cleared and the entry is kept";
}

export class SealError extends Error {
  constructor(code) {
    const known = Object.hasOwn(MESSAGES, code) ? code : "internal";
    super(MESSAGES[known]);
    this.name = "SealError";
    this.code = known;
  }
}

// Every other error becomes "internal": its text can hold anything.
export const toSealError = (error) => (error instanceof SealError ? error : new SealError("internal"));
const fail = (code) => {
  throw new SealError(code);
};

const isRecord = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const onlyKeys = (obj, keys) => Object.keys(obj).every((k) => keys.includes(k));
const matches = (v, re, max) => typeof v === "string" && v.length <= max && re.test(v);
const unique = (list) => new Set(list).size === list.length;

const NAME = "^[a-z0-9]+(?:-[a-z0-9]+)*$";
const ENTRY = "^[A-Z][A-Z0-9_]{0,127}$";
const DIGEST = "^[0-9a-f]{64}$";
const NAME_RE = new RegExp(NAME);
const ENTRY_RE = new RegExp(ENTRY);
const DIGEST_RE = new RegExp(DIGEST);
const PATH_RE = /^kubernetes(?:\/[A-Za-z0-9_][A-Za-z0-9._-]*)+\.sops\.yaml$/;
const DNS_RE = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;
const DATA_KEY_RE = /^[A-Za-z0-9._-]+$/;
const AGE_RE = /^age1[02-9ac-hj-np-z]{58}$/;
// <key ARN>+<role ARN>, as .sops.yaml writes it. The role is the one that a
// decrypt assumes.
const KMS_RE = /^(arn:aws:kms:[a-z0-9-]+:[0-9]{12}:key\/[A-Za-z0-9-]+)\+(arn:aws:iam::[0-9]{12}:role\/[A-Za-z0-9=,.@_\/-]+)$/;
const PRINTABLE_RE = /^[\x21-\x7e]+$/;
// The name of a role of PostgreSQL that needs no quotes, or a hyphen in it.
const USERNAME_RE = /^[a-z_][a-z0-9_-]{0,62}$/;

// ---- the arguments (C5) ----

export const PARAMETERS = {
  type: "object",
  additionalProperties: false,
  required: ["action", "target"],
  properties: {
    action: {
      type: "string",
      enum: ACTIONS,
      description:
        "seal puts a stored value into a target that has files. rotate makes a new random value. " +
        "create makes the first files of a target. card asks the owner to approve a staged diff.",
    },
    target: { type: "string", pattern: NAME, maxLength: 64, description: "A name of the target list." },
    entry: {
      type: "string",
      pattern: ENTRY,
      maxLength: 128,
      description:
        "The store entry of the target: SEAL_ and the target name in uppercase, with _ for each hyphen. " +
        "For seal, and for create of a target with a typed value.",
    },
    change: {
      type: "object",
      additionalProperties: false,
      required: ["kind", "paths", "digest"],
      description: "For card only: the staged diff.",
      properties: {
        kind: { type: "string", enum: CHANGE_KINDS },
        paths: { type: "array", minItems: 1, maxItems: 16, uniqueItems: true, items: { type: "string", maxLength: 256 } },
        digest: { type: "string", pattern: DIGEST, description: "The sha256 of the staged diff, in hex." },
      },
    },
  },
};

export function parseArgs(params) {
  if (!isRecord(params)) fail("bad-arguments");
  if (!onlyKeys(params, ["action", "target", "entry", "change"])) fail("unknown-field");
  const { action, target, entry, change } = params;
  if (!ACTIONS.includes(action) || !matches(target, NAME_RE, 64)) fail("bad-arguments");
  const args = { action, target };
  if (entry !== undefined) {
    if (!matches(entry, ENTRY_RE, 128) || action === "rotate" || action === "card") fail("bad-arguments");
    args.entry = entry;
  }
  if ((change !== undefined) !== (action === "card")) fail("bad-arguments");
  if (action === "card") {
    if (!isRecord(change)) fail("bad-arguments");
    if (!onlyKeys(change, ["kind", "paths", "digest"])) fail("unknown-field");
    const { kind, paths, digest } = change;
    if (!CHANGE_KINDS.includes(kind) || !matches(digest, DIGEST_RE, 64)) fail("bad-arguments");
    if (!Array.isArray(paths) || paths.length < 1 || paths.length > 16) fail("bad-arguments");
    if (!paths.every((p) => typeof p === "string") || !unique(paths)) fail("bad-arguments");
    args.change = { kind, paths: [...paths], digest };
  }
  return args;
}

// ---- the target list (C2) ----

const TARGET_KEYS = ["name", "domain", "kind", "length", "alphabet", "username", "copies", "recipients", "card"];

function parseRecipients(recipients) {
  if (!isRecord(recipients) || !onlyKeys(recipients, ["age", "kms"])) fail("bad-target-list");
  const { age, kms = [] } = recipients;
  const listOf = (list, re) => Array.isArray(list) && list.every((r) => matches(r, re, 256)) && unique(list);
  if (!listOf(age, AGE_RE) || age.length < 1 || !listOf(kms, KMS_RE)) fail("bad-target-list");
  const keys = kms.map((entry) => {
    const [, arn, role] = KMS_RE.exec(entry);
    return { arn, role };
  });
  if (!unique(keys.map((k) => k.arn))) fail("bad-target-list");
  return { age: [...age], kms: keys };
}

// The recipients stand in one place: at the target, for all its copies, or at
// each copy. A list with both, or with none, does not say who opens a file.
function parseCopy(copy, shared) {
  if (!isRecord(copy) || !onlyKeys(copy, ["path", "secret", "namespace", "key", "recipients"])) fail("bad-target-list");
  const { path, secret, namespace, key } = copy;
  const ok = matches(path, PATH_RE, 256) && !path.includes("..") && matches(secret, DNS_RE, 253) &&
    matches(namespace, NAME_RE, 63) && matches(key, DATA_KEY_RE, 253);
  if (!ok || (copy.recipients === undefined) === (shared === undefined)) fail("bad-target-list");
  return { path, secret, namespace, key, recipients: shared ?? parseRecipients(copy.recipients) };
}

function parseTarget(target) {
  if (!isRecord(target) || !onlyKeys(target, TARGET_KEYS)) fail("bad-target-list");
  const { name, domain, kind, length, alphabet, username, copies, recipients, card } = target;
  if (!matches(name, NAME_RE, 64) || !matches(domain, NAME_RE, 64) || typeof card !== "boolean") fail("bad-target-list");
  const parsed = { name, domain, kind, card };
  if (kind === "made") {
    const chars = matches(alphabet, PRINTABLE_RE, 94) ? [...alphabet] : [];
    const ok = Number.isInteger(length) && length >= 1 && length <= 512 && chars.length >= 2 && unique(chars);
    // A made value has at least 128 bits.
    if (!ok || length * Math.log2(chars.length) < 128) fail("bad-target-list");
    Object.assign(parsed, { length, alphabet });
  } else if (kind !== "typed" || length !== undefined || alphabet !== undefined) {
    fail("bad-target-list");
  }
  if (!Array.isArray(copies) || copies.length < 1 || copies.length > 16) fail("bad-target-list");
  const shared = recipients === undefined ? undefined : parseRecipients(recipients);
  parsed.copies = copies.map((copy) => parseCopy(copy, shared));
  // A login: the username is public and fixed, and the made value is its
  // password.
  if (username !== undefined) {
    const ok = kind === "made" && matches(username, USERNAME_RE, 63) && parsed.copies.every((c) => c.key === "password");
    if (!ok) fail("bad-target-list");
    parsed.username = username;
  }
  return parsed;
}

// The one store entry that a target can take. A call deletes its entry, so a
// wrong name must never reach another one.
export const entryNameOf = (name) => "SEAL_" + name.toUpperCase().replaceAll("-", "_");

export function parseTargets(source) {
  let list;
  try {
    list = parse(source, { maxAliasCount: 0, uniqueKeys: true, strict: true, prettyErrors: false, logLevel: "error" });
  } catch {
    fail("bad-target-list");
  }
  if (!isRecord(list) || !onlyKeys(list, ["targets"]) || !Array.isArray(list.targets)) fail("bad-target-list");
  const targets = list.targets.map(parseTarget);
  if (!unique(targets.map((t) => t.name))) fail("bad-target-list");
  if (!unique(targets.map((t) => entryNameOf(t.name)))) fail("bad-target-list");
  if (!unique(targets.flatMap((t) => t.copies.map((c) => c.path)))) fail("bad-target-list");
  return targets;
}

// The target of a call, after the rules between the action, the entry field
// and the kind of the target.
export function selectTarget(args, targets) {
  const target = targets.find((t) => t.name === args.target);
  if (!target) fail("unknown-target");
  const typed = target.kind === "typed";
  if (args.action === "seal" && !(typed && args.entry)) fail("wrong-action");
  if (args.action === "rotate" && typed) fail("wrong-action");
  if (args.action === "create" && typed !== Boolean(args.entry)) fail("wrong-action");
  if (args.entry && args.entry !== entryNameOf(target.name)) fail("wrong-entry");
  if (args.action === "card") {
    const known = new Set([SOPS_CONFIG_PATH, ...targets.flatMap((t) => t.copies.map((c) => c.path))]);
    if (!args.change.paths.every((p) => known.has(p))) fail("bad-path");
  }
  return target;
}

// ---- the card ----

export const needsCard = (args, target) =>
  args.action === "create" || args.action === "card" || target.domain !== "infra" || target.card;

export function canonicalJson(value) {
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  if (isRecord(value)) {
    return "{" + Object.keys(value).sort().map((k) => JSON.stringify(k) + ":" + canonicalJson(value[k])).join(",") + "}";
  }
  return JSON.stringify(value) ?? "null";
}

export const sha256 = (data) => createHash("sha256").update(data).digest("hex");

// What a card binds: the exact arguments, and the target as the list held it
// when the owner saw the card.
export const bindingOf = (args, target) => sha256(canonicalJson({ args, target }));

// The product cuts a title at 80 and a description at 512 characters. A cut
// card hides a path, so a longer one fails.
export function cardText(args, target) {
  const lines = ["action: " + args.action, "target: " + target.name, "domain: " + target.domain];
  if (args.entry) lines.push("entry: " + args.entry);
  if (args.change) lines.push("change: " + args.change.kind, "diff sha256: " + args.change.digest);
  for (const path of args.change?.paths ?? target.copies.map((c) => c.path)) lines.push("path: " + path);
  const title = "Seal: " + args.action + " " + target.name;
  const description = lines.join("\n");
  if (title.length > 80 || description.length > 512) fail("card-too-long");
  return { title, description };
}

// ---- the value and the manifest ----

export function makeValue(length, alphabet) {
  let value = "";
  for (let i = 0; i < length; i += 1) value += alphabet[randomInt(alphabet.length)];
  return value;
}

export function checkValue(value) {
  if (typeof value !== "string" || value.length === 0) fail("no-value");
  if (Buffer.byteLength(value, "utf8") > MAX_VALUE_BYTES) fail("no-value");
  return value;
}

export const encodeValue = (value) => Buffer.from(value, "utf8").toString("base64");

export const LOGIN_TYPE = "kubernetes.io/basic-auth";

// The value goes in as base64 under data. So no character of it has a meaning
// for YAML, or for the variable substitution of Flux. With a username the
// Secret is a login, in the form that CloudNativePG reads.
export function manifestOf(copy, value, username) {
  const line = (key, text) => "    " + JSON.stringify(key) + ": " + JSON.stringify(encodeValue(text));
  const login = username !== undefined;
  return [
    "apiVersion: v1",
    "kind: Secret",
    "metadata:",
    "    name: " + JSON.stringify(copy.secret),
    "    namespace: " + JSON.stringify(copy.namespace),
    ...(login ? ["type: " + LOGIN_TYPE] : []),
    "data:",
    ...(login ? [line("username", username)] : []),
    line(copy.key, value),
    "",
  ].join("\n");
}

// ---- the result (C6) and the record (C7) ----

export const resultOf = (result, requestId, files) => ({
  result,
  request_id: requestId,
  files: files.map(({ path, digest }) => ({ path, sha256: digest })),
});

// One JSON line. The action and the target come from checked arguments only:
// a refused call can hold anything, so it gives null for both.
export const recordOf = ({ ctx, args, params, cardId, result, requestId }) =>
  JSON.stringify({
    event: "seal-record",
    request_id: requestId,
    agent: ctx?.agentId ?? null,
    session: ctx?.sessionId ?? null,
    action: args?.action ?? null,
    target: args?.target ?? null,
    args_sha256: sha256(canonicalJson(args ?? params ?? null)),
    card_id: cardId ?? null,
    result,
  });

// ---- the plugin config ----

export const configSchema = {
  type: "object",
  additionalProperties: false,
  required: ["targetsFile", "guard"],
  properties: {
    targetsFile: { type: "string", pattern: "^/" },
    guard: {
      type: "object",
      additionalProperties: false,
      required: ["url", "tokenFile"],
      properties: {
        url: { type: "string", pattern: "^https?://" },
        tokenFile: { type: "string", pattern: "^/" },
      },
    },
    kms: {
      type: "object",
      additionalProperties: false,
      required: ["credentialsFile"],
      properties: { credentialsFile: { type: "string", pattern: "^/" } },
    },
  },
};

// The config, or null. With null each call fails.
export function parseConfig(raw) {
  const absolute = (v) => typeof v === "string" && v.startsWith("/");
  if (!isRecord(raw) || !onlyKeys(raw, ["targetsFile", "guard", "kms"]) || !absolute(raw.targetsFile)) return null;
  const { targetsFile, guard, kms } = raw;
  if (!isRecord(guard) || !onlyKeys(guard, ["url", "tokenFile"]) || !absolute(guard.tokenFile)) return null;
  if (typeof guard.url !== "string" || !/^https?:\/\//.test(guard.url) || !URL.canParse(guard.url)) return null;
  if (kms !== undefined && !(isRecord(kms) && onlyKeys(kms, ["credentialsFile"]) && absolute(kms.credentialsFile))) return null;
  return { targetsFile, guard: { url: guard.url, tokenFile: guard.tokenFile }, ...(kms ? { kms: { ...kms } } : {}) };
}
