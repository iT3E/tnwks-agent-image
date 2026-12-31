// The seal plugin: one tool that encrypts a stored or a made value into new
// SOPS files. It encrypts to public recipients and never decrypts. The value,
// and the ciphertext, are in no result, log line or error. The logic is in
// lib.js; this file runs the steps and connects them to the product.
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { clearOutbox, guardBody, tellGuard, writeOutbox } from "./handoff.js";
import { kmsSession } from "./kms.js";
import {
  CARD_TIMEOUT_MS, PARAMETERS, PLUGIN_ID, SealError, TOOL_NAME, bindingOf, cardText, checkValue, configSchema,
  makeValue, manifestOf, needsCard, parseArgs, parseConfig, parseTargets, recordOf, resultOf, selectTarget, sha256,
  toSealError,
} from "./lib.js";
import { deleteEntry, resolveEntry } from "./sdk.js";
import { checkSealed, runSops, setKmsRoles } from "./sops.js";

export { PLUGIN_ID, TOOL_NAME };

const GRANT_MS = 60_000;
const DESCRIPTION =
  "Encrypt a value into the SOPS files of a target, with public keys only. The value is a store entry that you " +
  "name, or a new random value. You never see it. The result lists the path and the sha256 of each file and a " +
  "request ID. The files are in seal-outbox/<request ID>/<path> of the workspace. Commit them with no change, all " +
  "in one commit, with the trailer Seal-Request: <request ID>. Some calls wait for a card of the owner.";
const NOT_APPROVED = { deny: "denied", timeout: "timed-out", cancelled: "cancelled" };

// deps: the parts that reach outside this folder (the tests give fakes).
export function makePlugin(deps = {}) {
  const { resolve = resolveEntry, remove = deleteEntry, sops = runSops, tell = tellGuard, session = kmsSession } = deps;
  return {
    id: PLUGIN_ID,
    name: "Seal",
    description: "A tool that encrypts a value into the SOPS files of a target, and never shows it.",
    configSchema,
    register(api) {
      const config = parseConfig(api.pluginConfig);
      if (!config) api.logger?.error?.(PLUGIN_ID + ": the plugin config is not complete; each call fails");
      const record = (fields) => api.logger?.info?.(recordOf(fields));
      // The approved cards that wait for their call, by the ID of the call.
      const grants = new Map();

      const planOf = async (params) => {
        const args = parseArgs(params);
        if (!config) throw new SealError("not-configured");
        const source = await readFile(config.targetsFile, "utf8").catch(() => {
          throw new SealError("bad-target-list");
        });
        return { args, target: selectTarget(args, parseTargets(source)) };
      };

      api.on("before_tool_call", async (event, ctx) => {
        if (event?.toolName !== TOOL_NAME) return undefined;
        let plan;
        let text;
        try {
          plan = await planOf(event.params);
          if (!needsCard(plan.args, plan.target)) return undefined;
          text = cardText(plan.args, plan.target);
        } catch {
          // The call itself makes the same checks, fails and writes the record.
          return undefined;
        }
        const { args, target } = plan;
        const callId = event.toolCallId;
        if (!callId) return { block: true, blockReason: PLUGIN_ID + ": the call has no ID, so no card can bind it" };
        const requestId = randomUUID();
        return {
          // The call that runs is the call on the card.
          params: args,
          requireApproval: {
            title: text.title,
            description: text.description,
            severity: "critical",
            timeoutMs: CARD_TIMEOUT_MS,
            allowedDecisions: ["allow-once", "deny"],
            onResolution(decision) {
              if (decision === "allow-once") {
                // The product does not give its own ID of the card, so this is the
                // approval ID of the plugin (contract C8).
                grants.set(callId, {
                  binding: bindingOf(args, target),
                  requestId,
                  cardId: randomUUID(),
                  until: Date.now() + GRANT_MS,
                });
              } else {
                record({ ctx, args, result: NOT_APPROVED[decision] ?? "denied", requestId });
              }
            },
          },
        };
      });

      const takeGrant = (callId) => {
        const grant = grants.get(callId);
        grants.delete(callId);
        for (const [id, other] of grants) if (other.until < Date.now()) grants.delete(id);
        return grant && grant.until >= Date.now() ? grant : undefined;
      };

      const sealFiles = async ({ args, target, ctx, requestId, cardId, signal }) => {
        if (!ctx?.workspaceDir) throw new SealError("no-workspace");
        const env = await session(config).env(target.copies.flatMap((copy) => copy.recipients.kms));
        const value = checkValue(
          target.kind === "made"
            ? makeValue(target.length, target.alphabet)
            : await resolve(args.entry, ctx.getRuntimeConfig?.() ?? ctx.runtimeConfig ?? ctx.config),
        );
        const { username } = target;
        // Each copy is made and checked in memory first, so a fault of one
        // copy leaves no file.
        const files = [];
        for (const copy of target.copies) {
          const manifest = manifestOf(copy, value, username);
          const sealed = await sops({ path: copy.path, manifest, recipients: copy.recipients, env, signal });
          const bytes = setKmsRoles(sealed, copy.recipients.kms);
          checkSealed(bytes, { copy, value, username });
          files.push({ path: copy.path, bytes, digest: sha256(bytes) });
        }
        const dir = await writeOutbox(ctx.workspaceDir, requestId, files);
        try {
          await tell(config.guard, guardBody({ requestId, action: args.action, target: target.name, cardId, files }));
        } catch (error) {
          await clearOutbox(dir);
          throw error;
        }
        // From here the seal stands. A failed delete is a result, not a fault.
        let result = "sealed";
        if (args.entry) {
          try {
            await remove(args.entry);
          } catch {
            result = "sealed-entry-kept";
          }
        }
        return { result, files };
      };

      const execute = async (ctx, callId, params, signal) => {
        const grant = takeGrant(callId);
        const requestId = grant?.requestId ?? randomUUID();
        let args;
        // The approval ID, or null for a call that needs no card. A call that
        // needs one never gets past the check below without it.
        let cardId = null;
        try {
          const plan = await planOf(params);
          args = plan.args;
          const { target } = plan;
          if (needsCard(args, target)) {
            cardText(args, target);
            if (!grant?.cardId || grant.binding !== bindingOf(args, target)) throw new SealError("no-card");
            cardId = grant.cardId;
          }
          const { result, files } =
            args.action === "card"
              ? { result: "approved", files: [] }
              : await sealFiles({ args, target, ctx, requestId, cardId, signal });
          record({ ctx, args, cardId, result, requestId });
          const details = resultOf(result, requestId, files);
          return { content: [{ type: "text", text: JSON.stringify(details) }], details };
        } catch (cause) {
          const error = toSealError(cause);
          record({ ctx, args, params, cardId, result: "failed:" + error.code, requestId });
          // No cause on the new error: the product logs the whole chain.
          throw new Error(PLUGIN_ID + ": " + error.code + ": " + error.message + " (request " + requestId + ")");
        }
      };

      // workspaceAccess "execute": the factory reads nothing, and the call
      // holds the workspace while it writes the outbox. optional: an agent
      // gets the tool only when its tool policy names it.
      api.registerTool(
        (ctx) => ({
          name: TOOL_NAME,
          label: "Seal",
          description: DESCRIPTION,
          parameters: PARAMETERS,
          execute: (callId, params, signal) => execute(ctx, callId, params, signal),
        }),
        { name: TOOL_NAME, optional: true, workspaceAccess: "execute" },
      );
      api.logger?.info?.(PLUGIN_ID + ": loaded");
    },
  };
}

export default makePlugin();
