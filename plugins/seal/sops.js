// One call of sops: a manifest on standard input, a sealed file on standard
// output. There is no decrypt here, and no key that could do one.
import { spawn } from "node:child_process";
import { parse } from "yaml";
import { LOGIN_TYPE, SealError, encodeValue } from "./lib.js";

export const SOPS_PATH = "/usr/local/bin/sops";
export const ENCRYPTED_REGEX = "^(data|stringData)$";
const TIMEOUT_MS = 60_000;
const MAX_OUTPUT_BYTES = 1_048_576;

export function sopsArgs(path, recipients) {
  return [
    "encrypt",
    "--filename-override", path,
    "--input-type", "yaml",
    "--output-type", "yaml",
    "--encrypted-regex", ENCRYPTED_REGEX,
    "--age", recipients.age.join(","),
    // The key alone. With a role here, sops assumes that role to encrypt. It is
    // the role of a decrypt, and the seal session must not have it.
    ...(recipients.kms.length ? ["--kms", recipients.kms.map((k) => k.arn).join(",")] : []),
  ];
}

// sops writes its faults to standard error. Nothing reads it, so no part of it
// reaches a log or an error. The environment holds only what is named here, so
// no SOPS_ variable of the Gateway adds a recipient. The working directory has
// no .sops.yaml, so the target list alone gives the rule.
export function runSops({ path, manifest, recipients, env = {}, signal, sopsPath = SOPS_PATH }) {
  return new Promise((resolve, reject) => {
    const failed = () => reject(new SealError("sops-failed"));
    let child;
    try {
      child = spawn(sopsPath, sopsArgs(path, recipients), {
        cwd: "/",
        env: { PATH: "/usr/bin:/bin", HOME: "/nonexistent", ...env },
        stdio: ["pipe", "pipe", "ignore"],
        timeout: TIMEOUT_MS,
        killSignal: "SIGKILL",
        ...(signal ? { signal } : {}),
      });
    } catch {
      failed();
      return;
    }
    const chunks = [];
    let size = 0;
    child.on("error", failed);
    child.stdin.on("error", () => {});
    child.stdout.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_OUTPUT_BYTES) child.kill("SIGKILL");
      else chunks.push(chunk);
    });
    child.on("close", (code) => {
      if (code === 0 && size > 0 && size <= MAX_OUTPUT_BYTES) resolve(Buffer.concat(chunks));
      else failed();
    });
    child.stdin.end(manifest);
  });
}

// Name the role of a decrypt on each KMS entry, as a file has it that sops made
// from .sops.yaml. This changes the metadata only: the MAC of sops covers the
// values of the file and the time of the change, and a test proves that. An
// entry that is not there exactly once, or that has a role, stays as it is, and
// checkSealed drops the file.
export function setKmsRoles(bytes, kms) {
  if (kms.length === 0) return bytes;
  const lines = bytes.toString("utf8").split("\n");
  for (const { arn, role } of kms) {
    const at = lines.flatMap((line, i) => (/^ *(?:- )?arn: /.test(line) && line.endsWith("arn: " + arn) ? [i] : []));
    if (at.length === 1) lines.splice(at[0] + 1, 0, " ".repeat(lines[at[0]].indexOf("arn: ")) + "role: " + role);
  }
  return Buffer.from(lines.join("\n"), "utf8");
}

const sameSet = (a, b) => a.length === b.length && new Set([...a, ...b]).size === a.length;
const keysAre = (obj, keys) => obj !== null && typeof obj === "object" && sameSet(Object.keys(obj), keys);
const OTHER_KEYS = ["gcp_kms", "azure_kv", "hc_vault", "hckms", "pgp", "key_groups"];

// The sealed file holds this copy, encrypted, for exactly its recipients. Any
// difference drops the file.
export function checkSealed(bytes, { copy, value, username }) {
  const { recipients } = copy;
  const login = username !== undefined;
  const keys = login ? ["username", copy.key] : [copy.key];
  const bad = () => {
    throw new SealError("bad-sealed-file");
  };
  const source = bytes.toString("utf8");
  if (value.length >= 8 && (source.includes(value) || source.includes(encodeValue(value)))) bad();
  let doc;
  try {
    doc = parse(source, { maxAliasCount: 0, prettyErrors: false, logLevel: "error" });
  } catch {
    bad();
  }
  if (!keysAre(doc, ["apiVersion", "kind", "metadata", ...(login ? ["type"] : []), "data", "sops"])) bad();
  if (login && doc.type !== LOGIN_TYPE) bad();
  if (doc.apiVersion !== "v1" || doc.kind !== "Secret") bad();
  if (!keysAre(doc.metadata, ["name", "namespace"])) bad();
  if (doc.metadata.name !== copy.secret || doc.metadata.namespace !== copy.namespace) bad();
  if (!keysAre(doc.data, keys) || !keys.every((k) => /^ENC\[AES256_GCM,/.test(String(doc.data[k])))) bad();
  const { sops } = doc;
  if (sops === null || typeof sops !== "object" || sops.encrypted_regex !== ENCRYPTED_REGEX) bad();
  if (OTHER_KEYS.some((k) => sops[k] !== undefined && sops[k] !== null && sops[k].length !== 0)) bad();
  const listOf = (list, field) => (Array.isArray(list) ? list.map((r) => r?.[field]) : []);
  if (!sameSet(listOf(sops.age, "recipient"), recipients.age)) bad();
  const pairOf = (k) => JSON.stringify([k?.arn, k?.role]);
  if (!sameSet((Array.isArray(sops.kms) ? sops.kms : []).map(pairOf), recipients.kms.map(pairOf))) bad();
}
