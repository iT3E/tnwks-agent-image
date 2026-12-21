# AGENTS.md

How to work in this repo. It follows the app-repo standard in
[iT3E/app-repo-template](https://github.com/iT3E/app-repo-template), which
manages most of the repo setup (`.copier-answers.yml` lists the release);
tnwks-ops is the reference for anything not covered there.

## What this is

The derived image of the tnwks agent platform (effort 0003 in tnwks-coe,
workstream WS2): OpenClaw at a pinned release and digest, the OpenShell CLI
of the pinned OpenShell release, and the plugins of `plugins.txt`. CI builds
the image `ghcr.io/it3e/tnwks-agent-image`, which is public. tnwks-ops runs
it as the agent pod of each trust domain, pinned by `:<version>@sha256`.
`README.md` has the image contract that tnwks-ops builds against.

- **Nothing of a trust domain goes in the image:** no config, no workspace,
  no instruction file, no state, no secret, no household name or address,
  in a file or a label. `tests/test_image.py` checks the paths.
- **A change to the image contract** (a path, the user, the command, an env
  var name) is a breaking change for tnwks-ops: a `Breaking` fragment, and
  the README table in the same PR.
- **The tests** are Python with the standard library only. The Docker part
  runs locally (`task test`). The tool test and the trace test run on a
  kind cluster in CI only. Never make a local cluster: the workstation
  runs a live cluster, and its default kubectl context is production.
- **A new tool in a product update** fails the tool test. Check where the
  tool runs (sandbox or host) before you add it to the list in
  `tests/test_tools.py`.
- `python3 -m compileall` and `ruff format` (the hook) cover the Python.
  `shellcheck` the scripts in `bin/` and `tests/kind/`.

## Change workflow

- Every change goes through a PR, squash-merged. Never push to `main`.
  GitHub Free has no rulesets on private repos, so nothing enforces this
  except you: merge with `gh-merge-safe.sh <pr> iT3E/<this repo>`, which
  refuses unless every check passed. Renovate merges its own PRs only when
  every check is green (`ignoreTests: false`).
- Install the hooks once per clone: `task precommit:init`.
- Add a Changie fragment (`changie new`, under `.changes/unreleased/`) or
  label the PR `skip-changelog` (docs, CI-only, chores). Merging fragments
  cuts a release: `release.yaml` tags `vX.Y.Z` and builds `:X.Y.Z`. Kinds:
  Fixed/Security are a patch, Added/Changed/Deprecated/Removed a minor,
  Breaking a major.
- Renovate PRs carry no fragment. A merged one that changed what goes into
  the image (dependencies, the Dockerfile) releases a patch by itself
  (`auto-fragment`, "Dependency updates"); template and CI-only updates
  release nothing. A PR by a person always brings its own fragment.
- Image tags: only a release tag pushes, as `:<version>` and
  `:sha-<short>`; `main` builds without pushing. tnwks-ops pins
  `:<version>@sha256`, so a release reaches the cluster only when a
  tnwks-ops PR moves that pin.
- The lab ([`lab/README.md`](lab/README.md)): `lab.yaml` runs on a push to
  main that changes `lab/patches/` (or by hand from main) and, through
  `lab-build.yaml`, pushes only `<poc>-<shortsha>` tags of `openclaw-lab` and
  `tnwks-agent-image-lab`, never this image and never a release tag.
- The patches of the product (`patches/openclaw/`, its README): every
  build applies the series to the upstream tag of the pin (`openclaw
  check`), and a release builds on the patched OpenClaw. A Renovate bump
  of OpenClaw whose series no longer applies fails: rebase the series in
  that PR (`lab/README.md`, "Rebase on a new release").
- Checks: `build.yaml` (compileall, the Docker build and its tests, the openclaw check), `privacy`, `betterleaks`, `changelog`,
  `actionlint` (workflow changes only), and the labeler. Locally: `task test`.
  `image-age.yaml` runs `bin/image-age` each day: it fails when a newer
  stable OpenClaw release is more than 14 days old (README).
- The workflows are thin callers of the reusable workflows in
  iT3E/github-workflows, pinned by the template, and the files listed in
  app-repo-template's README are managed by Copier. Change them there; a
  template release reaches this repo as a
  `copier update` PR (Renovate, label `renovate/template`, merged by
  Renovate when green, or `task template:update`). A local edit to a managed file survives
  updates, but keep those rare.

## Privacy

The image is public, and the same rules as tnwks-ops apply here: no family
names (first names, nicknames, surname), personal email addresses, schools,
ages, addresses or anything else that says who is who. That covers files,
paths, commit messages, your git identity, PR and issue titles and bodies,
comments and reviews.

- `bin/privacy-check` checks the tnwks-ops denylist. CI reads it from the
  `PRIVACY_TERMS` secret (`task privacy:sync` refreshes it); locally it
  reads `$PRIVACY_TERMS` or a tnwks-ops checkout at `../tnwks-ops`.
- Before posting a PR body, comment or review, write it to a file, run
  `bin/privacy-check --text < file`, and post with `--body-file`.
- Exceptions (`.github/privacy-allow`, `privacy:allow` on a line) are the
  owner's call. Don't add one to get a PR through.
- Never put a credential in a file or doc. Secrets are SOPS Secrets in
  tnwks-ops and reach the service as env vars.

## Writing

Plain prose, short sentences. No emdashes in new prose (use a comma, colon
or parentheses). No AI attribution (a tool's co-author trailer, a "generated
with" line or a tool's link) in commits, PR titles or bodies, or comments:
`bin/privacy-check` fails them.
