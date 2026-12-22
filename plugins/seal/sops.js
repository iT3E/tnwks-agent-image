// One call of sops: a manifest on standard input, a sealed file on standard
// output. There is no decrypt here, and no key that could do one.
import { spawn } from "node:child_process";
import { parse } from "yaml";
import { SealError, encodeValue } from "./lib.js";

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
    ...(recipients.kms.length ? ["--kms", recipients.kms.join(",")] : []),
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

const sameSet = (a, b) => a.length === b.length && new Set([...a, ...b]).size === a.length;
const keysAre = (obj, keys) => obj !== null && typeof obj === "object" && sameSet(Object.keys(obj), keys);
const OTHER_KEYS = ["gcp_kms", "azure_kv", "hc_vault", "hckms", "pgp", "key_groups"];

// The sealed file holds this copy, encrypted, for exactly the recipients of
// the target. Any difference drops the file.
export function checkSealed(bytes, { copy, recipients, value }) {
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
  if (!keysAre(doc, ["apiVersion", "kind", "metadata", "data", "sops"])) bad();
  if (doc.apiVersion !== "v1" || doc.kind !== "Secret") bad();
  if (!keysAre(doc.metadata, ["name", "namespace"])) bad();
  if (doc.metadata.name !== copy.secret || doc.metadata.namespace !== copy.namespace) bad();
  if (!keysAre(doc.data, [copy.key]) || !/^ENC\[AES256_GCM,/.test(String(doc.data[copy.key]))) bad();
  const { sops } = doc;
  if (sops === null || typeof sops !== "object" || sops.encrypted_regex !== ENCRYPTED_REGEX) bad();
  if (OTHER_KEYS.some((k) => sops[k] !== undefined && sops[k] !== null && sops[k].length !== 0)) bad();
  const listOf = (list, field) => (Array.isArray(list) ? list.map((r) => r?.[field]) : []);
  if (!sameSet(listOf(sops.age, "recipient"), recipients.age)) bad();
  if (!sameSet(listOf(sops.kms, "arn"), recipients.kms)) bad();
}
