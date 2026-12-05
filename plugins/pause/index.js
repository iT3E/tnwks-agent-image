// The pause plugin: the pause tool, and a before_tool_call hook that refuses
// an exec that sleeps. The logic is in lib.js; this file connects it to the
// product.
import {
  GUIDANCE, PLUGIN_ID, TOOL_NAME, configSchema, createPauseTool, parseConfig, safeRefusal,
} from "./lib.js";

export { PLUGIN_ID, TOOL_NAME };

// timers: the clock and the timer of the pause (the tests give fakes).
export function makePlugin(timers = {}) {
  return {
    id: PLUGIN_ID,
    name: "Pause",
    description: "A pause tool that waits in the gateway, with no sandbox lock, and a refusal of an exec that sleeps.",
    configSchema,
    register(api) {
      const { config, errors } = parseConfig(api.pluginConfig);
      if (errors.length) api.logger?.error?.(`${PLUGIN_ID}: ${errors.join("; ")}; the default stays for each`);
      // workspaceAccess false: the tool is independent of the workspace and
      // the sandbox, so the call takes no workspace lease.
      api.registerTool(createPauseTool(config, timers), { workspaceAccess: false, promptGuidance: GUIDANCE });
      api.on("before_tool_call", (event) => {
        const refusal = safeRefusal(event, config, (line) => api.logger?.warn?.(line));
        if (!refusal) return undefined;
        // The tool and what it found only: no command, session or sender.
        api.logger?.info?.(`${PLUGIN_ID}: refused ${JSON.stringify(event.toolName)} (${refusal.found})`);
        return { block: true, blockReason: refusal.reason };
      });
      api.logger?.info?.(`${PLUGIN_ID}: loaded, pause 1 to ${config.maxSeconds}s, sleep limit ${config.sleepLimitSeconds}s`);
    },
  };
}

export default makePlugin();
