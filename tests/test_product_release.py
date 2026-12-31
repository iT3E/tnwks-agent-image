"""The OpenClaw release of the image is a stable one.

The GitHub releases of openclaw/openclaw decide. The tag of PRODUCT_IMAGE must
be a plain version (no beta, no moving tag), and it must not be newer than the
latest release on GitHub. The npm tag `latest`, the git tag and the image can
be there before the release is (2026.12.24), so none of them counts. An older
release passes: a step back must stay possible. The one test of the real pin
reads github.com.

Run: cd tests && python3 -m unittest -v test_product_release
"""

import re
import unittest
import urllib.request

import support

# It redirects to /releases/tag/v<version>. The API has a low limit without a token.
LATEST = "https://github.com/openclaw/openclaw/releases/latest"
PLAIN = re.compile(r"\d{4}\.\d{1,2}\.\d{1,2}")


def number(version):
    return tuple(int(part) for part in version.split("."))


def problem(tag, latest):
    """Why `tag` is not a stable release, or None."""
    if not PLAIN.fullmatch(tag):
        return f"{tag!r} is not a plain OpenClaw version"
    if number(tag) > number(latest):
        return f"{tag} is newer than the latest GitHub release ({latest})"
    return None


def version_of(url):
    """The version in the URL of a release page."""
    tag = url.rsplit("/releases/tag/v", 1)[-1]
    if not PLAIN.fullmatch(tag):
        raise ValueError(f"no stable release in {url!r}")
    return tag


def github_latest(tries=4):
    for left in reversed(range(tries)):
        try:
            with urllib.request.urlopen(LATEST, timeout=20) as answer:
                return version_of(answer.geturl())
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

    def test_the_version_comes_from_the_release_page(self):
        page = "https://github.com/openclaw/openclaw/releases"
        self.assertEqual(version_of(f"{page}/tag/v2026.12.23"), "2026.12.23")
        for url in (page, f"{page}/latest", f"{page}/tag/v2026.12.24-beta.3"):
            with self.assertRaises(ValueError):
                version_of(url)

    def test_the_pin_is_a_stable_release(self):
        tag = support.tag_of(support.from_lines("Dockerfile")["product"])
        self.assertIsNone(problem(tag, github_latest()))


if __name__ == "__main__":
    unittest.main()
