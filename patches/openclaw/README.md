# The patches of OpenClaw

The release image builds on OpenClaw with this series applied: a
`git format-patch` series (`0001-<subject>.patch`, ...), applied in name
order with `git am` to the upstream tag of the release the Dockerfile pins
(`v<version>` of the default of `PRODUCT_IMAGE`). There is no fork of
openclaw/openclaw. [README.md](../../README.md), "The patches of the
product", has the build.

Each patch stays here only until upstream ships the change. Keep the table
current: why the patch exists, its upstream pull request once it is open,
and when it goes.

## The series

| Patch | Why | Upstream | Since |
| --- | --- | --- | --- |
| `0001-feat-ui-mute-the-microphone-of-a-web-Talk-call.patch` | A web Talk call can not mute the microphone without ending the call. The input owner disables the audio tracks of its one stream, so every transport sends silence and the call stays connected. | Not opened yet: after a soak in prod | The lab POC `pwa-talk-mute`, the same files, on v2026.12.14 |
| `0002-feat-ui-a-mute-button-in-the-web-Talk-composer.patch` | The Mute microphone / Unmute microphone button of the Talk composer, and the "Microphone muted" status, on top of 0001. | The same pull request as 0001 | As 0001 |

The pin is on hold at 2026.12.14 (openclaw/openclaw#228360,
`.github/renovate.json5`), so the series is the one made for that tag. On
v2026.12.16 and v2026.12.17 it needs a rebase: v0.35.0 of this repository
has that version of the files.

## Rules

- **Remove a patch when upstream ships it.** The bump to the release that
  has the change fails the `openclaw check` (the patch no longer
  applies): remove the patch and its row in that pull request. Remove a
  patch that is no longer wanted the same way.
- **Rebase on a bump.** When a Renovate bump of OpenClaw fails the check,
  rebase the series on the new tag in that pull request
  ([lab/README.md](../../lab/README.md), "Rebase on a new release", with
  this directory as the target). Never merge a bump with the check red:
  the release would not build.
- **An empty series** (this README only) builds nothing, and the release
  image builds on the upstream pin as before.
- **Public:** the series goes into a public image. The author lines, the
  messages and the code follow the privacy rules of
  [AGENTS.md](../../AGENTS.md), and `bin/privacy-check` reads these files.
- A change here goes to the owner (`.github/merge-tiers.toml`).
