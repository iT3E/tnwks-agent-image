"""TEMPORARY: does the check of the key fail when no key is saved?"""

import os
import subprocess

import test_upgrade as u
from support import IMAGE_REF, docker


class Diag(u.UpgradeOnPostgres):
    def dump(self, when):
        r = subprocess.run(["docker", "exec", f"{self.name}-db", "sh", "-c", "/usr/lib/postgresql/*/bin/pg_dump -h /tmp -U postgres --data-only --inserts openclaw_test"], capture_output=True, text=True, check=False)
        print(f"DIAG dump {when}: rc={r.returncode} size={len(r.stdout)}", r.stderr[-300:], flush=True)
        for k in ("fake-model-key-before", "fake-model-key-after", u.MESSAGE):
            tables = sorted({line.split(" VALUES")[0][12:] for line in r.stdout.splitlines() if k in line})
            print(f"DIAG   {k}: {tables}", flush=True)

    def step(self, image, what, *args):
        r = docker("run", "--rm", *self.pod("x"), image, "node", "/app/openclaw.mjs", *args, check=False)
        print(f"DIAG {what}: rc={r.returncode} {r.stdout[-500:]} {r.stderr[-500:]}", flush=True)

    def test_upgrade(self):
        self.start_database()
        order = ["models", "auth", "order", "set", "--provider", "litellm", "--agent", "infra", "litellm:infra"]
        self.step(IMAGE_REF, "order set with no saved key", *order)
        self.step(IMAGE_REF, "list with no saved key", "models", "auth", "list", "--agent", "infra", "--json")

    def test_z_old(self):
        previous = os.environ["UPGRADE_FROM_IMAGE"]
        self.start_database()
        self.auth_keys(previous, "fake-model-key-before")
        old = self.start_gateway("old", previous, "fake-model-key-before")
        self.call(old, "sessions.create", {"key": u.SESSION, "agentId": "infra"})
        self.call(old, "chat.inject", {"sessionKey": u.SESSION, "message": u.MESSAGE})
        docker("stop", "-t", "60", old)
        self.dump("before the upgrade")
        new = self.start_gateway("new", IMAGE_REF, "fake-model-key-before")
        self.schema_versions("DIAG after the gateway alone")
        self.dump("after the upgrade")
        docker("stop", "-t", "60", new)
        print("DIAG same key after the migration:", self.auth_keys(IMAGE_REF, "fake-model-key-before"), flush=True)
        print("DIAG new key after the migration:", self.auth_keys(IMAGE_REF, "fake-model-key-after"), flush=True)
        self.dump("after a new key")
