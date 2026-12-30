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
| `0001-feat-ui-mute-the-microphone-during-a-browser-Talk-ca.patch` | A web Talk call can not mute the microphone without ending the call. The Mute microphone / Unmute microphone button of the Talk composer disables the audio tracks of the microphone stream, so the call stays connected and sends silence. The mute stays on over a voice change and in split Talk, where each turn opens its own microphone. | [openclaw#234533](https://github.com/openclaw/openclaw/pull/234533), open | The lab POC `pwa-talk-mute`, then one patch with tests. Since v2026.12.24 it is the net change of the upstream pull request, without its docs line |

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
- A change here goes to the model review (`.github/merge-tiers.toml`). The
  owner merges the deploy of the image in tnwks-ops.
