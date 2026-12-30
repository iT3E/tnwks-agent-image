"""The upgrade of a gateway on PostgreSQL, as the pods do it: bin/image-test
runs it after test_image.py, on a workstation and in CI.

No step of a pod runs the doctor: the gateway migrates its state itself at
its start (docs/install/docker.md of OpenClaw, "Upgrading container images").
So an upgrade that does not work must fail here, before a release.

1. A PostgreSQL server of the test, on a docker network with no way out.
2. The previous release of this image: the auth-keys step, the gateway, and a
   session with one message. Then a clean stop.
3. The image under test: the auth-keys step, on the database that no gateway
   of this version has migrated yet. The key is the same, so the step must
   leave the database alone: only the gateway may migrate it.
4. The gateway of the image under test, on the same data. The session, the
   message, the automation and the key are still there, and no log line names
   the doctor.
5. The previous release again, on the migrated database. This only reports if
   a revert of the image alone is a way back. It never fails the test.
6. The auth-keys step with a new key, on the migrated database.

The previous release is the newest one of .changes/ that the registry has: it
is what the pods run before the upgrade. UPGRADE_FROM_IMAGE names another
image to start from, such as an old release, for an upgrade over more
migrations.
"""

import json
import os
import re
import tempfile
import time
import unittest
import uuid
from pathlib import Path

from support import FAKE_SECRETS, IMAGE_REF, REPO, docker, image_pins, run

UPGRADE = REPO / "tests" / "upgrade"
STATE = "/home/node/.openclaw"
SESSION = "agent:infra:upgrade-test"
MESSAGE = "UPGRADE-TEST-MESSAGE-41c7e9"
LOG_LINES = 120

# An automation like the watchers of the pods: a trigger script that calls an
# MCP tool, and a tool list. It is due after the test, so it never runs.
AUTOMATION = {
    "name": "upgrade-test-watcher",
    "agentId": "infra",
    "enabled": True,
    "schedule": {"kind": "every", "everyMs": 86400000},
    "sessionTarget": "isolated",
    "wakeMode": "now",
    "trigger": {
        "script": "let s;try{s=JSON.stringify(await MCP.github.pullRequestRead("
        "{method:'get',owner:'o',repo:'r',pullNumber:1}))}catch(e){return{fire:false}}"
        "return{fire:/merged\\W+true/.test(s),message:'merged',state:{}}",
        "once": True,
    },
    "payload": {
        "kind": "agentTurn",
        "message": "Watcher fired.",
        "toolsAllow": ["*", "github__pull_request_read"],
    },
}

# The gateway repairs the store of the automations by itself at the start. It
# names its backup of that store "doctor-cron", and asks for nothing.
CRON_BACKUP = "Saved pre-repair cron backup"

# The one log line that names the doctor in each container: it is about the
# systemd unit of a gateway on a host, and not about the state.
NO_SYSTEMD = "Agent exec isolation unavailable"

# The role and the database as the operator of the cluster makes them: the
# role of the gateway is no superuser, and the extensions are there before it.
DATABASE = """
CREATE ROLE openclaw_test LOGIN PASSWORD 'fake-database-password';
CREATE DATABASE openclaw_test OWNER openclaw_test;
\\connect openclaw_test
CREATE EXTENSION vector;
CREATE EXTENSION pg_trgm;
CREATE EXTENSION unaccent;
"""

# One line for each store: <schema>|<role>|<schema version>.
SCHEMA_VERSIONS = """
SELECT format('SELECT %L, role, schema_version FROM %I.schema_meta', schemaname, schemaname)
FROM pg_tables WHERE tablename = 'schema_meta' ORDER BY schemaname \\gexec
"""

READY = (
    "require('http').get('http://127.0.0.1:18789/readyz', "
    "r => process.exit(r.statusCode < 400 ? 0 : 1)).on('error', () => process.exit(1))"
)


def previous_release():
    """The newest release of .changes/ that the registry has. In the build of
    a release tag, the newest one is that release, which is not pushed yet.
    A release whose build failed or still runs has no image either, so look
    further back than one: 0.37.2 and 0.37.3 were tagged and never pushed."""
    versions = sorted(
        (
            tuple(int(n) for n in path.stem[1:].split("."))
            for path in (REPO / ".changes").glob("v*.md")
        ),
        reverse=True,
    )
    errors = []
    for version in versions[:10]:
        image = "ghcr.io/it3e/tnwks-agent-image:" + ".".join(map(str, version))
        pull = docker("pull", "-q", image, check=False)
        if pull.returncode == 0:
            return image
        errors.append(pull.stderr)
    raise AssertionError("no previous release in the registry:\n" + "\n".join(errors))


@unittest.skipUnless(IMAGE_REF, "IMAGE_REF is not set")
class UpgradeOnPostgres(unittest.TestCase):
    def setUp(self):
        self.name = f"tnwks-upgrade-test-{uuid.uuid4().hex[:8]}"
        self.containers = []
        # Not the config of the image test: it has what a pod needs to open
        # its stores, and no plugin that needs a cluster.
        self.config = tempfile.TemporaryDirectory()
        self.addCleanup(self.config.cleanup)
        config = Path(self.config.name, "openclaw.json")
        config.write_text((UPGRADE / "openclaw.json").read_text())
        Path(self.config.name).chmod(0o755)
        config.chmod(0o644)

        self.addCleanup(docker, "network", "rm", self.name, check=False)
        self.addCleanup(docker, "volume", "rm", "-f", self.name, check=False)
        self.addCleanup(self.remove_containers)
        docker("network", "create", "--internal", self.name)
        docker("volume", "create", self.name)

    def remove_containers(self):
        for name in self.containers:
            docker("rm", "-f", name, check=False)

    def fail_with_logs(self, message):
        """Fail, with the end of the log of each container."""
        for name in self.containers:
            logs = docker("logs", "--tail", str(LOG_LINES), name, check=False)
            message += f"\n== the end of the log of {name}\n{logs.stdout}{logs.stderr}"
        self.fail(message)

    def pod(self, key):
        """The options of a container of the pod, with the env of the pod."""
        env = {
            "OPENCLAW_STATE_DIR": STATE,
            "OPENCLAW_CONFIG_PATH": "/home/node/config/openclaw.json",
            "OPENCLAW_CONFIG_READONLY": "1",
            "XDG_CACHE_HOME": f"{STATE}/.cache",
            "OPENCLAW_NO_AUTO_UPDATE": "1",
            "DO_NOT_TRACK": "1",
            "OPENCLAW_OFFLINE": "1",
            "OPENCLAW_DATABASE_DSN": "postgresql://openclaw_test:fake-database-password"
            f"@{self.name}-db:5432/openclaw_test?sslmode=disable",
            "LITELLM_KEY_INFRA": key,
        }
        options = [
            "--network",
            self.name,
            "--read-only",
            "--cap-drop",
            "ALL",
            "--security-opt",
            "no-new-privileges",
            "--tmpfs",
            "/tmp:uid=1000,gid=1000,mode=0700",
            "--tmpfs",
            "/home/node/.config:uid=1000,gid=1000,mode=0755",
            "-v",
            f"{self.name}:{STATE}",
            "-v",
            f"{self.config.name}:/home/node/config:ro",
            "-v",
            f"{UPGRADE}:/upgrade:ro",
        ]
        for name, value in env.items():
            options += ["-e", f"{name}={value}"]
        return options

    def start_database(self):
        name = f"{self.name}-db"
        self.containers.append(name)
        docker(
            "run",
            "-d",
            "--name",
            name,
            "--network",
            self.name,
            "--entrypoint",
            "sh",
            image_pins()["postgres"],
            "-c",
            # The image of CloudNativePG has no entrypoint that makes a cluster.
            'PATH="$(echo /usr/lib/postgresql/*/bin):$PATH"; d="$(mktemp -d)"; '
            'initdb -D "$d" -U postgres -E UTF8 --locale=C.UTF-8 --auth-local=trust --auth-host=scram-sha-256 '
            '&& echo "host all all all scram-sha-256" >> "$d/pg_hba.conf" '
            "&& exec postgres -D \"$d\" -c listen_addresses='*' -c unix_socket_directories=/tmp",
        )
        self.wait_for(name, ["psql", "-h", "/tmp", "-U", "postgres", "-c", "SELECT 1"])
        self.sql("postgres", DATABASE)

    def sql(self, database, text):
        result = run(
            ["docker", "exec", "-i", f"{self.name}-db"]
            + ["psql", "-h", "/tmp", "-U", "postgres", "-d", database]
            + ["-v", "ON_ERROR_STOP=1", "-At"],
            check=False,
            input_text=text,
        )
        if result.returncode != 0:
            self.fail_with_logs(f"psql: {result.stderr}")
        return result.stdout.strip()

    def schema_versions(self, when):
        versions = self.sql("openclaw_test", SCHEMA_VERSIONS)
        print(f"schema versions {when}:\n{versions}", flush=True)
        return versions

    def wait_for(self, name, command, timeout=180):
        started = time.time()
        while time.time() < started + timeout:
            if docker("exec", name, *command, check=False).returncode == 0:
                return
            state = docker("inspect", "-f", "{{.State.Running}}", name)
            if state.stdout.strip() != "true":
                self.fail_with_logs(f"{name} stopped")
            time.sleep(1)
        self.fail_with_logs(f"{name} is not ready after {timeout} s")

    def auth_keys(self, image, key):
        """The auth-keys step of the pod. It returns its lines."""
        step = docker(
            *["run", "--rm", *self.pod(key), image, "sh", "/upgrade/auth-keys.sh"],
            check=False,
        )
        tries = step.stderr.count("auth-keys try=")
        print(f"auth-keys on {image}, tries={tries}:\n{step.stdout}", flush=True)
        if step.returncode != 0:
            self.fail_with_logs(
                f"auth-keys failed on {image}:\n{step.stdout}{step.stderr}"
            )
        return step.stdout.splitlines()

    def start_gateway(self, name, image, key):
        name = f"{self.name}-{name}"
        self.containers.append(name)
        token = FAKE_SECRETS["OPENCLAW_GATEWAY_TOKEN"]
        docker(
            *["run", "-d", "--name", name, *self.pod(key)],
            *["-e", f"OPENCLAW_GATEWAY_TOKEN={token}", image],
        )
        started = time.time()
        self.wait_for(name, ["node", "-e", READY])
        print(f"{image} is ready after {time.time() - started:.0f} s", flush=True)
        return name

    def cli(self, name, *args):
        result = docker(
            "exec", name, "node", "/app/openclaw.mjs", *args, check=False, timeout=120
        )
        if result.returncode != 0:
            self.fail_with_logs(f"{args} failed:\n{result.stdout}{result.stderr}")
        return result.stdout

    def call(self, name, method, params):
        return self.cli(
            *[name, "gateway", "call", method],
            *["--params", json.dumps(params), "--json"],
        )

    def automation(self, name):
        """The automation of the test, without what the gateway writes on it."""
        output = self.call(name, "cron.list", {"includeDisabled": True})
        jobs = json.loads(output[output.index("{") : output.rindex("}") + 1])["jobs"]
        found = [job for job in jobs if job["name"] == AUTOMATION["name"]]
        self.assertEqual(1, len(found), output)
        job = {key: found[0].get(key) for key in AUTOMATION}
        job["schedule"] = {k: v for k, v in job["schedule"].items() if k != "anchorMs"}
        return job

    def way_back(self, previous, key):
        """Report, with no failure, if the previous release still opens the
        upgraded database. If not, a revert of the image is not a way back:
        the database needs a restore too."""
        try:
            back = self.start_gateway("back", previous, key)
            history = self.call(back, "chat.history", {"sessionKey": SESSION})
            verdict = "yes" if MESSAGE in history else "NO, the message is gone"
            docker("stop", "-t", "60", back)
        except Exception as error:
            verdict = f"NO, restore the database\n{str(error)[-6000:]}"
        self.schema_versions("after the way back")
        print(f"the way back to {previous} by the image alone: {verdict}", flush=True)

    def test_upgrade(self):
        previous = os.environ.get("UPGRADE_FROM_IMAGE") or previous_release()
        print(f"\nthe upgrade: {previous} -> {IMAGE_REF}", flush=True)
        key, new_key = "fake-model-key-before", "fake-model-key-after"
        self.start_database()

        self.assertIn("auth-keys agent=infra pasted=yes", self.auth_keys(previous, key))
        old = self.start_gateway("old", previous, key)
        self.call(old, "sessions.create", {"key": SESSION, "agentId": "infra"})
        self.call(old, "chat.inject", {"sessionKey": SESSION, "message": MESSAGE})
        self.call(old, "cron.add", AUTOMATION)
        automation = self.automation(old)
        print(f"the automation: {json.dumps(automation)}", flush=True)
        docker("stop", "-t", "60", old)
        self.schema_versions(f"of {previous}")

        self.assertIn("auth-keys agent=infra pasted=no", self.auth_keys(IMAGE_REF, key))
        self.schema_versions("after auth-keys with the same key")
        new = self.start_gateway("new", IMAGE_REF, key)
        self.schema_versions("after the start of the gateway")
        self.assertIn(MESSAGE, self.call(new, "chat.history", {"sessionKey": SESSION}))
        profiles = self.cli(new, "models", "auth", "list", "--agent", "infra", "--json")
        print(profiles, flush=True)
        self.assertIn("litellm:infra", profiles)
        logs = docker("logs", new)
        for line in (logs.stdout + logs.stderr).splitlines():
            if re.search(r"^\s*- |\bcron\b|automation", line, re.IGNORECASE):
                print(f"the new gateway: {line[:300]}", flush=True)
        self.assertEqual(automation, self.automation(new))
        doctor = [
            line
            for line in (logs.stdout + logs.stderr).splitlines()
            if re.search("doctor", line, re.IGNORECASE)
            and NO_SYSTEMD not in line
            and CRON_BACKUP not in line
        ]
        if doctor:
            self.fail_with_logs("the log names the doctor:\n" + "\n".join(doctor))

        docker("stop", "-t", "60", new)
        self.way_back(previous, key)
        self.assertIn(
            "auth-keys agent=infra pasted=yes", self.auth_keys(IMAGE_REF, new_key)
        )


if __name__ == "__main__":
    unittest.main()
