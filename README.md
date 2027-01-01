# tnwks-agent-image

The derived image of the tnwks agent platform: OpenClaw at one release, the
OpenShell CLI, the plugins of [`plugins.txt`](plugins.txt), and the npm
cache of the plugins of [`official-plugins.txt`](official-plugins.txt). One image
serves the agent pod of each trust domain. Nothing of a trust domain is in
it: no config, no workspace, no state, no secret. Those come from tnwks-ops
and from the state volume at run time.

The image is public (`ghcr.io/it3e/tnwks-agent-image`). The design is effort
0003 in tnwks-coe (the Design Doc and the Execution Plan, workstream WS2).

## The image contract

tnwks-ops builds the agent pod of each trust domain against this contract.

| Item | Value |
| --- | --- |
| Image | `ghcr.io/it3e/tnwks-agent-image:<X.Y.Z>`, and `:sha-<short>` for the same build. Only a release tag pushes. There is no `:latest`. tnwks-ops pins `:<X.Y.Z>@sha256:<digest>` |
| User | uid 1000, gid 1000 (`node`). Set `fsGroup: 1000` |
| Root file system | Read only. Give the pod an `emptyDir` at `/home/node/.config`, and a `/tmp` with mode 0700 and owner uid 1000: an `emptyDir` with a `subPath` that an init container made. The sandbox plugin refuses a temp dir under a dir that others can write with no sticky bit, and an `emptyDir` has mode 2777 |
| Entrypoint, command | `tini -s --` and `node /app/openclaw.mjs gateway run` |
| Config | `/home/node/.openclaw/openclaw.json`, a read-only file (a `subPath` mount of a ConfigMap) |
| State directory | `/home/node/.openclaw`: the state volume, `subPath: state`. The workspace is `/home/node/.openclaw/workspace` |
| Archive directory | `/home/node/.openclaw-archives`: the same volume, `subPath: archives`. It is outside the state directory, so the sandbox plugin never copies it |
| Port | 18789, on loopback. `/healthz` and `/readyz` answer on it |
| Plugin paths | `/opt/openclaw/plugins/node_modules/@openclaw/openshell-sandbox`, `/opt/openclaw/plugins/node_modules/@openclaw/signal` and `/opt/openclaw/plugins/node_modules/@obviyus/better-prompt`. The config names them in `plugins.load.paths`. better-prompt reads a copy of the chat, so its entry needs `hooks.allowConversationAccess: true` ("The ClawHub plugins") |
| Host approval plugin | `/opt/openclaw/local-plugins/host-approval`, owned by root and read only. The agent config in ops names it in `plugins.load.paths` and gives its config in `plugins.entries.host-approval`, whose `enabled` is the control of its load ("The host approval plugin") |
| Pause plugin | `/opt/openclaw/local-plugins/pause`, owned by root and read only. The agent config in ops names it in `plugins.load.paths` and may give its config in `plugins.entries.pause`, whose `enabled` is the control of its load ("The pause plugin") |
| Seal plugin | `/opt/openclaw/local-plugins/seal`, owned by root and read only, and `/usr/local/bin/sops`. The agent config in ops names it in `plugins.load.paths` and gives its config in `plugins.entries.seal`, whose `enabled` is the control of its load. The tool is optional, so the tool policy must name `seal` ("The seal plugin") |
| Official plugins | `brave` (the Brave provider of `web_search`). The official plugins step installs it in the state directory. The config enables it in `plugins.entries` and does not name a path for it ("The official plugins") |
| Official plugins step | `install-official-plugins`, in an init container before doctor, with the env and the mounts of the gateway. It needs no secret and no network. It prints `official-plugins id=<id> version=<version> result=installed\|failed` for each plugin, or `official-plugins result=failed reason=<reason>`, and exits 1 on a failure. A failure stops the start of the pod |
| OpenShell client certificate | `ca.crt`, `tls.crt` and `tls.key` in `/home/node/.config/openshell/gateways/<endpoint>/mtls/`. `<endpoint>` is the `gatewayEndpoint` of the plugin config with each `:` and `/` as `_`: for `https://openshell.<ns>.svc.cluster.local:8080` it is `https___openshell.<ns>.svc.cluster.local_8080` |
| Env, set by the pod | `XDG_CACHE_HOME=/home/node/.openclaw/.cache` |
| Env, optional | `TNWKS_SKILL_WORKSHOP_SANDBOXED=1` gives sandboxed runs the `skill_workshop` tool and the background review of the workshop. Unset, the product behaves as released ("The skill workshop in sandboxed runs") |
| Env, optional | `TNWKS_SKILL_WORKSHOP_REVIEW_PER_SESSION=1` lets a background review of the workshop start when its own chat is idle, while other chats of the gateway still run. Unset, the review waits until no run is active on the gateway, as released ("The skill workshop review and other chats") |
| Env, optional | `TNWKS_TALK_VOICE_THINKING=1` lets a spoken "think hard" or "back to low" at the start of a Talk voice turn set the thinking level of that turn and of the later voice turns of the chat. It needs `talk.consultThinkingLevel` in the config. Unset, the product behaves as released ("The thinking level of Talk by voice") |
| Env, secret | `OPENCLAW_GATEWAY_TOKEN` (the gateway), `LITELLM_API_KEY` (the model gateway, named in the config as `${LITELLM_API_KEY}`), `TELEGRAM_BOT_TOKEN` (the Telegram channel), `BRAVE_API_KEY` (the Brave provider of `web_search`, read from the env by the plugin, not named in the config). Each other private value of the config is a `${NAME}` in the config and an env var from a Secret |

The product runs `openclaw doctor --fix` in its own entrypoint script, and
doctor writes to the config file. With a read-only config that fails, so
this image starts the gateway directly, as the Kubernetes manifests of the
product do. The pod runs doctor as an init container, on a copy of the
config, before the gateway:

```sh
mkdir -p /tmp/doctor && cp /home/node/.openclaw/openclaw.json /tmp/doctor/
OPENCLAW_CONFIG_PATH=/tmp/doctor/openclaw.json node /app/openclaw.mjs doctor --fix --non-interactive
```

## The skill workshop in sandboxed runs

The product builds no `skill_workshop` tool for a sandboxed run, and a turn
with no such tool never queues the background review of the workshop. So an
agent whose runs are all sandboxed learns no skills by itself. The image
changes that one check (`image/patch-skill-workshop-sandbox.mjs`, in the
last stage of the Dockerfile): a pod with `TNWKS_SKILL_WORKSHOP_SANDBOXED=1`
gets the tool in its sandboxed runs. With the var unset, the product
behaves as released, so a pod opts in on its own.

- The tool runs in the gateway, not in the sandbox, and writes only the
  learned skills folder of its agent (`<agent dir>/workshop-skills`), with
  the checks of the product: path confinement, limits and the security scan
  of each write, a change record and undo.
- The upstream reason for the check: the tool writes to the host, and a
  skill that a sandboxed run wrote could steer a later run that is not
  sandboxed. Opt in only for an agent whose runs are all sandboxed
  (`sandbox.mode: "all"`).
- The step stops the build when it does not find the check exactly once in
  `/app/dist`, so a product update that moves or changes it fails CI and
  needs a person. It then checks the patched code both ways, and writes the
  path of the file it changed to `/opt/openclaw/skill-workshop-sandbox.patched`
  for the image test.

## The skill workshop review and other chats

The product queues a background review of a chat after 10 model iterations
and starts it 30 s after the last turn of that chat, but only when no run
is active anywhere on the gateway. With several chats in long tool loops
that moment rarely comes, and a restart of the pod drops the queued review.
The image changes the wait (`image/patch-skill-workshop-review-idle.mjs`, in
the last stage of the Dockerfile): a pod with
`TNWKS_SKILL_WORKSHOP_REVIEW_PER_SESSION=1` starts the review when its own
chat has no active run, whatever the other chats do. With the var unset,
the product behaves as released.

- Two places change: the review timer passes the session key of the
  reviewed chat, and `hasActiveSessionRuns` of the host runtime, given a key
  and with the var set, answers with `isSessionRunActiveForKey` of the
  product. Called with no key, it counts every run as released.
- What stays: one review at a time on the gateway, 30 s of quiet in the
  chat after its last turn (each later turn restarts the wait), and the
  backoff of all reviews after a rate limit of the model.
- The cost: a review is one more model run, and it can now run while
  another chat runs, on the same model gateway.
- The step stops the build when it does not find each place exactly once
  in `/app/dist`, so a product update that moves or changes one fails CI
  and needs a person. It then checks the patched wait, and writes the paths
  of the two files it changed to
  `/opt/openclaw/skill-workshop-review-idle.patched` for the image test.

## The thinking level of Talk by voice

The product runs each voice turn of Talk at `talk.consultThinkingLevel` of
the config: each split STT/TTS turn (`chat.send` with `useTalkSettings`)
and each realtime consult. It is an override for one turn, so typed chat and
the saved thinking level of the chat do not change. A spoken `/think` is no
command in Talk, so the level cannot change by voice.

The image adds a spoken switch (`image/patch-talk-voice-thinking.mjs`, in
the last stage of the Dockerfile): on a pod with
`TNWKS_TALK_VOICE_THINKING=1`, a phrase at the start of what was said sets
the level of that turn and of every later voice turn of the same chat.

| Said at the start | Level |
| --- | --- |
| "think hard", "think harder", "think high", "high thinking" | `high` |
| "back to low", "back to normal", "think low", "low thinking", "normal thinking" | `talk.consultThinkingLevel` again |

- Case, punctuation before the phrase and a comma or full stop after it do
  not matter ("Think hard, why is the pod down?"). The phrase must come
  first and end at a word.
- Typed turns never read or change the level. An explicit `thinking` on a
  split Talk request still wins.
- The phrase stays in the message: the transcript shows what was said, and
  the model reads it too.
- The level lives in the memory of the gateway, per session key, for at most
  256 chats. A restart of the pod goes back to `talk.consultThinkingLevel`.
- Each voice turn logs `talk-voice-thinking session=<key>
  turn=split|consult thinking=<level> source=said:<phrase>|sticky|default`.
- With the var unset, or with no `talk.consultThinkingLevel` in the
  config, the product behaves as released.
- The step stops the build when it does not find its place exactly once in
  `/app/dist`, so a product update that moves or changes it fails CI and
  needs a person. It checks the switch and the syntax of the patched file,
  and writes the path of that file to
  `/opt/openclaw/talk-voice-thinking.patched` for the image test.

## The official plugins

A sandboxed session of the product uses a `web_search` provider only when
its plugin is bundled with the product or is a verified official install
(`src/plugins/web-provider-resolution-shared.ts` of OpenClaw 2026.11.3). A
plugin from `plugins.load.paths` is neither, so in a sandboxed session the
tool fails with `web_search is unavailable. Enable or select a bundled or
verified official search provider for sandboxed agents.` and makes no
request. The Brave plugin is not bundled with the product, so it must be a
verified official install.

The product makes an install a verified official install when its own
installer (`openclaw plugins install`) installed the official npm package:
the install record in the state database names the npm source, the package
and its integrity, and the package is in the official catalog of the
product. The pod has no route to the npm registry. So:

1. The build runs the installer of the product once, with the network, and
   keeps its npm cache in the image (`/opt/openclaw/npm-cache`): each
   package of `official-plugins.txt` at the release of the product.
2. The official plugins step of the pod
   ([`image/install-official-plugins`](image/install-official-plugins))
   runs the same installer with npm offline, from a copy of that cache. The
   code goes to `<state directory>/npm/`, and the install record to the
   state database.

The step trusts nothing that it finds in the state directory. The gateway
runs as the same user and can write that directory, and the product
checks no hash of installed code at a start: trust comes from the install
record alone, and the gateway can write the record too. Changed code there
would run in the gateway, with its secrets, at each later start, and a
restored archive would bring back its old code. So at each start the step:

- stops the start when the state holds an install record of a plugin that
  is not in `official-plugins.txt`, or any file in
  `<state directory>/extensions`. The image put neither there. An install
  record puts a plugin in front of a bundled plugin of the same id
  (`resolveDuplicatePrecedenceRank`, `src/plugins/manifest-registry-build.ts:168-200`
  of OpenClaw 2026.11.3), so it must not stay;
- removes `<state directory>/npm` and installs each official plugin again
  from the image (some 8 seconds). The install rewrites the record of the
  plugin, its source and its path too.

Run the step before doctor. Doctor tries to install a configured plugin that
is missing, from the npm registry: with no route there, it waits for the
timeouts and leaves an unfinished upgrade for the plugin.

```sh
install-official-plugins   # with OPENCLAW_STATE_DIR and OPENCLAW_CONFIG_PATH of the gateway
```

`openclaw plugins inspect brave --json` shows the result: `origin` is
`global`, `trustedOfficialInstall` is `true`, and `trust.reason` is
`trusted-official`. `openclaw sandbox explain` does not show it: it shows
the tool policy (the tool names that a sandbox allows), not the provider of
a tool.

Kubernetes makes the directory of a `subPath` as root when it is not there.
Make `state` and `archives` on the volume, and the `/tmp` directory, as
uid 1000 first (an init container), or the gateway can not write to them. The pod of the tool test
does this ([`tests/kind/manifests.py`](tests/kind/manifests.py)).

## The ClawHub plugins

A plugin that is on ClawHub only, not on the npm registry, goes in
[`clawhub-plugins.txt`](clawhub-plugins.txt): its package, its version and
the sha256 of its ClawHub artifact (the npm-pack tarball,
`package.artifact.sha256` of `https://clawhub.ai/api/v1/packages/<package>`).
The build downloads the artifact of that version from
`/api/v1/packages/<package>/versions/<version>/artifact/download`, stops
when the sha256 differs, and installs it in `/opt/openclaw/plugins` with the
plugins of `plugins.txt`. The tarball stays in
`/opt/openclaw/plugins/clawhub`, and the lock file names it.

`openclaw plugins install clawhub:...` in the pod is no way in: it would
write an install record to the state database, and the official plugins
step stops the start for an install record of a plugin that
`official-plugins.txt` does not name. The config names a ClawHub plugin in
`plugins.load.paths`, like a plugin of `plugins.txt`.

- **better-prompt** (`@obviyus/better-prompt`,
  [source](https://github.com/obviyus/openclaw-better-prompt)): the Better
  button of the Control UI composer. It forks the chat read-only to deepen a
  draft, so the product refuses it the chat until the config grants
  `plugins.entries.better-prompt.hooks.allowConversationAccess: true`. It
  needs OpenClaw 2026.11.11 or later, and `read` and `ls` in the tool policy
  of the chat.

## What is in it

- **The product:** `ghcr.io/openclaw/openclaw` at a release and its digest
  (the default of the `PRODUCT_IMAGE` argument of the
  [`Dockerfile`](Dockerfile), the base of its `product` stage). With a
  series in [`patches/openclaw/`](patches/openclaw), the release builds on
  OpenClaw of the same release's tag with that series applied ("The patches
  of the product" below).
- **The OpenShell CLI:** the static build from the GitHub release of
  OpenShell. The `openshell-release` stage of the Dockerfile pins the
  release: the sandbox runtime image of OpenShell at a tag and its digest.
  The build reads the version from that image, downloads the CLI of the
  same version, and checks it against the checksum file of the release.
  `/opt/openclaw/openshell.release` records the version and the sha256.
- **The plugins:** each npm package of `plugins.txt`, at the release of the
  product. The build installs them in `/opt/openclaw/plugins`, read only.
  The agent can not install a plugin.
- **The ClawHub plugins:** each plugin of `clawhub-plugins.txt`, at its
  version and the sha256 of its artifact, in `/opt/openclaw/plugins` too
  ("The ClawHub plugins").
- **The official plugins:** each npm package of `official-plugins.txt`, at
  the release of the product, in the npm cache `/opt/openclaw/npm-cache`,
  and the official plugins step that installs them ("The official
  plugins"). The code of each one is in the state directory at run time,
  and each start of the pod replaces it with the code of the image.
- **The host approval plugin:** our first own plugin, from
  [`plugins/host-approval`](plugins/host-approval), in
  `/opt/openclaw/local-plugins/host-approval`, read only ("The host approval
  plugin"). It has a host mode and a household mode ("The household mode").
- **The pause plugin:** our second own plugin, from
  [`plugins/pause`](plugins/pause), in `/opt/openclaw/local-plugins/pause`,
  read only ("The pause plugin").
- **The seal plugin:** our third own plugin, from
  [`plugins/seal`](plugins/seal), in `/opt/openclaw/local-plugins/seal`, read
  only, and the sops binary of one release, checked against its sha256 ("The
  seal plugin").
- **An empty archive directory** with mode 0700.

## The host approval plugin

The plugin asks the approver before each call of the host server that is
not a listed read, and refuses each host call of anyone else (Design Doc of
effort 0003 in tnwks-coe, section 4.2.6). A tool of `promptTools` (a
browser tool that can send a form) asks too, with the same requester check
as the host calls: it runs only in a turn of the approver on his channel,
and a turn of the web UI, of a group or of a job is refused before a card
(but a web turn of the approver, "The web approver").
The code and its unit tests are
in [`plugins/host-approval`](plugins/host-approval). The `host-approval`
stage of the Dockerfile runs the unit tests with the node of the product,
so a red test stops the build, and copies the plugin without its tests into
`/opt/openclaw/local-plugins/host-approval`.

The agent config in ops loads it with two keys:

- `plugins.load.paths` holds `/opt/openclaw/local-plugins/host-approval`.
- `plugins.entries.host-approval` holds `enabled` and the config of the
  plugin. The config schema is in
  [`openclaw.plugin.json`](plugins/host-approval/openclaw.plugin.json). The
  approver ID and the gateway key come from the env, never from a file of
  this repository.

At its load the plugin checks the product config. It refuses each tool
call when an `mcp.servers` entry reaches the host route by any name,
address or form of the path (an entry whose decoded first path segment is
the host route, on any host and port; it resolves the host names where an
address decides), or
when a place of the config other than its own entry holds a form of its
key. Until the check ends, and while a name does not resolve (DNS not ready
at the start of the pod), it refuses each tool call; it tries again after
2, 5, 10 and then each 30 seconds, and loads when the check passes.

Its log lines name no channel, sender, chat ID, device ID or session key:
`loaded, <n> read lines` (with `, with a web approver` when a key of the web
approver is set), `refusing each tool call: <errors>`, `refused <tool>
(<reason>)`, and two shape lines: `shape of the stopped turn: <shape>` after
a refusal of the requester check, and `no host server connection for the
turn: <shape>`. A shape holds key names, the channel name, the trigger and
booleans only (`hasSenderId`, `hasDeviceId`, and on the hook line
`hasRequesterDeviceId`), never the value of an ID.

The update check ([`tests/host-approval-check`](tests/host-approval-check))
starts the image with fakes of the chat API, the model and an IRC server,
the central MCP gateway, the host server and a fake Linux host, and runs
the rows of the plugin on one internal network with no route out. The
second channel is the IRC plugin of the product with the fake server.
The rows of the Control UI path start the gateway in the trusted proxy
form of the main agent in ops, behind a fake ingress that sets the one
signed-in user, with a browser device of the Control UI (the gateway
client of the product, with the scopes and capabilities that the UI asks
for). The device gets the auto-approve scopes of ops (read, write and
questions: no approvals and no admin scope). They check that a web turn
finds and calls no host tool, that the device cannot list a card in the
direct chat of the approver, and that it cannot decide it: its allow-once
is refused, the card stays pending, and after his no there no host write
runs.
`bin/image-test` runs it in CI under the Build check, and on a workstation
with `IMAGE_TEST_HOST_APPROVAL=1`. It takes about 10 minutes. In CI it runs
beside the other tests, and its output comes at the end of the log.

### The web approver

Two optional keys of the host mode let the approver ask from the web UI
(the Control UI). The plugin maps a web turn (channel `webchat`) of the
approver to a turn of the approver on his channel, and then runs the
requester check unchanged. With neither key, each web turn is refused
before a card. The code is in [`index.js`](plugins/host-approval/index.js),
and its unit tests are in
[`test/web-approver.test.js`](plugins/host-approval/test/web-approver.test.js),
[`test/web-device.test.js`](plugins/host-approval/test/web-device.test.js)
and [`test/agent-turn.test.js`](plugins/host-approval/test/agent-turn.test.js).

| Key | What it holds |
| --- | --- |
| `webApproverId` | The Gateway profile ID of the approver in the web UI (letters, digits, `.`, `_` and `-`). A web turn whose `requester.senderId` is that ID, bare or as `webchat:<ID>`, is a turn of the approver |
| `webApproverDeviceIds` | At most 8 IDs of the paired devices of the approver, each with no space. A web turn whose `requester.deviceId` is one of them is a turn of the approver. The product sets it from OpenClaw `2026.12.1`: the paired device that the Gateway verified for the connection of the turn, and none when another device or a source with no device steers the run (`docs/plugins/hooks/tool-policy.md`, "Device-aware policy"). Only `requester.deviceId` counts: never `approvalReviewerDeviceId`, a `deviceId` outside the requester, a tool argument or a client name |
| `webAgentTurnSessions` | At most 8 session keys (`agent:<agent ID>:<the rest>`, no space), only with a `webApproverDeviceIds` list that is not empty. A web turn with no sender ID and no device field in one of these sessions (a turn that the agent starts itself, as the end of a sub-agent or the wake of a watcher; at OpenClaw `2026.12.1` it has that shape) is a turn of the approver for a `promptTools` tool only: it gets a card. A host server call of such a turn stays refused. A web turn of someone else with no paired device in a listed session gets the same card, which the approver answers on his channel or in the session |

- **A read with wrong arguments.** A `host_call` of a tool of `readTools`
  with an argument that the tool does not have (`connection` for
  `profile`), or with no profile where the read needs one, is refused before
  a card, and the reason tells the agent what to send. Another profile, and
  each call that is not such a read, takes the card as before.
- **Where the card goes.** The plugin checks the product config at its
  load. `approvals.plugin.targets` must be the approver only, in his direct
  chat, and `approvals.plugin.mode` must be `"targets"`. With a
  `webApproverDeviceIds` list that is not empty, the mode may also be
  `"both"`, so that the card shows in the session that asked too (the
  Control UI session of his device); the targets rule is the same. The
  mode `"session"` is always refused.
- **Fail closed.** A turn with no requester, a web turn of another sender
  or device or with no device, and a listed device on another channel are
  refused before a card. The reason in brackets names the case, with no
  ID: `the turn has no requester`, `a web UI sender that is not
  webApproverId`, `a web device that is not in webApproverDeviceIds`, `a
  web turn with no verified device`, or `a web UI turn, and webApproverId
  is not set`.
- **The limits at OpenClaw `2026.12.1`**, by its source (a live shape test
  decides). The hook of a bundle MCP tool (`host__*`, `github_ask__*`) gets
  a context with `approvalReviewerDeviceId` and `channelId` and no
  requester (`attempt-tool-prepare.ts`), so such a call on a web turn is
  still refused before a card. And `mcp-connection-resolver.ts` gives no
  connection for a turn with no `requesterSenderId` and passes no device,
  so a web turn gets no host tools: they stay on the channel of the
  approver. The resolver maps a web turn by `webApproverId` only.

### The household mode

The same plugin has a second mode for the household gateway (Design Doc of
effort 0007 in tnwks-coe, sections 4.2.1 and 4.2.4, controls 5 and 9). The
code is in [`household.js`](plugins/host-approval/household.js), and its unit
tests are in
[`test/household.test.js`](plugins/host-approval/test/household.test.js).
It has four rules:

- **A finance write asks the adult in his own direct chat.** A tool of
  `writeTools` runs only in a session of `writeSessions`, after an
  `allow-once`. In each other session (the finance Home, where the questions
  of the coordinator land, a job, a group, another agent, or a call with no
  session key) the plugin refuses the write before a card.
- **An answer of finance or health has a fixed shape, and marks the
  session.** At each `sessions_send` result from an agent of `answerAgents`,
  the `tool_result_persist` hook marks the session of the caller. A reply
  that is not one JSON object with the keys `answer` (a string), `kind` (a
  string that is not empty) and `sources` (a list of strings), and no other
  key, is replaced in the stored result with a fixed note. One outer
  ```` ```json ```` fence is allowed. A result whose target the plugin can
  not tell also marks the session. The `sessions_send` call itself marks the
  session too, before it runs, when its target is an agent of
  `answerAgents` or the plugin can not tell the target: with
  `timeoutSeconds: 0` the result is only `accepted`, and the reply comes
  back later as a message of the session, not as a tool result.
- **After a mark, an outward send asks.** Each tool of `askTools` asks a
  human in the marked session, with the call (the target, the URL) on the
  card.
- **A browser form tool always asks.** Each tool of `alwaysAskTools` asks a
  human in each session of each agent, marked or not, as the `promptTools`
  of the host mode do for main (Design Doc of effort 0007, section 4.2.5).

The model reaches the MCP tools and most core tools through the dispatcher of
the tool search (`dispatch_action`). The product runs `before_tool_call` for
the inner call with the inner tool name, and stores the result under the
dispatcher with the inner result in it (`{"tool": ..., "result": ...}`). The
`tool` entry names a core tool by its catalog ID and its name
(`{"id": "openclaw:core:sessions_send", "name": "sessions_send"}`), and an
MCP tool as `mcp:<server>:<tool name>`. The plugin matches the name, or the
tool name at the end of the ID. A tool of `alwaysAskTools` asks at the inner
call only, so one call gets one card. So the
plugin reads a `sessions_send` result in both forms, and refuses a write
outside a write session also when it sees the outer call. The session key
decides a write. The plugin does not read `ctx.trigger` or `ctx.requester`:
an inner MCP call can come with neither, and a turn that another session
sent comes with `trigger: "user"`.

Each ask offers `allow-once` and `deny` only (`allowedDecisions`), so no
answer turns the ask off for later calls. A bad config, a bad product config
or a fault of the hook refuses each tool call. A fault of the persist step
marks each session.

The agent config in ops loads it with the same two keys as the host mode,
and `mode: "household"` in the config of the entry:

| Key | What it holds |
| --- | --- |
| `mode` | `"household"`. With no value, or `"host"`, the plugin runs in the host mode |
| `writeTools` | The exact tool names of the finance writes, as the agent sees them (`<server>__<tool>`): the 15 create and update tools of the finance route, for example `fin_firefly__create_bill` |
| `writeSessions` | The direct chat session keys of finance, each with its identity link: `{"agent:finance:direct:adult1": "adult1", "agent:finance:direct:adult2": "adult2"}`. The value must be the peer of the key |
| `answerAgents` | The agents whose answers have the fixed shape and mark the session: `["finance", "health"]` |
| `askTools` | The tools that ask after a mark: exact names, a server prefix with a star (`coord_browser__*` for each browser tool of the coordinator), or a star and a tool name (`*__browser_navigate` for that tool of each server). For example `["message", "web_fetch", "coord_browser__*"]` |
| `alwaysAskTools` | Optional. The tools that ask in each session, in the same forms as `askTools`: the seven browser form tools of each agent, `["*__browser_click", "*__browser_drag", "*__browser_fill_form", "*__browser_handle_dialog", "*__browser_press_key", "*__browser_select_option", "*__browser_type"]` |
| `timeoutMs` | The time a card waits, at most and by default 600000 (10 minutes) |

The plugin checks the product config at its load, and refuses each tool call
when it does not hold:

- `approvals.plugin.enabled: true` and `approvals.plugin.mode: "session"`, so
  that the card of a write goes to the direct chat of that write.
- An entry of `session.identityLinks` for each adult of `writeSessions`. The
  direct chat session keys come from these links.

In this mode the plugin gives the host server no connection. Its log lines
name no channel, sender, chat ID or session key, and no text of an answer:
`loaded in the household mode, <n> write tools`, `refused <tool> (<reason>)`,
`marked a session after an answer`, and `replaced an answer without the fixed
shape`.

The hooks are the product's own (OpenClaw `2026.12.10`):
`before_tool_call` with `requireApproval` and `allowedDecisions`, and
`tool_result_persist`, which rewrites a tool result before the product
stores it (`docs/plugins/hooks/tool-policy.md`,
`docs/plugins/plugin-permission-requests.md`).

### The result cap

Both modes take an optional `resultCaps` key (effort 0007 in tnwks-coe,
WS8). It sets, for each agent ID, a limit in characters (`maxChars`, 1,000
to 64,000) and a list of exact tool names (`tools`). A text result of a
listed tool that is longer than the limit keeps its first and its last half
of the limit, and one line in the middle says that the plugin cut it, the
original size, and how to read the rest (the paging or range arguments of
that tool). The code is in [`cap.js`](plugins/host-approval/cap.js), and its
unit tests are in [`test/cap.test.js`](plugins/host-approval/test/cap.test.js).

```json
"resultCaps": { "infra": { "maxChars": 4000, "tools": ["exec", "cluster__pods_log"], "allToolsMaxChars": 40000 } }
```

`allToolsMaxChars` (optional, at least `maxChars`) is a second limit for
the text result of each other tool. It keeps each result under the size at
which the model engine behind the model gateway saves a tool result to a
file of its own and sends the model only a preview and a path: 50,000
characters at Claude Agent SDK 0.3.332 (engine 2.1.332, `mw=50000`, the
default ceiling of `maxResultSizeChars`). That file is in the model bridge
pod, where the agent can not read it. An agent can set `allToolsMaxChars`
with no `maxChars` and `tools`.

- **Off unless set.** With no `resultCaps`, the plugin registers no cap.
- **Before the model and the store.** The cap is tool result middleware
  (`api.registerAgentToolResultMiddleware`, contract
  `agentToolResultMiddleware` in the manifest, runtime `openclaw`). The
  product applies it after the tool runs and before it feeds the result back
  to the model, so the next model request of the same run and the stored
  transcript both get the short result. `tool_result_persist` changes the
  stored copy only.
- **An MCP call through the tool search** is cut by its inner tool name
  (`dispatch_action` with the tool in its details).
- **Never cut:** a result with an image or another block that is not text,
  an error, a result at or under the limit, a result that holds a cut note,
  and the tools `sessions_send`, `sessions_history`, `dispatch_action`,
  `tool_call`, `tool_search` and `tool_describe` (the config refuses them).
  So the answer shape check of the household mode still reads each answer
  whole, after the cap.
- **Not a control.** A fault in the cap leaves the result as it was. The log
  line names the tool and the agent only.

The update check has rows for it: with `resultCaps` on the host read tool,
a read of about 39,000 characters reaches the next model request and the
stored transcript cut, with one note and without its middle, and a short
read is as it was.

## The pause plugin

In the mirror mode of the sandbox plugin, each `exec` holds one workspace
lease from its upload until the command ends and its download is done, and
the lease is keyed on the workspace of the agent. So each session of the
agent waits for it: a poll loop of `exec` with a shell `sleep` makes the
`exec`, `read` and `write` calls of the other sessions wait, up to
minutes. The plugin gives a way to wait that holds no lease, and refuses
the one that does.

- **The `pause` tool** waits 1 to `maxSeconds` seconds (55 by default) and
  returns. It is registered with no workspace access, so it runs in the
  gateway with no sandbox, file or shell. A seconds value out of range is
  kept in range; one that is not a number is an error. An abort of the turn
  ends the wait.
- **The `before_tool_call` hook** refuses an `exec` (or `bash`) whose
  command sleeps `sleepLimitSeconds` (5 by default) or longer in one place,
  or sleeps at all in a `while` or `until` loop: a shell `sleep` in the
  place of a command, and Python's `time.sleep` when the command runs
  Python. A sleep it can not read (`sleep $N`, `sleep infinity`) counts as
  unbounded. The reason names the `pause` tool. It stops a habit, not an
  adversary, and a failure of the check lets the call run. The log line
  names the tool and what it found, never the command.

The code and its unit tests are in [`plugins/pause`](plugins/pause). The
`pause` stage of the Dockerfile runs the unit tests with the node of the
product, so a red test stops the build, and copies the plugin without its
tests into `/opt/openclaw/local-plugins/pause`.

The agent config in ops loads it with `plugins.load.paths` (that path), and
`plugins.entries.pause` (`enabled`, and `maxSeconds` and
`sleepLimitSeconds` if the defaults do not fit). The config schema is in
[`openclaw.plugin.json`](plugins/pause/openclaw.plugin.json).

## The seal plugin

One tool, `seal`, encrypts a value into the SOPS files of a target (effort
0012 of tnwks-coe). The value is an entry of the store of OpenClaw that the
call names, or a new random value. The agent never sees it: the result lists
the path and the sha256 of each file, a request ID and the result.

- **The call** has the fields `action`, `target`, `entry` and `change`. Any
  other field fails. The paths, the Secrets and the recipients come from the
  target list only, a file of the agent config in ops.
- **The entry** of a target has one name: `SEAL_` and the target name in
  uppercase, with `_` for each hyphen. `example-target` takes
  `SEAL_EXAMPLE_TARGET`. The call fails for any other name before it reads the
  store, because a seal deletes the entry that it used.
- **The steps:** check the call, wait for a card if the target or the action
  needs one, get the value, encrypt it once for each copy with the public keys
  of that copy, check each sealed file, write the files to
  `seal-outbox/<request id>/` in the workspace, tell the write guard, delete
  the entry, and write one JSON line to the gateway log. The plugin has no
  decrypt.
- **A fault** gives a code and a fixed text, and leaves no file. A refusal of the
  write guard is a fault too: the entry stays in the store.
- **The delete** is the soft delete of the store. When only the delete fails,
  the seal stands and the result is `sealed-entry-kept`: remove the entry by
  hand. The delete is still to be proven in a running gateway: the tests use a
  fake for it.
- **The card** holds for one call and its exact arguments, and offers
  allow-once and deny only. The approval gets an ID, which is in the gateway
  log line and in the call to the write guard. The card shows the paths and no
  digest of a sealed file, because the files do not exist yet.
- **The value** goes into the Secret as base64 under `data`, so the variable
  substitution of Flux changes no character of it.
- **A login** is a made target with a `username`. Its Secret has the type
  `kubernetes.io/basic-auth` and the keys `username` and `password`, as
  CloudNativePG reads them. The username is fixed and public, and the made value
  is the password. A rotation makes a new password and keeps the username.
- **The recipients** stand at the target when all copies have the same, or at
  each copy when they differ. A list with both fails. The same value goes in
  all copies, so each recipient of one copy knows the value of all.

The target list is one YAML file with the key `targets`:

```yaml
targets:
  - name: example-target
    domain: infra
    kind: made            # or typed, with no length and no alphabet
    length: 48
    alphabet: abcdefghijklmnopqrstuvwxyz0123456789
    copies:
      - path: kubernetes/apps/example/app/example.sops.yaml
        secret: example   # the name of the Kubernetes Secret
        namespace: example
        key: value        # the data key
    recipients:
      age: [age1...]
      kms: []             # <key ARN>+<role ARN>, as .sops.yaml writes it
    card: false
  - name: example-login
    domain: infra
    kind: made
    length: 64
    alphabet: 0123456789abcdef
    username: example     # makes a login: each key is then password
    copies:
      - path: kubernetes/apps/example/db/login.sops.yaml
        secret: example-login
        namespace: databases
        key: password
        recipients: { age: [age1...], kms: [] }
      - path: kubernetes/apps/example/app/login.sops.yaml
        secret: example-login
        namespace: example
        key: password
        recipients: { age: [age1...], kms: [] }
    card: false
```

`plugins.entries.seal.config` holds `targetsFile`, `guard.url` and
`guard.tokenFile`, and `kms.credentialsFile` for targets with a KMS key. The
plugin gives sops the KMS key alone, and then names the role of a decrypt on
the KMS entry of the sealed file. The session of the seal never assumes that
role. The KMS call has no test yet: the role that it needs does not exist, and
[`kms.js`](plugins/seal/kms.js) is the one file that knows its form. The call
to the write guard is in [`HANDOFF.md`](plugins/seal/HANDOFF.md).

The `seal` stage of the Dockerfile runs the unit tests with the node of the
product, the sops of the image and age keys that the tests make. The image
test also seals a dummy entry of a real store.

## The pins and their updates

Renovate uses the presets of the app template and no rule of this
repository ([`.github/renovate.json5`](.github/renovate.json5)).

| Pin | Where | Update |
| --- | --- | --- |
| OpenClaw | `Dockerfile`, the default of `PRODUCT_IMAGE` (the `product` stage) | Renovate, tag and digest. Stable releases only: a plain version that is not newer than the latest GitHub release (`tests/test_product_release.py`). A patch release (`2026.11.x`) and a new digest merge when CI is green. A new monthly line waits for a review. The plugins move with it. The `openclaw check` of the PR re-applies the series of `patches/openclaw/` to the new tag |
| The ClawHub plugins | [`clawhub-plugins.txt`](clawhub-plugins.txt), a version and a sha256 each | By hand, after a look at the source diff of the release. Renovate does not read the file |
| OpenShell | `Dockerfile`, the `openshell-release` stage | Renovate, tag and digest. The CLI in the image, and the chart and images of the test cluster, follow it |
| The images of the test cluster | [`.github/test-cluster/Dockerfile`](.github/test-cluster/Dockerfile) | Renovate, tag and digest. A change there makes no release |
| kind, helm, kubectl | [`tests/kind/up.sh`](tests/kind/up.sh), a version and a sha256 each | By hand, from the checksum file of each release. Renovate does not read files under `tests/` |
| The images of the update check of the host approval plugin | The `mcp-gateway`, `sshd-base` and `host-mcp` stages of [`.github/test-cluster/Dockerfile`](.github/test-cluster/Dockerfile) | Renovate, tag and digest. `host-mcp` is the released image of tnwks-host-mcp |

## The image age check

Renovate proposes each OpenClaw update, but a pull request can wait or
fail, and Renovate itself can stop. So a scheduled check
([`bin/image-age`](bin/image-age)) fails when a newer stable OpenClaw
release came out more than 14 days ago and the `Dockerfile` still pins the
old one. The workflow `image-age.yaml` runs it each day and on demand.

- **The releases:** the tags of `ghcr.io/openclaw/openclaw`, the same list
  that Renovate reads. A stable release is a tag that Renovate can propose
  for the pin: numbers only, with as many parts as the pin. So a pre-release
  (`-beta.1`, `rc1`) or a variant (`-slim`) does not count.
- **The age:** the registry gives no publish date for a tag. So the date
  of a release is the `created` time in the config of its linux/amd64
  image. The registry gets the tag after the build, so this date is a
  little early and the check is a little strict.
- **The first newer release:** of the stable releases newer than the pin,
  the one that came out first. The check passes when there is none, or
  when it is 14 days old or less (`MAX_AGE_DAYS`, or `--max-days`).
- **Three results:** `OK` (exit 0), `TOO OLD` (exit 1), and `CHECK ERROR`
  (exit 2) when the registry fails twice (one retry after 30 seconds) or a
  pin or a date can not be read. A check error says nothing about the age
  of the image. Both failures fail the run.
- **The notice:** a failed run is a GitHub notification, not an alert. For
  a scheduled run, GitHub sends it to the person who last changed the cron
  line of the workflow. Keep that person the owner, and keep failed
  workflow notifications on in the GitHub notification settings.
- **No secrets:** the image is public, and the registry gives an anonymous
  pull token. The job has `contents: read` only.

Run it locally: `bin/image-age`. The unit tests use recorded registry
answers in [`tests/image-age/`](tests/image-age): `cd tests && python3 -m
unittest -v test_image_age`.

## The patches of the product

The release image can carry changes to OpenClaw before upstream ships
them: a `git format-patch` series in
[`patches/openclaw/`](patches/openclaw), whose README says why each patch
is there and when it goes.

- **The build:** `build.yaml` calls
  [`openclaw-build.yaml`](.github/workflows/openclaw-build.yaml). It
  fetches the upstream tag of the pin (`v<version>` of the default of
  `PRODUCT_IMAGE`), applies the series with `git am`, and builds
  upstream's own Dockerfile with the `OPENCLAW_EXTENSIONS` of upstream's
  release image.
- **On a pull request and main** (the `openclaw check` job): it applies
  and builds, and pushes nothing. A patch that does not apply fails the
  check, so a Renovate bump of OpenClaw that conflicts with the series
  stops there until the series is rebased in that pull request.
- **On a release tag** (the `openclaw` job): it pushes
  `ghcr.io/it3e/openclaw-patched:<upstream version>-<series hash>` (the
  first 12 hex digits of the sha256 of the patch files), and the image job
  builds the release with `PRODUCT_IMAGE` set to it by digest, then tests
  it. The image job waits for that job: a release never goes out without
  the series.
- **No series:** with no `.patch` file in the directory nothing is built,
  and the release builds on the pin of the Dockerfile, as before.

## The lab image

The lab builds a POC of OpenClaw for the agents-lab trust domain: OpenClaw
at an upstream tag with a series of patches, and this image on top of it.
There is no fork of openclaw/openclaw. Each POC is a `git format-patch`
series in its own directory of [`lab/patches/`](lab/patches)
([`lab/README.md`](lab/README.md) says how to write, rebase and promote
one).

- **The product argument:** the `product` stage is
  `FROM ${PRODUCT_IMAGE}`. Its default is the pinned release and its
  digest, so a build with no argument is the pinned release (the release build
  passes the patched OpenClaw of `patches/openclaw/`), and Renovate still
  moves the pin: it reads the default through the `FROM` line.
- **The workflow:** [`lab.yaml`](.github/workflows/lab.yaml), by hand
  from main, with the inputs `poc` (a directory of `lab/patches/`) and
  `upstream_ref` (default: the tag of prod's product release). Its first
  job applies the series to the tag, builds upstream's own Dockerfile and
  pushes `ghcr.io/it3e/openclaw-lab:<poc>-<shortsha>`. The second builds
  this image with `PRODUCT_IMAGE` set to that image by digest, runs
  `bin/image-test` on it, and pushes
  `ghcr.io/it3e/tnwks-agent-image-lab:<poc>-<shortsha>`. The job summary
  lists both digests.
- **Never a release:** the lab pushes no `latest` and no version tag, and
  never pushes `ghcr.io/it3e/tnwks-agent-image`. tnwks-ops runs a lab
  image in agents-lab only, pinned by digest.

## The tests

`bin/image-test <image ref>` is the test of the image job in CI. The job
builds the image, runs this test, and pushes only on a release tag. So a
failed test means no image.

1. **The image** ([`tests/test_image.py`](tests/test_image.py), Docker
   only): the user and the command; the CLI is the pinned OpenShell
   release; each plugin is at the release of the product; no file of a
   trust domain is in the image; the npm cache holds each official plugin;
   the official plugins step installs each one with no network, as a
   verified official install, again at each run; it replaces changed code
   and a changed install record, and it stops the start for an install
   record of another plugin or a file in `<state>/extensions`; with
   `plugins.allow` in the config, a plugin in `<state>/extensions` or with
   an install record that the list does not name runs neither in doctor nor
   in the gateway, and one with the id of a bundled plugin in
   `<state>/extensions` does not take its place; the gateway
   starts with a read-only root,
   no capability and a read-only config, and loads the plugins; a `${NAME}`
   in the config takes the value of the env var; the config does not
   change; doctor works on a copy; a web search goes to the search endpoint
   of the config, a fake one in the container, with the key from the env.
   `task test` runs this part on a workstation.
2. **The tool test** ([`tests/test_tools.py`](tests/test_tools.py), CI
   only): one turn of the agent calls each tool that runs code (`exec`;
   `exec` in the background, then `process`; `exec` with `host` and
   `elevated`; `exec` through `dispatch_action`) and each file tool. Each
   one must run in an OpenShell sandbox: another host, `OPENSHELL_SANDBOX=1`,
   not uid 1000, no capability, no service account token, no secret name
   or value in the environment, and no config, state, archive or marker
   file of the agent pod. The same probe in the agent pod must find each of
   these things. A write to the path of the config from a sandbox must not
   change the config. A new tool in a product update fails the test until
   a person adds it to the list of the test. The product has tools that are
   on by default and that the config denies by name in `tools.deny`:
   `code_execution` (the bundled xai plugin) and the file transfer tools
   `file_fetch`, `file_write`, `dir_list` and `dir_fetch` (the bundled
   file-transfer plugin). A second turn asks for each one by name and
   searches for them: the product must not offer one, a call must fail and
   run nothing, and the tool search must not find one. A third turn runs a
   web search in the sandboxed session: it must get to the fake search
   endpoint of the pod, with the key, and its result must come back.
3. **The trace test** ([`tests/test_traces.py`](tests/test_traces.py), CI
   only): a marker in the prompt, in a tool call and in the answer of the
   model must not get to the trace collector, and the spans of the turn
   must get there.

A mock model server ([`tests/mock-model/mock.py`](tests/mock-model/mock.py))
answers as the model. It asks for the tool calls of a plan, and it logs what
it received. The tests use fake values only.

### The test cluster

[`tests/kind/up.sh`](tests/kind/up.sh) makes it in the CI job: a kind cluster
with one node, Agent Sandbox from its release manifest, the OpenShell chart
of the pinned release (with the sandbox runtime at its digest and the
telemetry of OpenShell off), the mock and an OpenTelemetry Collector in the
namespace `test-support`, and the agent pod in the namespace `agent` (pod
security `restricted`). [`tests/kind/manifests.py`](tests/kind/manifests.py)
writes the manifests. Each kubectl and helm call names the kubeconfig file
of the test cluster. When a step fails, [`tests/kind/dump.sh`](tests/kind/dump.sh)
prints the pods, the events and the logs to the job log.

Never run the kind part on a workstation that runs a live cluster.
`bin/image-test` makes the cluster only when `CI=true` or
`IMAGE_TEST_KIND=1`.

## Workflow

This repo follows the app-repo standard in
[iT3E/app-repo-template](https://github.com/iT3E/app-repo-template), with
CI from [iT3E/github-workflows](https://github.com/iT3E/github-workflows);
`AGENTS.md` has the short version.

- Changes go through PRs, never straight to `main`. Merge only when every
  check is green (`gh-merge-safe.sh <pr> iT3E/tnwks-agent-image`).
- Two rulesets guard `main`. `main` asks for the checks. `review` asks
  for one approving review on the last push, and for the review of the code
  owners on the paths of `.github/CODEOWNERS`. A push dismisses the
  approvals. Admins, the release App and Renovate skip `review`.
- On a PR of the infra agent, the reviewer App of the merge check approves
  the head when the model passes it. Otherwise it leaves a comment review
  that says why the head goes to the owner. The tier file
  `.github/merge-tiers.toml` (read from `main`) sends the workflows,
  the merge and privacy rules, the agent instruction files, and the approval
  and seal plugins to the owner. The rest goes to the model, the
  `Dockerfile`, `patches/` and the plugin lists included: a release changes
  no live agent, and the owner merges the deploy in tnwks-ops.
  `.github/CODEOWNERS` lists the same paths.
- `task precommit:init` installs the hooks: betterleaks, the privacy
  denylist (staged files, git identity, commit message) and ruff format.
- Each PR adds a Changie fragment (`changie new`) or carries the
  `skip-changelog` label. Merging fragments cuts a release (`vX.Y.Z` tag,
  GitHub Release, image `:X.Y.Z`).
- Renovate keeps dependencies current. Patch, digest and non-0.x minor
  updates merge themselves once CI is green; majors wait for review on the
  Renovate Dashboard issue. Template releases arrive as their own
  `renovate/template` PRs.
