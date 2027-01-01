# syntax=docker/dockerfile:1@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183

# The derived image of the tnwks agent platform: OpenClaw at one release, the
# OpenShell CLI, the plugins of plugins.txt and clawhub-plugins.txt, and the
# npm cache of the plugins of official-plugins.txt. One image serves the agent
# pod of each trust domain. Nothing of a trust domain is in it: no config, no
# workspace, no state and no secret. Those come from the ops repository and
# from the state volume at run time. README.md has the image contract.

# The product, at one release and its digest. Renovate moves the tag and the
# digest together: it reads this default through the FROM below and rewrites
# this line. A patch release merges when CI is green; a new monthly line waits
# for the owner. With a series in patches/openclaw/, the release build
# passes PRODUCT_IMAGE: OpenClaw of this release's tag with the series
# applied (openclaw-build.yaml, patches/openclaw/README.md). With none, it
# builds on this pin. The lab passes its own image (lab/README.md).
ARG PRODUCT_IMAGE=ghcr.io/openclaw/openclaw:2026.12.27@sha256:d79d3e568b873ffb5980f8938b0eb21cd9082bde30104c8d057a6143971e8033
FROM ${PRODUCT_IMAGE} AS product

# The sandbox layer, at one OpenShell release and its digest. This image is
# the trusted runtime of a sandbox, and its binary reports the release. The
# CLI below comes from the same release, and the test cluster of CI runs the
# chart of the same release. So one Renovate update moves all three.
# From 0.1.10 OpenShell publishes its images on quay.io/ai-openshell and its
# releases on github.com/ai-openshell/openshell.
FROM quay.io/ai-openshell/sandbox:0.1.14@sha256:a8eca740f677d1ca166bb9862a86f903e3f17eb02f83f11c427c78d9e4f9200d AS openshell-release

# ---- the OpenShell CLI ----
# The OpenClaw plugin calls the CLI to make a sandbox and to reach it over SSH.
# It is the static build from the GitHub release of the same version, checked
# against the checksum file of that release.
FROM product AS openshell-cli
USER root
RUN --mount=type=bind,from=openshell-release,source=/openshell-sandbox,target=/tmp/openshell-sandbox \
    set -eu; \
    version="$(/tmp/openshell-sandbox --version | awk '{print $2}')"; \
    case "$(uname -m)" in \
      x86_64) arch=x86_64 ;; \
      aarch64) arch=aarch64 ;; \
      *) echo "unsupported architecture: $(uname -m)" >&2; exit 1 ;; \
    esac; \
    base="https://github.com/ai-openshell/openshell/releases/download/v${version}"; \
    file="openshell-${arch}-unknown-linux-musl.tar.gz"; \
    mkdir -p /tmp/cli /out; \
    cd /tmp/cli; \
    curl -fsSL --retry 3 -o "${file}" "${base}/${file}"; \
    curl -fsSL --retry 3 -o checksums.txt "${base}/openshell-checksums-sha256.txt"; \
    grep -E "  ${file}\$" checksums.txt | sha256sum -c -; \
    tar -xzf "${file}" -C /out openshell; \
    test "$(/out/openshell --version | awk '{print $2}')" = "${version}"; \
    printf '%s %s\n' "${version}" "$(sha256sum "${file}" | awk '{print $1}')" > /out/openshell.release

# ---- the plugins ----
# Each package of plugins.txt, at the release of the product. The npm
# registry does not let a version change after it is published. The lock
# file of the install stays in the image as the record of each package.
# Each plugin of clawhub-plugins.txt comes from ClawHub at its own version:
# the build downloads its artifact, the npm-pack tarball, stops when its
# sha256 is not the one of the list, and installs it with the others. The
# tarballs stay in /opt/openclaw/plugins/clawhub, which the lock file names.
FROM product AS plugins
USER root
COPY plugins.txt clawhub-plugins.txt /tmp/
RUN set -eu; \
    version="$(node -p "require('/app/package.json').version")"; \
    specs="$(sed -e 's/#.*//' -e 's/[[:space:]]//g' /tmp/plugins.txt | grep -v '^$' | sed "s/\$/@${version}/")"; \
    mkdir -p /opt/openclaw/plugins/clawhub; \
    cd /opt/openclaw/plugins; \
    sed -e 's/#.*//' /tmp/clawhub-plugins.txt | while read -r package pversion sha256; do \
        [ -n "${package}" ] || continue; \
        file="clawhub/$(printf '%s' "${package}" | sed -e 's/^@//' -e 's|/|-|')-${pversion}.tgz"; \
        node -e 'const [p, v, f] = process.argv.slice(1); \
          const u = "https://clawhub.ai/api/v1/packages/" + encodeURIComponent(p) + \
            "/versions/" + encodeURIComponent(v) + "/artifact/download"; \
          fetch(u).then(async (r) => { \
            if (!r.ok) throw new Error(u + ": HTTP " + r.status); \
            require("fs").writeFileSync(f, Buffer.from(await r.arrayBuffer())); \
          }).catch((e) => { console.error(String(e)); process.exit(1); });' \
          "${package}" "${pversion}" "${file}"; \
        printf '%s  %s\n' "${sha256}" "${file}" | sha256sum -c -; \
    done; \
    clawhub="$(find clawhub -name '*.tgz' | sort | sed 's|^|./|')"; \
    printf '{"name":"tnwks-agent-plugins","private":true}\n' > package.json; \
    npm install --omit=dev --omit=peer --ignore-scripts --no-audit --no-fund \
      --save-exact --cache /tmp/npm-cache ${specs} ${clawhub}; \
    rm -rf /tmp/npm-cache; \
    ln -s /app node_modules/openclaw; \
    chmod -R a+rX,go-w /opt/openclaw/plugins

# ---- the official plugins ----
# Each package of official-plugins.txt, at the release of the product, in an
# npm cache. The pod installs them from this cache with the installer of the
# product, with no network (image/install-official-plugins): that install
# makes each one a verified official install. This stage runs the same
# installer, with the network, so that the cache holds each request it makes.
# "npm:" names the npm registry: the product takes a bare package name from
# ClawHub.
FROM product AS official-plugins
USER root
COPY official-plugins.txt /opt/openclaw/official-plugins.txt
RUN set -eu; \
    version="$(node -p "require('/app/package.json').version")"; \
    mkdir -p /opt/openclaw/npm-cache /tmp/seed; \
    printf 'cache=/opt/openclaw/npm-cache\n' > /tmp/npmrc; \
    printf '{}\n' > /tmp/seed/openclaw.json; \
    sed -e 's/#.*//' /opt/openclaw/official-plugins.txt | while read -r id package; do \
      [ -n "${id}" ] || continue; \
      OPENCLAW_STATE_DIR=/tmp/seed OPENCLAW_CONFIG_PATH=/tmp/seed/openclaw.json \
      NPM_CONFIG_USERCONFIG=/tmp/npmrc OPENCLAW_NO_AUTO_UPDATE=1 DO_NOT_TRACK=1 \
        node /app/openclaw.mjs plugins install "npm:${package}@${version}" --pin --no-enable; \
    done; \
    rm -rf /tmp/seed /tmp/npmrc /opt/openclaw/npm-cache/_logs \
      /opt/openclaw/npm-cache/_update-notifier-last-checked; \
    chmod -R a+rX,go-w /opt/openclaw/npm-cache

# ---- the host approval plugin ----
# Our one own plugin (plugins/host-approval; Design Doc of effort 0003,
# section 4.2.6, "The prompt, our one own part"). Its unit tests run here
# with the node of the product. A red test, no test file, or no passed test
# stops the build. The image
# gets the plugin without its tests, owned by root and read only. The agent
# config in ops names it: plugins.load.paths holds
# /opt/openclaw/local-plugins/host-approval, and plugins.entries.host-approval
# (with enabled and its config) is the control of its load.
FROM product AS host-approval
USER root
COPY plugins/host-approval /tmp/host-approval
RUN set -eu; \
    cd /tmp/host-approval; \
    ls test/*.test.js >/dev/null; \
    node --test --test-reporter=tap test/*.test.js > /tmp/unit-tests.tap 2>&1 \
      || { cat /tmp/unit-tests.tap; exit 1; }; \
    cat /tmp/unit-tests.tap; \
    grep -Eq '^# pass [1-9]' /tmp/unit-tests.tap; \
    grep -Eq '^# fail 0$' /tmp/unit-tests.tap; \
    rm /tmp/unit-tests.tap; \
    mkdir -p /opt/openclaw/local-plugins/host-approval; \
    cp cap.js host-call.js household.js index.js lib.js openclaw.plugin.json package.json /opt/openclaw/local-plugins/host-approval/; \
    chown -R root:root /opt/openclaw/local-plugins; \
    chmod -R a+rX,go-w /opt/openclaw/local-plugins

# ---- the pause plugin ----
# Our second own plugin (plugins/pause): the pause tool, which waits in the
# gateway with no sandbox lease, and a hook that refuses an exec that sleeps.
# The same build rules as the host approval plugin: its unit tests run here
# with the node of the product, a red test, no test file, or no passed test
# stops the build, and the image gets the plugin without its tests, owned by
# root and read only. The agent config in ops names it: plugins.load.paths
# holds /opt/openclaw/local-plugins/pause, and plugins.entries.pause is the
# control of its load.
FROM product AS pause
USER root
COPY plugins/pause /tmp/pause
RUN set -eu; \
    cd /tmp/pause; \
    ls test/*.test.js >/dev/null; \
    node --test --test-reporter=tap test/*.test.js > /tmp/unit-tests.tap 2>&1 \
      || { cat /tmp/unit-tests.tap; exit 1; }; \
    cat /tmp/unit-tests.tap; \
    grep -Eq '^# pass [1-9]' /tmp/unit-tests.tap; \
    grep -Eq '^# fail 0$' /tmp/unit-tests.tap; \
    rm /tmp/unit-tests.tap; \
    mkdir -p /opt/openclaw/local-plugins/pause; \
    cp index.js lib.js openclaw.plugin.json package.json /opt/openclaw/local-plugins/pause/; \
    chown -R root:root /opt/openclaw/local-plugins; \
    chmod -R a+rX,go-w /opt/openclaw/local-plugins

# ---- sops ----
# The static binary of one sops release, for the seal plugin below. The two
# checksums come from the checksums file of that release. A new version changes
# all three lines: with an old checksum the build stops.
FROM product AS sops
ARG SOPS_VERSION=3.13.3
ARG SOPS_SHA256_AMD64=e5bec3346a873ae91d871550f3e698c1aad962aff462a080e40f25fde17fef6b
ARG SOPS_SHA256_ARM64=53b0abacd38ef1b12a66d6c100956691b9cefce018d91f81e73ddf7438b94d77
USER root
RUN set -eu; \
    case "$(uname -m)" in \
      x86_64) arch=amd64; sum="${SOPS_SHA256_AMD64}" ;; \
      aarch64) arch=arm64; sum="${SOPS_SHA256_ARM64}" ;; \
      *) echo "unsupported architecture: $(uname -m)" >&2; exit 1 ;; \
    esac; \
    mkdir -p /out; \
    curl -fsSL --retry 3 -o /out/sops \
      "https://github.com/getsops/sops/releases/download/v${SOPS_VERSION}/sops-v${SOPS_VERSION}.linux.${arch}"; \
    printf '%s  /out/sops\n' "${sum}" | sha256sum -c -; \
    chmod 0755 /out/sops; \
    /out/sops --disable-version-check --version; \
    du -k /out/sops

# ---- the seal plugin ----
# Our third own plugin (plugins/seal; effort 0012 of tnwks-coe): one tool that
# encrypts a value into the SOPS files of a target and never shows it. The
# same build rules as the two plugins above. Its tests use the sops binary of
# this image and age keys that they make themselves. Its one dependency, a
# YAML parser, comes from the npm registry at the version and the integrity of
# its lock file. The link to /app gives the tests the SDK of the product; in a
# gateway the product gives it, so the image does not get the link.
FROM product AS seal
USER root
COPY --from=sops /out/sops /usr/local/bin/sops
COPY plugins/seal /tmp/seal
RUN set -eu; \
    cd /tmp/seal; \
    npm ci --omit=dev --ignore-scripts --no-bin-links --no-audit --no-fund --cache /tmp/npm-cache; \
    rm -rf /tmp/npm-cache; \
    ls test/*.test.js >/dev/null; \
    mkdir -p /opt/openclaw/local-plugins/seal; \
    cp -R handoff.js index.js kms.js lib.js sdk.js sops.js openclaw.plugin.json package.json node_modules \
      /opt/openclaw/local-plugins/seal/; \
    ln -s /app node_modules/openclaw; \
    node --test --test-force-exit --test-reporter=tap test/*.test.js > /tmp/unit-tests.tap 2>&1 \
      || { cat /tmp/unit-tests.tap; exit 1; }; \
    cat /tmp/unit-tests.tap; \
    grep -Eq '^# pass [1-9]' /tmp/unit-tests.tap; \
    grep -Eq '^# fail 0$' /tmp/unit-tests.tap; \
    rm /tmp/unit-tests.tap; \
    chown -R root:root /opt/openclaw/local-plugins; \
    chmod -R a+rX,go-w /opt/openclaw/local-plugins; \
    du -sk /opt/openclaw/local-plugins/seal

# ---- the image ----
FROM product
USER root

COPY --from=openshell-cli /out/openshell /usr/local/bin/openshell
COPY --from=openshell-cli /out/openshell.release /opt/openclaw/openshell.release
COPY --from=plugins /opt/openclaw/plugins /opt/openclaw/plugins
COPY --from=host-approval /opt/openclaw/local-plugins /opt/openclaw/local-plugins
COPY --from=pause /opt/openclaw/local-plugins/pause /opt/openclaw/local-plugins/pause
COPY --from=seal /opt/openclaw/local-plugins/seal /opt/openclaw/local-plugins/seal
COPY --from=sops /out/sops /usr/local/bin/sops
COPY --from=official-plugins /opt/openclaw/npm-cache /opt/openclaw/npm-cache
COPY official-plugins.txt /opt/openclaw/official-plugins.txt
COPY image/install-official-plugins /usr/local/bin/install-official-plugins

# The archive directory of the state volume is outside the state directory,
# so the backup command and the sandbox plugin never copy it. The pod mounts
# the volume over both paths. Here they only get the right owner and mode.
RUN install -d -m 0700 -o 1000 -g 1000 /home/node/.openclaw-archives \
 && openshell --version \
 && test -d /opt/openclaw/plugins/node_modules/@openclaw/openshell-sandbox \
 && chmod 0755 /usr/local/bin/install-official-plugins

# The official plugins step, with no network (npm offline), into a state
# directory that goes away: the cache holds each request of the installer.
RUN set -eu; \
    mkdir -p /tmp/check; \
    printf '{}\n' > /tmp/check/openclaw.json; \
    OPENCLAW_STATE_DIR=/tmp/check OPENCLAW_CONFIG_PATH=/tmp/check/openclaw.json \
    OPENCLAW_NO_AUTO_UPDATE=1 DO_NOT_TRACK=1 install-official-plugins; \
    rm -rf /tmp/check

# The skill workshop in sandboxed runs: one check of the product changes so
# that a pod with TNWKS_SKILL_WORKSHOP_SANDBOXED=1 gets the skill_workshop
# tool in its sandboxed runs, and with it the background review. With the
# var unset the product behaves as released. The step stops the build when
# it does not find the check exactly once, and it checks the patched code
# both ways (README.md, "The skill workshop in sandboxed runs").
COPY image/patch-skill-workshop-sandbox.mjs /tmp/patch-skill-workshop-sandbox.mjs
RUN node /tmp/patch-skill-workshop-sandbox.mjs /app/dist \
 && rm /tmp/patch-skill-workshop-sandbox.mjs

# The background review of the skill workshop waits only for its own chat
# when the pod sets TNWKS_SKILL_WORKSHOP_REVIEW_PER_SESSION=1, not for every
# run of the gateway. With the var unset the product behaves as released. The
# step stops the build when it does not find each of its two places exactly
# once, and it checks the patched wait (README.md, "The skill workshop review
# and other chats").
COPY image/patch-skill-workshop-review-idle.mjs /tmp/patch-skill-workshop-review-idle.mjs
RUN node /tmp/patch-skill-workshop-review-idle.mjs /app/dist \
 && rm /tmp/patch-skill-workshop-review-idle.mjs

# A phrase at the start of a Talk voice turn ("think hard", "back to low")
# sets the thinking level of that turn and of the later voice turns of its
# chat when the pod sets TNWKS_TALK_VOICE_THINKING=1. Typed chat keeps its
# level. With the var unset the product behaves as released. The step stops
# the build when it does not find its place exactly once, and it checks the
# switch and the patched file (README.md, "The thinking level of Talk by
# voice").
COPY image/patch-talk-voice-thinking.mjs /tmp/patch-talk-voice-thinking.mjs
RUN node /tmp/patch-talk-voice-thinking.mjs /app/dist \
 && rm /tmp/patch-talk-voice-thinking.mjs

ARG VERSION=dev
ARG REVISION=unknown
LABEL org.opencontainers.image.title="tnwks-agent-image" \
      org.opencontainers.image.description="OpenClaw with the OpenShell sandbox plugin, for the tnwks agent platform" \
      org.opencontainers.image.vendor="tnwks" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}"

# A numeric user, so that Kubernetes can check runAsNonRoot. It is the node
# user of the product image.
USER 1000:1000

# The gateway runs directly under tini. The entrypoint script of the product
# runs `openclaw doctor --fix` first, and doctor writes to the config file.
# The pod mounts the config read only, so it runs doctor as an init container
# on a copy instead (README.md). The Kubernetes manifests of the product also
# start the gateway directly.
ENTRYPOINT ["tini", "-s", "--"]
CMD ["node", "/app/openclaw.mjs", "gateway", "run"]
