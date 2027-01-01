# Changelog

Notable changes to this repository, newest first. Each PR adds a Changie
fragment under `.changes/unreleased/`; merging to `main` releases them.

## v0.41.3 - 2027-01-01

### Fixed

* Dependency updates: fix(container): update image ghcr.io/openclaw/openclaw to v2026.12.27 (#117)

## v0.41.2 - 2027-01-01

### Fixed

* Dependency updates: fix(container): update image ghcr.io/openclaw/openclaw to v2026.12.26 (#116)

## v0.41.1 - 2026-12-31

### Fixed

* Dependency updates: fix(container): update image ghcr.io/openclaw/openclaw to v2026.12.25 (#108)

## v0.41.0 - 2026-12-31

### Changed

* The release test takes the latest GitHub release of OpenClaw as the limit, no longer the npm tag latest

## v0.40.0 - 2026-12-31

### Added

* The seal plugin makes database logins: a made target can have a fixed username beside its password, and each copy can have recipients of its own

## v0.39.0 - 2026-12-30

### Changed

* OpenClaw updates to stable releases only: Renovate takes no beta, and a test checks the version against the npm tag latest
* OpenClaw 2026.12.24, with the Talk mute patch rebased: muting cancels a pending chime, and screen readers hear the mute during a reply
* What goes into the image needs no code owner review: patches, build files, plugin lists and the Renovate config. The owner merges the deploy in tnwks-ops

## v0.38.1 - 2026-12-30

### Fixed

* A `host_call` of a read tool with an argument that the tool does not have (`connection` for `profile`), or with no profile where the read needs one, is refused with the right form and shows no approval card. Another profile and each write take the card as before. The description of the tool gives the exact form of a read.

## v0.38.0 - 2026-12-30

### Changed

* Dependency updates of the test cluster image, and a pinned Dockerfile syntax image
* A change of the Dockerfile goes to the model review and no longer needs a code owner review

### Fixed

* The upgrade test finds the last published release when newer ones have no image, so releases build again
* The code owner list names the seal plugin, as the tier file does, so the merge check can pass a pull request again

## v0.37.3 - 2026-12-29

### Fixed

* Dependency updates: fix(container): update image ghcr.io/openclaw/openclaw to v2026.12.22 (#107)

## v0.37.2 - 2026-12-28

### Fixed

* Dependency updates: fix(container): update image quay.io/ai-openshell/sandbox to v0.1.14 (#105)

## v0.37.1 - 2026-12-28

### Fixed

* The mute button of web Talk works in two more cases (patches/openclaw/). A voice change during a call started a new session with the microphone on: a muted microphone now stays muted. Split Talk (separate speech-to-text and text-to-speech) showed "Microphone muted" and went on listening: the mute now reaches the microphone of each turn. The series is one patch now, with tests for upstream; the image build does not run them.

## v0.37.0 - 2026-12-27

### Added

* The seal plugin (plugins/seal) and a pinned sops binary. The tool encrypts a store entry or a new random value into the SOPS files of a target, with public keys only, and returns paths, digests and a request ID. It is off until the agent config in ops names it.

## v0.36.0 - 2026-12-27

### Changed

* OpenClaw goes from 2026.12.14 to 2026.12.21, and Renovate updates it again. 2026.12.17 failed new and compacted sessions with HTTP 400 (openclaw/openclaw#228360); 2026.12.21 passed the same test in the lab. The patch series of patches/openclaw/ is rebased. The agent database moves to schema 48

## v0.35.1 - 2026-12-22

### Fixed

* The image goes back to OpenClaw 2026.12.14, because new and compacted sessions fail with HTTP 400 from 2026.12.15 on (openclaw/openclaw#228360). Renovate holds the pin until a stable release has the fix. The patch series of patches/openclaw/ (the mute button of web Talk calls) is the version made for 2026.12.14.

## v0.35.0 - 2026-12-21

### Added

* The release image builds on OpenClaw with the patch series of patches/openclaw/ (its README) applied to the upstream tag of the pin, pushed as ghcr.io/it3e/openclaw-patched:<version>-<series hash>. Every pull request re-applies the series, so an OpenClaw bump that conflicts fails CI instead of shipping without it. The first series adds a mute button to web Talk calls.

## v0.34.3 - 2026-12-21

### Fixed

* Dependency updates: fix(container): update image ghcr.io/openclaw/openclaw to v2026.12.17 (#95)

## v0.34.2 - 2026-12-21

### Fixed

* The lab build of OpenClaw takes the opt-in plugins of the upstream release image (OPENCLAW_EXTENSIONS diagnostics-otel and codex), so the image test of tnwks-agent-image-lab finds diagnostics-otel and the lab image is pushed.

## v0.34.1 - 2026-12-21

### Fixed

* The lab build gets PRIVACY_TERMS. lab.yaml now passes its secrets to the reusable lab-build.yaml (secrets: inherit): on the first push build the privacy gate of lab-build.yaml read an empty PRIVACY_TERMS and failed before any build.

## v0.34.0 - 2026-12-21

### Changed

* The lab builds by itself. lab.yaml runs on a push to main that changes lab/patches/, builds each POC whose series changed (every POC when the lab workflows change) through the reusable lab-build.yaml, one build per POC at a time, and keeps Run workflow for builds by hand.

## v0.33.1 - 2026-12-21

### Fixed

* Dependency updates: fix(container): update image quay.io/ai-openshell/sandbox to v0.1.13 (#88)

## v0.33.0 - 2026-12-21

### Added

* A lab build path for POC patches of OpenClaw (lab/README.md). The Dockerfile takes the product as the `PRODUCT_IMAGE` build argument, whose default is the pinned release, so the release build is unchanged. `lab/patches/` holds one `git format-patch` series per POC, and the manual workflow `lab.yaml` applies one to an upstream tag, builds `ghcr.io/it3e/openclaw-lab` from it and then `ghcr.io/it3e/tnwks-agent-image-lab` on top, both tagged `<poc>-<shortsha>`.

## v0.32.0 - 2026-12-20

### Changed

* The README describes the merge rules of main, the two rulesets, CODEOWNERS and the reviews of the reviewer App (design 0011 v1.3).

## v0.31.0 - 2026-12-20

### Added

* A CODEOWNERS file holds the owner-only paths of the tier file (design 0011 v1.3), so the ruleset of main can ask for the review of the owner on them.

## v0.30.0 - 2026-12-20

### Changed

* Template app-repo-template v0.20.3 (shared workflows v1.17.4), with the conflict in the release workflow resolved.

## v0.29.0 - 2026-12-19

### Changed

* README: how a pull request of the infra agent merges here (the owner review and the Merge gate of the tier file).

## v0.28.1 - 2026-12-19

### Fixed

* Release: the caller passes RELEASE_APP_PRIVATE_KEY by name again, so the release job in the environment release gets its key.

### Security

* The release job takes RELEASE_APP_PRIVATE_KEY from the environment release, which deploys from main only, instead of a repository secret (github-workflows v1.17.0).

## v0.28.0 - 2026-12-19

### Added

* The tier file of the merge check, .github/merge-tiers.toml: the paths that go to the owner, the content rules, and the prompt files of design 0011.

## v0.27.3 - 2026-12-19

### Fixed

* Dependency updates: fix(container): update image ghcr.io/openclaw/openclaw to v2026.12.16 (#76)

## v0.27.2 - 2026-12-18

### Fixed

* Dependency updates: fix(container): update image ghcr.io/openclaw/openclaw to v2026.12.15 (#74)

## v0.27.1 - 2026-12-18

### Security

* The workflow Required checks posts "Required checks (shadow)" through the GitHub App tnwks-required-checks on each pull request, from the jobs of the required checks (shadow mode, required by no ruleset), with github-workflows v1.16.1.

## v0.27.0 - 2026-12-18

### Changed

* host-approval: with `watcherTools` set, an `automations` remove of a job that the scheduler holds as a watcher (a trigger script, an agentTurn payload, a watcher session target, no declarationKey, the same agent) runs with no card. The plugin registers a service that reads the job through the Gateway scheduler (`getCron().list`); with no scheduler the call takes the card. An update beyond a pause now runs with no card only on a job the scheduler holds as a watcher, so a full restated watcher shape can no longer rewrite another job without a card.

## v0.26.1 - 2026-12-17

### Fixed

* Dependency updates: fix(container): update image ghcr.io/openclaw/openclaw to v2026.12.14 (#71)

## v0.26.0 - 2026-12-17

### Changed

* host-approval: with `watcherTools` set, an `automations` update that only sets `enabled: false` on a job runs with no card, and a watcher add may carry its `position` in a plan of several names. Enabling a job still restates the whole watcher or takes the card.

## v0.25.0 - 2026-12-17

### Added

* host-approval: new `watcherTools` key. With it, `automations` calls that only read the scheduler, or that add or update a condition watcher (agent turn in this session or an isolated one, every/cron/at schedule, no delivery, toolsAllow of "*" and the listed read tools), run with no card. Remove, manual runs, command and script payloads, stream and exit schedules, other sessions and deliveries keep the card. Off by default.

## v0.24.0 - 2026-12-17

### Changed

* host-approval: new `readTools` key. The read tools it names (a subset of read-command, sftp-list, sftp-download, list-connections, list-sessions, read-session-output) run with no card on the read profile; every write still asks. Empty by default, so behaviour is unchanged until a config opts in.

## v0.23.0 - 2026-12-17

### Changed

* Renovate proposes OpenClaw base image updates as soon as they are released instead of in the weekly window; they are still reviewed.

## v0.22.2 - 2026-12-17

### Fixed

* Dependency updates: fix(container): update image ghcr.io/openclaw/openclaw to v2026.12.13 (#67)

## v0.22.1 - 2026-12-16

### Fixed

* Dependency updates: fix(container): update image ghcr.io/openclaw/openclaw to v2026.12.12 (#65)

## v0.22.0 - 2026-12-16

### Changed

* The host approval plugin takes approvals.plugin.mode "session" with no targets when web approver devices are set, so each approval card shows only in the session that asked and is not also sent to the approval channel

## v0.21.0 - 2026-12-14

### Changed

* OpenClaw 2026.12.10
* The host approval check gives the browser device of the Control UI the auto-approve scopes of ops (no operator.approvals) and checks that it can neither list nor decide a pending approval of the direct chat, and that nothing runs

### Removed

* The Renovate hold on OpenClaw updates. Milestone M4 of effort 0007 in tnwks-coe is reached, so an OpenClaw update no longer waits for an approval on the Renovate Dashboard

## v0.20.1 - 2026-12-14

### Fixed

* Dependency updates: fix(container): update image quay.io/ai-openshell/sandbox to v0.1.12 (#61)

## v0.20.0 - 2026-12-07

### Added

* ClawHub plugins: clawhub-plugins.txt pins a plugin that is on ClawHub only by version and artifact sha256; the build downloads, checks and installs it in /opt/openclaw/plugins. First one: better-prompt 0.2.3 (the Better button of the Control UI composer), at /opt/openclaw/plugins/node_modules/@obviyus/better-prompt

## v0.19.0 - 2026-12-07

### Changed

* OpenShell 0.1.10: the sandbox anchor comes from quay.io/ai-openshell/sandbox and the CLI from the ai-openshell/openshell release (both moved at 0.1.10), and the test cluster installs the chart from oci://quay.io/ai-openshell/charts/openshell. The 0.1.10 CLI can configure a github-app provider, for GitHub App tokens that the gateway mints.

## v0.18.0 - 2026-12-06

### Added

* skill workshop review per chat: a pod with TNWKS_SKILL_WORKSHOP_REVIEW_PER_SESSION=1 starts a background review when its own chat is idle, not only when the whole gateway is; unset, the product behaves as released

## v0.17.0 - 2026-12-05

### Added

* skill workshop in sandboxed runs: a pod with TNWKS_SKILL_WORKSHOP_SANDBOXED=1 gets the skill_workshop tool and the background review in its sandboxed runs; unset, the product behaves as released

## v0.16.1 - 2026-12-05

### Fixed

* host-approval: host_call puts its result text in the details too, so a Code Mode cell (which gets the details of a tool, not its content) sees the output; the result cap cuts that text as it cuts the content.

## v0.16.0 - 2026-12-05

### Added

* host-approval: a host_call tool in the host mode. It runs one tool of the host server for a turn that the host__ tools do not reach (the web UI, which has no sender ID, so the product resolves no host server connection for it). The hook decides each host_call as the host__ call it names: the same card, a listed read runs at once, and a turn that is not the approver (on his channel, or the web UI with webApproverId or a listed device) is refused. A call of the agent in a webAgentTurnSessions session stays refused. The tool speaks MCP over streamable HTTP to mcpUrl with the key of mcpKeyEnv; ops must allow host_call for the agent.

## v0.15.0 - 2026-12-05

### Added

* host-approval: webAgentTurnSessions, a list of session keys. A web turn with no sender ID and no device in a listed session (a turn that the agent starts itself, as the end of a sub-agent or the wake of a watcher) gets a card for a promptTools tool, as a turn of the approver does; a host server call of such a turn stays refused. The list needs webApproverDeviceIds.

## v0.14.0 - 2026-12-05

### Added

* pause: a new own plugin. The pause tool waits 1 to maxSeconds seconds (55 by default) in the gateway with no workspace access, so it holds no sandbox lease, and a before_tool_call hook refuses an exec that sleeps sleepLimitSeconds (5 by default) or longer, or sleeps in a while or until loop, and names the pause tool. In the mirror mode each exec holds the workspace lease of the agent until it ends, so a poll loop of exec sleep made the tools of every other session wait. The image holds it in /opt/openclaw/local-plugins/pause; ops loads it.

## v0.13.0 - 2026-12-02

### Added

* OpenClaw 2026.12.1. host-approval: an optional host-mode key webApproverDeviceIds (at most 8 paired device IDs of the approver) counts a web UI turn whose requester.deviceId is listed as a turn of the approver; no other device ID counts. With a list that is not empty, the product config may set approvals.plugin.mode "both" (the card also in the session that asked); the targets stay the approver only, and the mode is "targets" otherwise. At 2026.12.1 the hook of an MCP tool gets no requester and the host server resolver gets no device, so host tools stay on the approver's channel. The stopped-turn shape line adds hasRequesterDeviceId.

## v0.12.0 - 2026-12-02

### Added

* host-approval: log the shape of a turn that the requester check stops (ctx and requester key names, channel, trigger, hasSenderId/hasDeviceId), and of a turn that gets no host server connection. Key names and booleans only, never an ID value. Decisions are unchanged.

## v0.11.0 - 2026-12-02

### Added

* host-approval: an optional host-mode key webApproverId (a Gateway profile ID) counts a web UI turn whose requester is that profile as a turn of the approver, so ask tools and host tools can ask from the web UI. Approval cards still go to Telegram only, and answers are still taken there only. Unset changes nothing. A refusal of the requester check now says why (no requester, a web UI sender that is not webApproverId, or webApproverId not set).

## v0.10.0 - 2026-12-01

### Added

* host-approval: an optional resultCaps config, per agent, cuts a long text result of a listed tool to its start and its end with one note (the original size and how to read the rest), in the next model request of the run and in the stored transcript, and with allToolsMaxChars a larger limit on each other tool, under the 50,000 characters at which the model engine saves a result to a file of its own. Off unless set.

## v0.9.0 - 2026-12-01

### Changed

* OpenClaw 2026.11.13. Later OpenClaw updates still wait for an approval on the Renovate Dashboard until milestone M4 of effort 0007 in tnwks-coe

## v0.8.0 - 2026-11-30

### Added

* host-approval: the household mode takes an alwaysAskTools list (exact names or patterns) whose tools ask a human in each session of each agent, and reads the tool name of an MCP catalog ID of the tool search.

## v0.7.0 - 2026-11-30

### Added

* The household mode of the approval plugin (mode "household"): a finance write asks for an allow-once only in a direct chat session of an adult, a sessions_send answer of finance or health marks the session and has a fixed shape (answer, kind, sources), and after a mark each outward send tool asks. Each ask offers allow-once and deny only. The README names each config key

## v0.6.0 - 2026-11-30

### Changed

* OpenClaw 2026.11.12. Each later OpenClaw update waits for an approval on the Renovate Dashboard until milestone M4 of effort 0007 in tnwks-coe

## v0.5.4 - 2026-11-27

### Fixed

* Dependency updates: fix(container): update image ghcr.io/openclaw/openclaw to v2026.11.10 (#27)

## v0.5.3 - 2026-11-27

### Fixed

* The official plugins install from the npm registry with an "npm:" spec, in the build and in the official plugins step of the pod: from OpenClaw 2026.11.10 the installer takes a bare package name from ClawHub and refuses --pin for it

## v0.5.2 - 2026-11-26

### Fixed

* The host approval plugin runs the browser form tools of promptTools only in a turn of the approver on his channel, with the same requester check as the host tools; a turn of the web UI, of a group or of a job is refused before a card

## v0.5.1 - 2026-11-23

### Fixed

* Dependency updates: fix(container): update image ghcr.io/nvidia/openshell/sandbox to v0.1.9 (#26)

## v0.5.0 - 2026-11-22

### Added

* The host approval plugin (plugins/host-approval) in /opt/openclaw/local-plugins/host-approval, read only, with its unit tests in the build; the agent config loads it with plugins.load.paths and plugins.entries.host-approval. Its update check is in tests/host-approval-check and is switched off in bin/image-test until the host server has a release

## v0.4.1 - 2026-11-16

### Fixed

* Dependency updates: fix(container): update image ghcr.io/nvidia/openshell/sandbox to v0.1.8 (#16)

## v0.4.0 - 2026-11-15

### Changed

* The Brave plugin is a verified official install, so that web_search works in a sandboxed session: the image holds it in an npm cache, not at /opt/openclaw/plugins/node_modules/@openclaw/brave-plugin, and the new official plugins step (install-official-plugins, an init container before doctor) installs it in the state directory with no network, again at each start, and stops the start for any other plugin in the state. This changes the image contract. Remove the Brave path from plugins.load.paths. The tool test runs a web search in a sandboxed session

## v0.3.0 - 2026-11-15

### Added

* The Brave plugin (@openclaw/brave-plugin, at the release of the product) for the web_search tool; it reads its key from BRAVE_API_KEY, and the image test runs one search against a fake endpoint

## v0.2.1 - 2026-11-15

### Security

* bin/privacy-check reads the denylist in two forms: the plain list, and one opaque line that `bin/privacy-check --encode` makes from it. A value that reads as neither stops the check with exit 2. Hits print as "hit: <where>" with every term in it replaced by "[term]", case is ignored outside ASCII too whatever the locale, paths print as they are rather than as escapes, no term number and no count, and a failed search stops the check instead of passing it. The same files as the next app-repo-template release.

## v0.2.0 - 2026-11-12

### Changed

* The tool test checks that the tools that are on by default and that the config denies (code_execution, file_fetch, file_write, dir_list, dir_fetch) are not available to a turn

### Removed

* The Claude CLI runtime test and its test layer, the sandbox_exec plugin spike and the bridge spike: the image holds no Claude Code and no plugin for a shell tool, and the model bridge has its own repository

## v0.1.0 - 2026-11-11

### Added

* The derived image of the agent platform: OpenClaw 2026.11.3 with the OpenShell 0.1.7 CLI and the openshell and signal plugins, the image contract, and the image test, the tool test and the trace test that gate each release
