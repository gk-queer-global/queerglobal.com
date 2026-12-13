"""Unit tests for scripts/curl-auth-config.sh (GKT-1658).

Each test sources the helper in a fresh bash and calls one function, so the
functions are checked on their own, without curl or a network.
"""
import os
import stat
import subprocess
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
HELPER = os.path.join(HERE, "..", "curl-auth-config.sh")


def bash(snippet, env_extra=None, tmpdir=None):
    env = dict(os.environ)
    env.update(env_extra or {})
    if tmpdir:
        env["TMPDIR"] = tmpdir
    return subprocess.run(
        ["bash", "-c", f'set -euo pipefail; . "$HELPER"; {snippet}'],
        capture_output=True,
        text=True,
        env=dict(env, HELPER=HELPER),
        timeout=10,
    )


class EscapeTest(unittest.TestCase):
    def escape(self, value):
        proc = bash('curl_auth_config_escape "$VALUE"', {"VALUE": value})
        self.assertEqual(proc.returncode, 0, proc.stderr)
        return proc.stdout

    def test_plain_value_unchanged(self):
        self.assertEqual(self.escape("user:pass"), "user:pass")

    def test_backslash_and_quote_escaped(self):
        self.assertEqual(self.escape('a\\b"c'), 'a\\\\b\\"c')

    def test_spaces_and_non_ascii_unchanged(self):
        self.assertEqual(self.escape("p a ss é"), "p a ss é")


class CreateTest(unittest.TestCase):
    def test_exported_names_do_not_forward_credentials(self):
        proc = bash(
            """
            export user=outside pass=outside
            mktemp() {
                python3 -c 'import os, sys; sys.exit(any(os.getenv(k) == "fixture" for k in ("user", "pass")))' || return 1
                command mktemp "$@"
            }
            file=$(curl_auth_config_create fixture fixture)
            curl_auth_config_remove "$file"
            """,
            tmpdir=self.tmp,
        )
        self.assertEqual(proc.returncode, 0)


    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(lambda: subprocess.run(["rm", "-rf", self.tmp]))

    def create(self, user, password):
        return bash(
            'curl_auth_config_create "$U" "$P"',
            {"U": user, "P": password},
            tmpdir=self.tmp,
        )

    def test_writes_private_file_with_user_line(self):
        proc = self.create("preview", 'p"w\\d')
        self.assertEqual(proc.returncode, 0, proc.stderr)
        path = proc.stdout.strip()
        self.assertTrue(path.startswith(self.tmp + "/"))
        mode = stat.S_IMODE(os.stat(path).st_mode)
        self.assertEqual(mode, 0o600)
        with open(path, encoding="utf-8") as fh:
            self.assertEqual(fh.read(), 'user = "preview:p\\"w\\\\d"\n')

    def test_secret_not_printed(self):
        proc = self.create("preview", "s3cret-value")
        self.assertNotIn("s3cret-value", proc.stdout + proc.stderr)

    def test_rejects_newline_without_writing(self):
        for password in ("a\nb", "a\rb"):
            proc = self.create("preview", password)
            self.assertEqual(proc.returncode, 64)
            self.assertEqual(os.listdir(self.tmp), [])
            self.assertNotIn(password, proc.stderr)

    def test_rejects_colon_in_user(self):
        proc = self.create("pre:view", "pw")
        self.assertEqual(proc.returncode, 64)
        self.assertEqual(os.listdir(self.tmp), [])

    def test_wrong_arity(self):
        proc = bash("curl_auth_config_create only-one", tmpdir=self.tmp)
        self.assertEqual(proc.returncode, 64)


class RemoveTest(unittest.TestCase):
    def test_remove_is_idempotent_and_accepts_empty(self):
        tmp = tempfile.mkdtemp()
        self.addCleanup(lambda: subprocess.run(["rm", "-rf", tmp]))
        proc = bash(
            'f=$(curl_auth_config_create u p); curl_auth_config_remove "$f"; '
            'curl_auth_config_remove "$f"; curl_auth_config_remove ""; '
            'test ! -e "$f" && echo gone',
            tmpdir=tmp,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(proc.stdout.strip(), "gone")
        self.assertEqual(os.listdir(tmp), [])


if __name__ == "__main__":
    unittest.main()
