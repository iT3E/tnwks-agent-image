// Dummy values only. Each age key is made here at run time and is gone with
// the process. The check of the built image uses this file too.
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";

const CHARS = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";

// Bech32 (BIP 173), the text form of an age key.
function bech32(prefix, bytes) {
  const polymod = (values) => {
    const gen = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
    let chk = 1;
    for (const v of values) {
      const top = chk >>> 25;
      chk = ((chk & 0x1ffffff) << 5) ^ v;
      gen.forEach((g, i) => {
        if ((top >>> i) & 1) chk ^= g;
      });
    }
    return chk;
  };
  const data = [];
  let acc = 0;
  let bits = 0;
  for (const byte of bytes) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      data.push((acc >>> bits) & 31);
    }
    acc &= (1 << bits) - 1;
  }
  if (bits > 0) data.push((acc << (5 - bits)) & 31);
  const codes = [...prefix].map((c) => c.charCodeAt(0));
  const expanded = [...codes.map((c) => c >>> 5), 0, ...codes.map((c) => c & 31)];
  const mod = polymod([...expanded, ...data, 0, 0, 0, 0, 0, 0]) ^ 1;
  const sum = [0, 1, 2, 3, 4, 5].map((i) => (mod >>> (5 * (5 - i))) & 31);
  return prefix + "1" + [...data, ...sum].map((v) => CHARS[v]).join("");
}

export function throwawayKey() {
  const jwk = generateKeyPairSync("x25519").privateKey.export({ format: "jwk" });
  return {
    recipient: bech32("age", Buffer.from(jwk.x, "base64url")),
    identity: bech32("age-secret-key-", Buffer.from(jwk.d, "base64url")).toUpperCase(),
  };
}

export const marker = () => "dummy-marker-" + randomBytes(12).toString("hex");

// Only a test opens a file, and only one that it made itself.
export const openDummy = (file, identity) =>
  JSON.parse(
    execFileSync("/usr/local/bin/sops", ["decrypt", "--output-type", "json", "--input-type", "yaml", file], {
      cwd: "/",
      env: { SOPS_AGE_KEY: identity, HOME: "/nonexistent", PATH: "/usr/bin:/bin" },
      stdio: ["ignore", "pipe", "ignore"],
    }).toString("utf8"),
  );

export const copy = (name) => ({
  path: "kubernetes/apps/example/app/" + name + ".sops.yaml",
  secret: name,
  namespace: "example",
  key: "value",
});
