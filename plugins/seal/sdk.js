// The two calls into the product, through public subpaths of its plugin SDK.
// The imports are static: a release that moves one fails the load of the
// plugin, not the first seal.
import { callGatewayTool } from "openclaw/plugin-sdk/agent-harness-runtime";
import { resolveSecretRefValues } from "openclaw/plugin-sdk/secret-ref-runtime";

// The value of a store entry that the call names.
export async function resolveEntry(entry, config = {}) {
  const provider = config.secrets?.defaults?.store?.trim() || "default";
  const values = await resolveSecretRefValues([{ source: "store", provider, id: entry }], { config });
  return values.get("store:" + provider + ":" + entry);
}

// The soft delete of the store, the same Gateway call as the delete of the
// secrets tool of the product. It needs the identity of an agent run.
export const deleteEntry = (entry) =>
  callGatewayTool("secrets.store.delete", {}, { name: entry }, { requireAgentRuntimeIdentity: true });
