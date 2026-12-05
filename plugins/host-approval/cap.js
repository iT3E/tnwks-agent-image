// The result cap of the approval plugin (effort 0007 in tnwks-coe, WS8): a
// long result of a listed read tool keeps its start and its end, and one
// line in the middle says that the plugin cut it, the original size, and how
// to read the rest. The cap is off unless the plugin config sets
// `resultCaps`, and it applies to the listed tools of the listed agents only.
// No import of the product, so the unit tests run it with node alone.
//
// It runs as tool result middleware (api.registerAgentToolResultMiddleware):
// the product applies it after the tool runs and before it feeds the result
// back to the model, so the next model request of the same run and the stored
// transcript both get the short result. The tool_result_persist hook changes
// the stored copy only: the live turn keeps the original (the finding of the
// household mode, OBS-361), so it can not cut the growth inside one tool loop.
//
// An agent can also set `allToolsMaxChars`, a second, larger limit on the
// text result of each other tool (a backstop): it keeps each result under
// the size at which the model engine behind the model gateway saves a tool
// result to a file of its own (50,000 characters at Claude Agent SDK
// 0.3.332), a file that the agent can not read.
//
// The cap is not a control. A fault in it leaves the result as it is.

// The dispatcher of the tool search, and its older name. The product stores
// an MCP call of the tool search under the dispatcher's name, with the inner
// tool in the details.
export const DISPATCH_TOOLS = Object.freeze(["dispatch_action", "tool_call"]);
// Tools the cap never takes: the answers of another agent (the household
// answer shape check reads them whole, in tool_result_persist), and the tool
// search controls.
export const NEVER_CAPPED = Object.freeze([
  "sessions_send", "sessions_history", "dispatch_action", "tool_call", "tool_search", "tool_describe",
]);
export const MIN_CAP = 1000;
export const MAX_CAP = 64000;
// The start of the line in the middle. A result that holds it is not cut again.
export const CUT_MARK = "[The approval plugin cut this result";

const AGENT_ID = /^[a-z0-9][a-z0-9_-]*$/;
const TOOL_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
// A catalog ID of the tool search: "<source>:<source name>:<tool name>".
const CATALOG_ID = /^[a-z][a-z0-9_-]*:[^:]+:([^:]+)$/;

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

// Returns { ok: true, caps } or { ok: false, errors }. `caps` is a Map of an
// agent ID to { maxChars, tools }, empty when the key is absent.
export function parseResultCaps(raw) {
  const caps = new Map();
  if (raw === undefined) return { ok: true, caps };
  const errors = [];
  if (!isPlainObject(raw) || Object.keys(raw).length === 0) {
    return { ok: false, errors: ["resultCaps: an object of one or more agent IDs, each with maxChars and tools"] };
  }
  for (const [agent, entry] of Object.entries(raw)) {
    const where = `resultCaps.${agent}`;
    if (!AGENT_ID.test(agent)) {
      errors.push(`resultCaps: ${JSON.stringify(agent)} is not an agent ID`);
      continue;
    }
    if (!isPlainObject(entry)) {
      errors.push(`${where}: an object with maxChars and tools`);
      continue;
    }
    for (const key of Object.keys(entry)) {
      if (!["maxChars", "tools", "allToolsMaxChars"].includes(key)) errors.push(`${where}: unknown key: ${key}`);
    }
    const { maxChars, tools, allToolsMaxChars } = entry;
    const isCap = (v) => Number.isInteger(v) && v >= MIN_CAP && v <= MAX_CAP;
    if (tools === undefined && maxChars === undefined) {
      if (allToolsMaxChars === undefined) errors.push(`${where}: maxChars and tools, or allToolsMaxChars, or both`);
    } else {
      if (!isCap(maxChars)) errors.push(`${where}.maxChars: an integer from ${MIN_CAP} to ${MAX_CAP}`);
      if (!Array.isArray(tools) || tools.length === 0 || !tools.every((t) => typeof t === "string" && TOOL_NAME.test(t))) {
        errors.push(`${where}.tools: a list of one or more exact tool names`);
      } else {
        for (const t of tools.filter((x) => NEVER_CAPPED.includes(x))) {
          errors.push(`${where}.tools: ${t} is never cut`);
        }
      }
    }
    if (allToolsMaxChars !== undefined) {
      if (!isCap(allToolsMaxChars)) {
        errors.push(`${where}.allToolsMaxChars: an integer from ${MIN_CAP} to ${MAX_CAP}`);
      } else if (isCap(maxChars) && allToolsMaxChars < maxChars) {
        errors.push(`${where}.allToolsMaxChars: at least maxChars`);
      }
    }
    caps.set(agent, Object.freeze({
      maxChars: isCap(maxChars) ? maxChars : undefined,
      tools: new Set(Array.isArray(tools) ? tools : []),
      allToolsMaxChars: isCap(allToolsMaxChars) ? allToolsMaxChars : undefined,
    }));
  }
  if (errors.length) return { ok: false, errors };
  return { ok: true, caps };
}

// The tool names for the matcher of the middleware: each listed tool, and
// the dispatcher, whose result carries an MCP call of the tool search. No
// matcher (each tool) when an agent sets allToolsMaxChars.
export function matcherOf(caps) {
  for (const { allToolsMaxChars } of caps.values()) if (allToolsMaxChars !== undefined) return undefined;
  const names = new Set(DISPATCH_TOOLS);
  for (const { tools } of caps.values()) for (const t of tools) names.add(t);
  return [...names];
}

// The tool that made the result: the event's tool, or for the dispatcher the
// inner tool, from the details of the product (`tool.name`) or else the ID
// in the arguments.
export function innerToolName(event) {
  const name = event?.toolName;
  if (!DISPATCH_TOOLS.includes(name)) return name;
  const fromDetails = event?.result?.details?.tool?.name;
  if (typeof fromDetails === "string" && fromDetails.length > 0) return fromDetails;
  const id = event?.args?.id;
  if (typeof id !== "string") return undefined;
  const m = CATALOG_ID.exec(id);
  return m ? m[1] : id;
}

// How to read the rest, by the arguments of the pinned servers (the tool
// dumps in tnwks-ops, kubernetes/apps/ai/mcp-gateway/tools).
export function readMoreHint(tool) {
  const t = String(tool);
  const bare = t.includes("__") ? t.slice(t.lastIndexOf("__") + 2) : t;
  if (bare === "pods_log") return "a smaller tail (lines from the end), or previous for the last container";
  if (bare === "get_kubernetes_logs") return "a smaller limit of lines, or grep or since";
  if (bare === "get_kubernetes_events" || bare === "get_kubernetes_resources") {
    return "a smaller limit, or the filter arguments of the tool (grep, since, selector or fields)";
  }
  if (bare === "query_loki_logs") return "a smaller limit, or a narrower logql or time range";
  if (bare === "get_job_logs") return "a smaller tail_lines";
  if (/^(pods_list|pods_list_in_namespace|resources_list|events_list|namespaces_list)$/.test(bare)) {
    return "a limit, and then the continue token of the last page; or a labelSelector or fieldSelector";
  }
  if (t.startsWith("fin_firefly__") || t.startsWith("firefly__")) return "a smaller limit and the next page, or a narrower start and end";
  if (/^(list_|issue_read$|pull_request_read$|actions_list$|actions_get$)/.test(bare)) {
    return "perPage and the next page, or the fields argument where the tool has one";
  }
  if (bare === "exec") return "a narrower command: head, tail, sed -n or grep on the output";
  if (bare === "web_fetch") return "a smaller maxChars";
  if (bare === "get_file_contents") {
    return "no range (the tool reads a whole file): list the directory and read a smaller file, or find the lines with search_code";
  }
  if (bare === "search_code" || bare === "memory_search") return "a narrower query and fewer results";
  return "the paging or range arguments of the tool";
}

// Cut text at a code unit boundary that does not split a surrogate pair.
function headOf(text, n) {
  let end = n;
  const c = text.charCodeAt(end - 1);
  if (c >= 0xd800 && c <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

function tailOf(text, n) {
  let start = text.length - n;
  const c = text.charCodeAt(start);
  if (c >= 0xdc00 && c <= 0xdfff) start += 1;
  return text.slice(start);
}

export function cutText(text, maxChars, tool) {
  const head = Math.floor(maxChars / 2);
  const tail = maxChars - head;
  const kept = headOf(text, head);
  const end = tailOf(text, tail);
  const note =
    `${CUT_MARK} of ${tool}: it kept the first ${kept.length} and the last ${end.length} of ` +
    `${text.length} characters. To read the rest, call ${tool} again with ${readMoreHint(tool)}.]`;
  return `${kept}\n\n${note}\n\n${end}`;
}

// The middleware step. Returns { result } with the short result, or
// undefined to leave the result as it is: an agent or a tool that is not
// listed, an error, a result with a block that is not text (an image), a
// result at or under the limit, or a result that was cut already.
export function capResult(caps, event, ctx) {
  const cap = caps.get(ctx?.agentId);
  if (!cap) return undefined;
  const tool = innerToolName(event);
  if (typeof tool !== "string" || NEVER_CAPPED.includes(tool)) return undefined;
  const limit = cap.tools.has(tool) ? cap.maxChars : cap.allToolsMaxChars;
  if (limit === undefined) return undefined;
  if (event?.isError === true) return undefined;
  const result = event?.result;
  const content = result?.content;
  if (!Array.isArray(content) || content.length === 0) return undefined;
  if (!content.every((b) => b && b.type === "text" && typeof b.text === "string")) return undefined;
  const text = content.map((b) => b.text).join("\n");
  if (text.length <= limit || text.includes(CUT_MARK)) return undefined;
  const cut = cutText(text, limit, tool);
  // A text in the details (host_call, for a Code Mode cell) is cut the same.
  const details = typeof result?.details?.text === "string" ? { ...result.details, text: cut } : undefined;
  return { result: { ...result, content: [{ type: "text", text: cut }], ...(details ? { details } : {}) } };
}

export function safeCapResult(caps, event, ctx, log = () => {}) {
  try {
    const out = capResult(caps, event, ctx);
    // The tool and the sizes only: no text of the result.
    if (out) log(`cut a result of ${JSON.stringify(innerToolName(event))} to the limit of agent ${ctx.agentId}`);
    return out;
  } catch (err) {
    log(`the result cap failed (${String(err)}); the result is as it was`);
    return undefined;
  }
}

// Registers the middleware when the config has caps. `api` is the plugin API.
export function registerResultCaps(api, caps, log) {
  if (caps.size === 0) return false;
  if (typeof api.registerAgentToolResultMiddleware !== "function") {
    log("the product has no tool result middleware: no result cap");
    return false;
  }
  const matcher = matcherOf(caps);
  api.registerAgentToolResultMiddleware((event, ctx) => safeCapResult(caps, event, ctx, log), {
    runtimes: ["openclaw"],
    ...(matcher ? { matcher } : {}),
  });
  return true;
}
