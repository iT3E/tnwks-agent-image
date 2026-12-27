"""TEMPORARY: the gateway migrates by itself, and a new key goes in after it."""
import os
import subprocess
import test_upgrade as u
from support import IMAGE_REF
import unittest


class Diag(u.UpgradeOnPostgres):
    def test_upgrade(self):
        previous = os.environ["UPGRADE_FROM_IMAGE"]
        print(f"\nDIAG {previous} -> {IMAGE_REF}", flush=True)
        self.start_database()
        self.auth_keys(previous, "fake-model-key-before")
        old = self.start_gateway("old", previous, "fake-model-key-before")
        self.call(old, "sessions.create", {"key": u.SESSION, "agentId": "infra"})
        self.call(old, "chat.inject", {"sessionKey": u.SESSION, "message": u.MESSAGE})
        u.docker("stop", "-t", "60", old)
        self.schema_versions("DIAG before")
        new = self.start_gateway("new", IMAGE_REF, "fake-model-key-after")
        self.schema_versions("DIAG after the gateway alone")
        print("DIAG message kept:", u.MESSAGE in self.call(new, "chat.history", {"sessionKey": u.SESSION}), flush=True)
        print("DIAG profile kept:", "litellm:infra" in self.cli(new, "models", "auth", "list", "--agent", "infra", "--json"), flush=True)
        cli = ["docker", "exec", "-i", new, "node", "/app/openclaw.mjs", "models", "auth"]
        a = subprocess.run([*cli, "paste-api-key", "--provider", "litellm", "--agent", "infra", "--profile-id", "litellm:infra"], input="fake-model-key-after", capture_output=True, text=True)
        print("DIAG paste beside the gateway:", a.returncode, a.stdout[-600:], a.stderr[-600:], flush=True)
        b = subprocess.run([*cli, "order", "set", "--provider", "litellm", "--agent", "infra", "litellm:infra"], capture_output=True, text=True)
        print("DIAG order beside the gateway:", b.returncode, b.stdout[-600:], b.stderr[-600:], flush=True)
        for l in u.docker("logs", new).stdout.splitlines():
            if "doctor" in l.lower() or "migrat" in l.lower():
                print("DIAG log:", l[:400], flush=True)


if __name__ == "__main__":
    unittest.main()
