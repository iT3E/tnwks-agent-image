# The lab

The lab builds proofs of concept (POCs) of OpenClaw changes for the
agents-lab trust domain. A POC is a series of patches on the OpenClaw
release that prod runs. The series lives here, as files: there is no fork of
openclaw/openclaw. The workflow [`lab.yaml`](../.github/workflows/lab.yaml)
fetches the upstream tag, applies the series and builds the images
([README.md](../README.md), "The lab image").

## The layout

- `lab/patches/<poc>/`: one directory per POC, named after the POC. It
  holds a `git format-patch` series (`0001-<subject>.patch`,
  `0002-<subject>.patch`, ...), which `git am` applies in name order. A
  directory with a `.gitkeep` only is a POC whose series is not written
  yet, and the workflow stops on it.
- The POCs now: `pwa-talk-mute`, `pwa-talk-persist`,
  `session-color-tool` and `stock`. `stock` adds one text file and changes no
  code, so it applies to every tag: use it by hand, with the tag as
  `upstream_ref`, to test an upstream release in the lab as it is.
  A new POC is a new directory. A POC that is done
  (released upstream, or dropped) goes with its directory.

## The base

Every series applies to the upstream tag of the release that prod's product
image is built from, now `v2026.12.14`. Two places in `lab.yaml` name
it: `UPSTREAM_REF` of the `plan` job, for push builds, and the default of
the input `upstream_ref`, for builds by hand. When prod moves to another
release, rebase each series on the new tag and move both in the same pull
request. The pin of the Dockerfile (`PRODUCT_IMAGE`) can be
ahead of prod: prod moves only when a tnwks-ops pull request moves its pin.

## Run a POC

The lab builds by itself. A push to main that changes
`lab/patches/<poc>/` (the merge of a pull request) runs `lab.yaml`: its
`plan` job lists the POCs whose directory changed, and builds each one
through [`lab-build.yaml`](../.github/workflows/lab-build.yaml), one build
per POC at a time. A change of `lab.yaml` or `lab-build.yaml` builds every
POC that has a series; a directory with no `.patch` file builds nothing. A
push build applies the series to the tag in `UPSTREAM_REF` of the `plan`
job. So iterating on a POC is: change the series in a pull request, merge
it, and take the digests from the summary of the run. A failed build runs
again with Re-run failed jobs.

By hand, Actions, Lab, Run workflow, from main, with `poc` (the directory
name) and `upstream_ref`, builds one POC at any tag. The lab runs from main
only: both images are public, and the privacy check before the push reads
its terms from the environment privacy. So a series reaches main through a
reviewed pull request first.

- The `openclaw` job applies the series to the tag and builds upstream's
  own Dockerfile. It pushes `ghcr.io/it3e/openclaw-lab:<poc>-<shortsha>`.
- The `image` job builds this repository's image on that one (the build
  argument `PRODUCT_IMAGE`, by digest), runs `bin/image-test` on it, and
  then pushes `ghcr.io/it3e/tnwks-agent-image-lab:<poc>-<shortsha>`.
- `<shortsha>` is the first 7 characters of the patched OpenClaw commit.
  `git am` runs with a fixed committer and takes the author date as the
  commit date, so the same tag and series give the same commit, and the
  same image tag. A change of this repository alone keeps the tag, so pin
  each image by the digest that the job summary lists.
- Never `latest` and never a version tag: those name releases.

## Write a series

Work in a shallow fetch of the tag, on a workstation or a runner. Never
clone openclaw/openclaw in an agent sandbox: the full repository is about
21 GB.

```sh
git init openclaw && cd openclaw
git fetch --depth 1 https://github.com/openclaw/openclaw.git tag v2026.12.14
git switch -c poc v2026.12.14
# an existing series first, if there is one
git am --3way ../tnwks-agent-image/lab/patches/<poc>/*.patch
# edit, test, commit: one commit per step, its subject says what it does
rm -f ../tnwks-agent-image/lab/patches/<poc>/*.patch
git format-patch --zero-commit --no-signature \
  -o ../tnwks-agent-image/lab/patches/<poc> v2026.12.14
```

The series is public: the author lines, the commit messages and the code
follow the privacy rules of [AGENTS.md](../AGENTS.md). Commit as the bot or
another identity that names no person. `bin/privacy-check` reads the patch
files like any other file.

## Rebase on a new release

```sh
git fetch --depth 1 https://github.com/openclaw/openclaw.git tag v2026.12.14 tag <new tag>
git switch -c poc-rebase <new tag>
git am --3way ../tnwks-agent-image/lab/patches/<poc>/*.patch
# on a conflict: fix it, git add, git am --continue
rm -f ../tnwks-agent-image/lab/patches/<poc>/*.patch
git format-patch --zero-commit --no-signature \
  -o ../tnwks-agent-image/lab/patches/<poc> <new tag>
```

`--3way` needs the old tag too, which the fetch above brings. Then run
the lab with `upstream_ref` set to the new tag.

## Ship a POC in the release image

A POC that should reach prod before upstream takes it moves to the series
of the release image, [`patches/openclaw/`](../patches/openclaw) (its
README): rebased on the tag of the Dockerfile pin, with a row in that
README on why it is there. The release build applies it the same way
(`openclaw-build.yaml`). `pwa-talk-mute` ships there, now with the
same files as here: the pin and the lab's base are both v2026.12.14.

## Promote a POC upstream

A POC that works becomes a pull request to openclaw/openclaw. GitHub opens
such a pull request from a fork, so the account that opens it needs its own
fork of openclaw/openclaw. That fork is created at promotion time, on that
account, and not before: the lab needs none.

1. Rebase the series on upstream `main` (not the release tag), and follow
   upstream's contributing guide (tests, changelog, commit style).
2. Push it to a branch of the fork, and open the pull request to
   `openclaw/openclaw` `main`.
3. Keep the POC directory while the pull request is open. When a release
   has the change and prod runs that release, delete the directory.
