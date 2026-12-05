// The logic of the pause plugin, with no import of the product, so the unit
// tests run it alone. index.js connects it to the product.
//
// Why it exists: in the sandbox's mirror mode, each exec holds one workspace
// lease from the upload until the command ends and the download is done. The
// lease is keyed on the agent's workspace, so every session of the agent
// waits for it: a poll loop of "exec sleep 60" made each exec, read and write
// of the other sessions wait up to minutes. The pause tool waits in the
// gateway instead, with no sandbox, file or shell, so it holds no lease. The
// hook refuses an exec that sleeps and names the pause tool.

export const PLUGIN_ID = "pause";
export const TOOL_NAME = "pause";

// The keys of the config, their defaults and their bounds.
export const DEFAULTS = Object.freeze({ maxSeconds: 55, sleepLimitSeconds: 5 });
export const BOUNDS = Object.freeze({ maxSeconds: [1, 300], sleepLimitSeconds: [1, 3600] });

// The tools whose "command" runs in the sandbox's shell.
export const SHELL_TOOLS = new Set(["exec", "bash"]);

// The time the product allows a pause past its own length.
export const GRACE_MS = 5000;

export const configSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    maxSeconds: { type: "integer", minimum: BOUNDS.maxSeconds[0], maximum: BOUNDS.maxSeconds[1] },
    sleepLimitSeconds: { type: "integer", minimum: BOUNDS.sleepLimitSeconds[0], maximum: BOUNDS.sleepLimitSeconds[1] },
  },
};

export const GUIDANCE =
  "To wait between the reads of a poll, call pause inside one Code Mode exec with awaitResults true " +
  "(pause, read, compare, repeat), and keep the poll state with store. Never wait with an exec sleep: " +
  "an exec holds the sandbox workspace lock of every session of this agent until it ends.";

// The config with its defaults. A key that is not valid is an error, and its
// default stays: the plugin paces tools and guards no secret, so a bad
// config never stops it.
export function parseConfig(raw) {
  const config = { ...DEFAULTS };
  const errors = [];
  if (raw === undefined || raw === null) return { config, errors };
  if (typeof raw !== "object" || Array.isArray(raw)) return { config, errors: ["the config is not an object"] };
  for (const [key, value] of Object.entries(raw)) {
    if (!(key in DEFAULTS)) {
      errors.push("unknown key " + JSON.stringify(key));
      continue;
    }
    const [min, max] = BOUNDS[key];
    if (!Number.isInteger(value) || value < min || value > max) {
      errors.push(key + " is not an integer from " + min + " to " + max);
      continue;
    }
    config[key] = value;
  }
  return { config, errors };
}

// The seconds of a pause call: a finite number, rounded up and kept in
// 1..maxSeconds. Anything else is an error that names the bounds.
export function pauseSeconds(params, config) {
  const raw = params && typeof params === "object" ? params.seconds : undefined;
  const n = typeof raw === "string" && raw.trim() !== "" ? Number(raw) : raw;
  if (typeof n !== "number" || !Number.isFinite(n)) {
    throw new Error(TOOL_NAME + ": seconds must be a number from 1 to " + config.maxSeconds);
  }
  return Math.min(config.maxSeconds, Math.max(1, Math.ceil(n)));
}

// Resolves after ms, or rejects when the signal aborts.
export function delay(ms, signal, timers = {}) {
  const setTimer = timers.setTimer ?? setTimeout;
  const clearTimer = timers.clearTimer ?? clearTimeout;
  return new Promise((resolve, reject) => {
    const reason = () => signal?.reason ?? new Error(TOOL_NAME + ": aborted");
    if (signal?.aborted) {
      reject(reason());
      return;
    }
    const onAbort = () => {
      clearTimer(timer);
      reject(reason());
    };
    const timer = setTimer(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

export function createPauseTool(config, timers = {}) {
  const now = timers.now ?? Date.now;
  return {
    name: TOOL_NAME,
    label: "Pause",
    description:
      "Wait 1 to " + config.maxSeconds + " seconds, then return. It runs in the gateway and uses no sandbox, " +
      "file or shell, so it never holds the workspace lock that each exec holds. Use it between the reads " +
      "of a poll loop instead of exec sleep.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["seconds"],
      properties: {
        seconds: {
          type: "integer",
          minimum: 1,
          maximum: config.maxSeconds,
          description: "How long to wait, in seconds (1 to " + config.maxSeconds + ").",
        },
      },
    },
    // The liveness allowance of the call: its length and a grace.
    getExecutionTimeoutMs(args) {
      try {
        return pauseSeconds(args, config) * 1000 + GRACE_MS;
      } catch {
        return GRACE_MS;
      }
    },
    async execute(_toolCallId, params, signal) {
      const seconds = pauseSeconds(params, config);
      const start = now();
      await delay(seconds * 1000, signal, timers);
      const waitedMs = Math.max(0, now() - start);
      return {
        content: [{ type: "text", text: "paused " + seconds + "s" }],
        details: { seconds, waitedMs },
      };
    },
  };
}

// The seconds of one sleep argument: 60, 1.5, 2m, 1h, 1d. Infinity and an
// argument the hook can not read (a variable, a substitution) count as
// unbounded.
export function sleepArgSeconds(arg) {
  const m = /^(\d+(?:\.\d*)?|\.\d+)([smhd]?)$/.exec(arg);
  if (!m) return Number.POSITIVE_INFINITY;
  const unit = { "": 1, s: 1, m: 60, h: 3600, d: 86400 }[m[2]];
  return Number(m[1]) * unit;
}

// A shell sleep in the place of a command: at the start, after a separator
// (; & | ( { a backtick, $( or !), a quote (sh -c "sleep 9"), a keyword
// (do, then, else), or a prefix (nohup, timeout 9). A word "sleep" in the
// arguments of another command (grep sleep src) is not one.
const SHELL_SLEEP = /(?:^|[;&|({\x60!'"\n]|\$\(|\b(?:do|then|else)\b)\s*(?:(?:command|builtin|exec|nohup|busybox|env|timeout\s+\S+)\s+)*(?:(?:\/usr)?\/bin\/)?sleep((?:[ \t]+[^\s;&|()\x60<>]+)+)/g;

// Each sleep of a shell command, with its seconds: the shell sleep (GNU
// sleep adds up its arguments, and a comment ends them), and the sleep of
// Python's time module when the command runs Python.
export function findSleeps(command) {
  const found = [];
  for (const m of command.matchAll(SHELL_SLEEP)) {
    const words = m[1].trim().split(/[ \t]+/);
    const comment = words.findIndex((w) => w.startsWith("#"));
    const args = (comment < 0 ? words : words.slice(0, comment))
      .map((a) => a.replace(/^["']+|["']+$/g, ""))
      .filter((a) => a && !a.startsWith("-"));
    if (args.length === 0) continue;
    const seconds = args.reduce((sum, a) => sum + sleepArgSeconds(a), 0);
    found.push({ kind: "sleep", seconds });
  }
  if (/\bpython[\d.]*\b/.test(command) && /\btime\.sleep\(|\bfrom\s+time\s+import\s+sleep\b/.test(command)) {
    for (const m of command.matchAll(/(?<![\w.])(?:time\.)?sleep\(\s*([^)]*?)\s*\)/g)) {
      found.push({ kind: "time.sleep", seconds: sleepArgSeconds(m[1]) });
    }
  }
  return found;
}

// A loop that runs until a condition holds: a shell while or until loop,
// or a Python while loop.
export function hasOpenLoop(command) {
  const shell = /(?:^|[;&|({\s])(?:while|until)\s[\s\S]*?(?:^|[;&|({\s])do(?:[\s;]|$)/;
  const python = /(?:^|[\s;])while\s[^\n]*:(?:\s|$)/;
  return shell.test(command) || (/\bpython[\d.]*\b/.test(command) && python.test(command));
}

// The refusal of one tool call, or null. An exec refuses when it sleeps at
// least sleepLimitSeconds in one place, or sleeps at all inside a while or
// until loop. Each other tool, and an exec with no sleep, passes.
export function sleepRefusal(event, config) {
  if (!event || !SHELL_TOOLS.has(event.toolName)) return null;
  const command = event.params?.command;
  if (typeof command !== "string" || !/sleep/.test(command)) return null;
  const sleeps = findSleeps(command);
  if (sleeps.length === 0) return null;
  const longest = sleeps.reduce((a, b) => (b.seconds > a.seconds ? b : a));
  const loop = hasOpenLoop(command);
  if (longest.seconds < config.sleepLimitSeconds && !loop) return null;
  const what = loop
    ? "a " + longest.kind + " in a while or until loop"
    : "a " + longest.kind + " of " + (Number.isFinite(longest.seconds) ? longest.seconds + "s" : "unbounded length");
  return {
    found: what,
    reason:
      PLUGIN_ID + ": refused " + what + ". An exec holds the sandbox workspace lock of every session of " +
      "this agent until it ends, so a sleep makes their tools wait. Wait with the pause tool (seconds 1 to " +
      config.maxSeconds + ") between reads, inside one Code Mode exec with awaitResults true. A shell " +
      "sleep under " + config.sleepLimitSeconds + "s outside a while or until loop still runs.",
  };
}

// The hook result, or undefined. A failure of the check lets the call run:
// the plugin paces tools and guards nothing.
export function safeRefusal(event, config, log) {
  try {
    return sleepRefusal(event, config);
  } catch (err) {
    log?.(PLUGIN_ID + ": the sleep check failed (" + String(err) + "), the call runs");
    return null;
  }
}
