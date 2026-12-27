#!/bin/sh
# The auth-keys init container of the pods, for tests/test_upgrade.py: a copy
# of the command in kubernetes/apps/ai/agents/infra/agent/app/deployment.yaml
# of tnwks-ops (the household gateway runs the same steps for each agent).
# Change it here when it changes there.
#
# One difference: the pod drops the output of the CLI, and this copy sends it
# to stderr, so that a failed test shows the error of the product. The keys of
# the test are fake.
set -eu
recover() {
  fp=$(node /app/openclaw.mjs gateway recover-lock --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s.slice(s.indexOf("{")));console.log(j.present?j.confirmation||"":"")}catch{console.log("")}})')
  if [ -n "$fp" ]; then node /app/openclaw.mjs gateway recover-lock --confirm "$fp" --json >&2 || true; fi
}
digest() {
  node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(require("node:crypto").createHash("sha256").update(s).digest("hex")))'
}
umask 077
mark="$OPENCLAW_STATE_DIR/auth-keys"
mkdir -p "$mark"
want=$(printf %s "$LITELLM_KEY_INFRA" | digest)
pasted=no
ok=
for t in 1 2 3 4 5 6 7 8 9 10; do
  echo "auth-keys try=$t" >&2
  recover
  if [ "$(cat "$mark/litellm-infra" 2> /dev/null || true)" != "$want" ]; then
    printf %s "$LITELLM_KEY_INFRA" | node /app/openclaw.mjs models auth paste-api-key --provider litellm \
      --agent infra --profile-id litellm:infra >&2 || true
    pasted=yes
  fi
  if node /app/openclaw.mjs models auth order set --provider litellm --agent infra litellm:infra >&2; then
    ok=1
    break
  fi
  # No saved profile: paste again on the next try.
  rm -f "$mark/litellm-infra"
  sleep 3
done
if [ -z "$ok" ]; then echo "auth-keys result=failed step=order agent=infra"; exit 1; fi
printf '%s\n' "$want" > "$mark/litellm-infra"
recover
echo "auth-keys agent=infra pasted=$pasted"
echo "auth-keys result=done"
