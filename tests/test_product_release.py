"""The OpenClaw release of the image is a stable one.

OpenClaw calls the release behind the npm tag `latest` stable. So the tag of
PRODUCT_IMAGE must be a plain version (no beta, no moving tag), and it must
not be newer than `latest`. An older stable release passes: a step back must
stay possible. The one test of the real pin reads the npm registry.

Run: cd tests && python3 -m unittest -v test_product_release
"""

import json
import re
import unittest
import urllib.request

import support

DIST_TAGS = "https://registry.npmjs.org/-/package/openclaw/dist-tags"
PLAIN = re.compile(r"\d{4}\.\d{1,2}\.\d{1,2}")


def number(version):
    return tuple(int(part) for part in version.split("."))


def problem(tag, latest):
    """Why `tag` is not a stable release, or None."""
    if not PLAIN.fullmatch(tag):
        return f"{tag!r} is not a plain OpenClaw version"
    if number(tag) > number(latest):
        return f"{tag} is newer than the npm tag latest ({latest})"
    return None


def npm_latest(tries=4):
    for left in reversed(range(tries)):
        try:
            with urllib.request.urlopen(DIST_TAGS, timeout=20) as answer:
                return json.load(answer)["latest"]
        except OSError:
            if not left:
                raise


class ProductReleaseTest(unittest.TestCase):
    def test_stable_releases_pass(self):
        for tag in ("2026.12.24", "2026.12.22", "2026.11.35"):
            self.assertIsNone(problem(tag, "2026.12.24"), tag)

    def test_other_tags_fail(self):
        for tag in ("2026.12.24-beta.3", "latest", "main", "", "2026.12.25", "2027.1.1"):
            self.assertIsNotNone(problem(tag, "2026.12.24"), tag)

    def test_the_pin_is_a_stable_release(self):
        tag = support.tag_of(support.from_lines("Dockerfile")["product"])
        self.assertIsNone(problem(tag, npm_latest()))


if __name__ == "__main__":
    unittest.main()
