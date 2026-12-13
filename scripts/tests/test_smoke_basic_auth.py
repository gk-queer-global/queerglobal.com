"""Integration tests: run smoke-basic-auth.sh against a fake gated site."""
import os
import secrets
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "..", "smoke-basic-auth.sh")
FAKE = os.path.join(HERE, "fake_basic_auth_site.py")
REAL_CURL = shutil.which("curl")

# Test-only curl stand-in that records argument lists (see the file header).
CURL_SHIM = os.path.join(HERE, "curl_recording_shim.sh")


class SmokeBasicAuthTest(unittest.TestCase):
    def run_script(self, user, password):
        fake = subprocess.Popen(
            [sys.executable, "-I", FAKE],
            stdout=subprocess.PIPE,
            text=True,
            env=dict(os.environ, TEST_USER=user, TEST_PASS=password),
        )
        port = fake.stdout.readline().strip()
        fake.stdout.close()
        self.addCleanup(fake.wait)
        self.addCleanup(fake.kill)
        env = {k: v for k, v in os.environ.items() if not k.lower().endswith("_proxy")}
        env.update(BASIC_AUTH_USER=user, BASIC_AUTH_PASS=password, SMOKE_PATHS="/ /about/")
        proc = subprocess.run(
            ["bash", SCRIPT, f"http://127.0.0.1:{port}"],
            capture_output=True,
            text=True,
            env=env,
            timeout=30,
        )
        return proc

    def test_happy_path(self):
        proc = self.run_script("u", "p")
        self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)

    def test_wrong_password_fails(self):
        fake = subprocess.Popen(
            [sys.executable, "-I", FAKE],
            stdout=subprocess.PIPE,
            text=True,
            env=dict(os.environ, TEST_USER="u", TEST_PASS="good"),
        )
        port = fake.stdout.readline().strip()
        fake.stdout.close()
        self.addCleanup(fake.wait)
        self.addCleanup(fake.kill)
        env = {k: v for k, v in os.environ.items() if not k.lower().endswith("_proxy")}
        env.update(BASIC_AUTH_USER="u", BASIC_AUTH_PASS="bad", SMOKE_PATHS="/")
        proc = subprocess.run(
            ["bash", SCRIPT, f"http://127.0.0.1:{port}"],
            capture_output=True,
            text=True,
            env=env,
            timeout=30,
        )
        self.assertNotEqual(proc.returncode, 0)


class SmokeBasicAuthSecretHandlingTest(unittest.TestCase):
    """GKT-1658: the login must reach curl only through a private config file."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.bin = os.path.join(self.tmp, "bin")
        os.mkdir(self.bin)
        os.symlink(CURL_SHIM, os.path.join(self.bin, "curl"))
        self.log = os.path.join(self.tmp, "curl.log")
        self.cfgdir = os.path.join(self.tmp, "cfg")
        os.mkdir(self.cfgdir)

    def run_smoke(self, site_user, site_pass, user, password, paths="/ /about/", trace=False):
        fake = subprocess.Popen(
            [sys.executable, "-I", FAKE],
            stdout=subprocess.PIPE,
            text=True,
            env=dict(os.environ, TEST_USER=site_user, TEST_PASS=site_pass),
        )
        port = fake.stdout.readline().strip()
        fake.stdout.close()
        self.addCleanup(fake.wait)
        self.addCleanup(fake.kill)
        env = {k: v for k, v in os.environ.items() if not k.lower().endswith("_proxy")}
        env.update(
            BASIC_AUTH_USER=user,
            BASIC_AUTH_PASS=password,
            SMOKE_PATHS=paths,
            PATH=self.bin + os.pathsep + env.get("PATH", ""),
            CURL_SHIM_LOG=self.log,
            REAL_CURL=REAL_CURL,
            TMPDIR=self.cfgdir,
        )
        return subprocess.run(
            ["bash", *(["-x"] if trace else []), SCRIPT, f"http://127.0.0.1:{port}"],
            capture_output=True,
            text=True,
            env=env,
            timeout=60,
        )

    def calls(self):
        with open(self.log, encoding="utf-8") as fh:
            rows = [line.rstrip("\n").split("\x1f") for line in fh]
        self.assertNotIn(['INHERITED'], rows)
        argvs = [r[1:] for r in rows if r[0] == "ARGV"]
        configs = [(r[1], r[2]) for r in rows if r[0] == "CONFIG"]
        return argvs, configs

    def assert_secret_never_on_command_line(self, password):
        argvs, configs = self.calls()
        self.assertTrue(argvs, "curl was never called")
        for argv in argvs:
            self.assertNotIn("-u", argv)
            self.assertNotIn("--user", argv)
            for arg in argv:
                self.assertNotIn(password, arg)
        # Authorized calls: 1 per path + the home-page body check.
        self.assertGreaterEqual(len(configs), 2)
        for path, mode in configs:
            self.assertEqual(mode, "600", path)
            self.assertFalse(os.path.exists(path), f"{path} left behind")
        self.assertEqual(os.listdir(self.cfgdir), [])

    def test_pass_keeps_password_off_argv_and_removes_config(self):
        login = "pw-" + secrets.token_hex(8)  # random per run, never a fixed value
        user = "name-" + secrets.token_hex(8)
        proc = self.run_smoke(user, login, user, login, trace=True)
        self.assertNotIn(user, proc.stdout + proc.stderr)
        self.assert_secret_never_on_command_line(user)
        self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
        self.assert_secret_never_on_command_line(login)
        self.assertNotIn(login, proc.stdout + proc.stderr)

    def test_cleanup_failure_fails_the_run(self):
        stub = os.path.join(self.bin, "rmdir")
        with open(stub, "w", encoding="utf-8") as fh:
            fh.write("#!/bin/sh\nexit 1\n")
        os.chmod(stub, 0o700)
        login = secrets.token_hex(8)
        proc = self.run_smoke("u", login, "u", login)
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("temporary login cleanup failed", proc.stderr)

    def test_fail_still_removes_config(self):
        wrong = "pw-" + secrets.token_hex(8)
        proc = self.run_smoke("u", "right-" + secrets.token_hex(4), "u", wrong, paths="/")
        self.assertNotEqual(proc.returncode, 0)
        self.assert_secret_never_on_command_line(wrong)

    def test_password_with_quotes_backslashes_spaces_and_utf8(self):
        login = 'a "quoted" pa\\ss\\word é ' + secrets.token_hex(4)
        proc = self.run_smoke("u", login, "u", login, paths="/")
        self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
        self.assert_secret_never_on_command_line(login)

    def test_line_break_in_password_is_refused_before_any_request(self):
        proc = self.run_smoke("u", "x", "u", "line\nbreak", paths="/")
        self.assertEqual(proc.returncode, 64)
        self.assertFalse(os.path.exists(self.log), "curl ran despite a bad login")
        self.assertEqual(os.listdir(self.cfgdir), [])


if __name__ == "__main__":
    unittest.main()
