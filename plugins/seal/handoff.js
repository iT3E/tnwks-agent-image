// The outbox and the handoff to the write guard (contract C8, HANDOFF.md).
import { lstat, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { GUARD_REASONS, SealError } from "./lib.js";

export const OUTBOX_DIR = "seal-outbox";
const GUARD_TIMEOUT_MS = 15_000;

// The files of one call: <workspace>/seal-outbox/<request id>/<path>. The
// agent can write to the workspace, so the outbox must be a real folder and
// not a link, and the folder of the request must be new.
export async function writeOutbox(workspaceDir, requestId, files) {
  let dir;
  try {
    const box = join(await realpath(workspaceDir), OUTBOX_DIR);
    await mkdir(box, { recursive: true, mode: 0o755 });
    if (!(await lstat(box)).isDirectory()) throw new SealError("outbox-failed");
    const created = join(box, requestId);
    await mkdir(created, { mode: 0o755 });
    dir = created;
    for (const file of files) {
      const full = join(dir, file.path);
      await mkdir(dirname(full), { recursive: true, mode: 0o755 });
      await writeFile(full, file.bytes, { flag: "wx", mode: 0o644 });
    }
    return dir;
  } catch {
    if (dir) await clearOutbox(dir);
    throw new SealError("outbox-failed");
  }
}

export const clearOutbox = (dir) => rm(dir, { recursive: true, force: true }).catch(() => {});

export const guardBody = ({ requestId, action, target, cardId, files }) => ({
  version: 1,
  request_id: requestId,
  action,
  target,
  card_id: cardId ?? null,
  files: files.map(({ path, digest }) => ({ path, sha256: digest })),
});

// Tell the write guard about one seal. Any answer but the exact one is a fault.
// A refusal gives a reason of the closed list, and nothing else of the answer
// reaches an error.
export async function tellGuard(guard, body, fetchFn = fetch) {
  try {
    const token = (await readFile(guard.tokenFile, "utf8")).trim();
    if (!token) throw new SealError("guard-failed");
    const response = await fetchFn(guard.url, {
      method: "POST",
      redirect: "error",
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(GUARD_TIMEOUT_MS),
    });
    const answer = await response.json();
    if (answer?.request_id !== body.request_id) throw new SealError("guard-failed");
    if (response.status === 200 && answer.result === "accepted") return;
    const refused = answer.result === "refused" && GUARD_REASONS.includes(answer.reason);
    throw new SealError(refused ? "guard-refused-" + answer.reason : "guard-failed");
  } catch (error) {
    throw error instanceof SealError ? error : new SealError("guard-failed");
  }
}
