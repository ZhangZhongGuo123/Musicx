from __future__ import annotations

import io
import os
import socket
import subprocess
import sys
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from unittest.mock import patch

import app as musicx
from musicx import launcher
from musicx.launcher import StartupCancelled, configure_environment


class LocalAccessTest(unittest.TestCase):
    def setUp(self):
        self.client = musicx.app.test_client()
        self.password_config = patch.dict(
            musicx.app.config, {"MUSICX_ACCESS_PASSWORD": ""}
        )
        self.password_config.start()
        self.addCleanup(self.password_config.stop)

    def test_rejects_non_local_host_headers(self):
        response = self.client.get("/", base_url="http://attacker.example")
        self.assertEqual(response.status_code, 403)

    def test_rejects_cross_origin_writes_without_lan_auth(self):
        response = self.client.post(
            "/api/not-a-route",
            headers={"Origin": "http://attacker.example"},
        )
        self.assertEqual(response.status_code, 403)

    def test_rejects_writes_without_an_origin_header(self):
        response = self.client.post("/api/not-a-route")
        self.assertEqual(response.status_code, 403)

    def test_allows_same_origin_writes_without_lan_auth(self):
        response = self.client.post(
            "/api/not-a-route",
            headers={"Origin": "http://localhost"},
        )
        self.assertEqual(response.status_code, 404)

    def test_lan_mode_requires_basic_auth(self):
        musicx.app.config["MUSICX_ACCESS_PASSWORD"] = "long-enough-password"
        unauthenticated = self.client.get("/static/index.html")
        self.assertEqual(unauthenticated.status_code, 401)
        self.assertIn("WWW-Authenticate", unauthenticated.headers)

        wrong_password = self.client.get(
            "/static/index.html",
            auth=("musicx", "incorrect-password"),
        )
        self.assertEqual(wrong_password.status_code, 401)

        authenticated = self.client.get(
            "/static/index.html",
            auth=("musicx", "long-enough-password"),
        )
        authenticated.close()
        self.assertEqual(authenticated.status_code, 200)

    def test_lan_mode_retries_when_custom_password_is_too_short(self):
        answers = iter(["2", "y", "", "y"])
        passwords = iter(["short", "a-long-enough-password", "a-long-enough-password"])
        environ: dict[str, str] = {}
        configure_environment(
            input_fn=lambda _prompt: next(answers),
            password_fn=lambda _prompt: next(passwords),
            output_fn=lambda _message: None,
            environ=environ,
        )
        self.assertEqual(
            environ["MUSICX_ACCESS_PASSWORD"], "a-long-enough-password"
        )

    def test_lan_mode_rejects_cross_origin_authenticated_writes(self):
        musicx.app.config["MUSICX_ACCESS_PASSWORD"] = "long-enough-password"
        response = self.client.post(
            "/api/not-a-route",
            headers={"Origin": "http://attacker.example"},
            auth=("musicx", "long-enough-password"),
        )
        self.assertEqual(response.status_code, 403)

    def test_lan_mode_accepts_unicode_passwords(self):
        password = "音乐工作站访问安全密钥确认"
        musicx.app.config["MUSICX_ACCESS_PASSWORD"] = password
        response = self.client.get(
            "/static/index.html",
            auth=("musicx", password),
        )
        response.close()
        self.assertEqual(response.status_code, 200)


class StartupOptionsTest(unittest.TestCase):
    def test_launcher_uses_imported_app_module_for_server_start(self):
        with (
            patch("sys.stdin", io.StringIO("")),
            patch.dict(os.environ, {"MUSICX_HOST": ""}),
            patch.object(musicx, "run_server") as run_server,
            patch("builtins.print"),
        ):
            launcher.main([])
        run_server.assert_called_once_with()

    def test_launcher_starts_server_and_serves_setup_state(self):
            root = Path(__file__).resolve().parents[1]
            with socket.socket() as listener:
                listener.bind(("127.0.0.1", 0))
                port = listener.getsockname()[1]
            environment = os.environ.copy()
            environment.update({
                "MUSICX_HOST": "127.0.0.1",
                "MUSICX_PORT": str(port),
                "MUSICX_NO_BROWSER": "1",
            })
            environment.pop("MUSICX_ACCESS_PASSWORD", None)
            process = subprocess.Popen(
                [
                    sys.executable,
                    "-m",
                    "musicx.launcher",
                    "--non-interactive",
                ],
                cwd=root,
                env=environment,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
            )
            try:
                deadline = time.monotonic() + 45
                last_error: Exception | None = None
                while time.monotonic() < deadline:
                    if process.poll() is not None:
                        stderr = process.stderr.read().decode("utf-8", errors="replace")
                        self.fail(f"Launcher exited with {process.returncode}: {stderr}")
                    try:
                        with urllib.request.urlopen(
                            f"http://127.0.0.1:{port}/api/setup/state",
                            timeout=2,
                        ) as response:
                            self.assertEqual(response.status, 200)
                            self.assertIn(b'"done"', response.read())
                        break
                    except (TimeoutError, urllib.error.URLError) as exc:
                        last_error = exc
                        time.sleep(0.25)
                else:
                    self.fail(f"Setup endpoint did not become ready: {last_error}")
            finally:
                try:
                    if process.poll() is None:
                        process.terminate()
                except ProcessLookupError:
                    pass
                try:
                    process.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait(timeout=10)
                if process.stderr:
                    process.stderr.close()

    def test_local_defaults_remove_any_lan_password(self):
        environ = {
            "MUSICX_ACCESS_PASSWORD": "stale-password",
            "MUSICX_NO_BROWSER": "1",
        }
        answers = iter(["", "", ""])
        configure_environment(
            input_fn=lambda _prompt: next(answers),
            password_fn=lambda _prompt: self.fail("local mode must not ask for a password"),
            output_fn=lambda _message: None,
            environ=environ,
        )
        self.assertEqual(environ["MUSICX_HOST"], "127.0.0.1")
        self.assertEqual(environ["MUSICX_PORT"], "5000")
        self.assertNotIn("MUSICX_ACCESS_PASSWORD", environ)
        self.assertEqual(environ["MUSICX_NO_BROWSER"], "1")

    def test_lan_mode_configures_password_and_port(self):
        answers = iter(["2", "y", "5050", "y"])
        passwords = iter(["a-custom-password", "a-custom-password"])
        environ: dict[str, str] = {}
        configure_environment(
            input_fn=lambda _prompt: next(answers),
            password_fn=lambda _prompt: next(passwords),
            output_fn=lambda _message: None,
            environ=environ,
        )
        self.assertEqual(environ["MUSICX_HOST"], "0.0.0.0")
        self.assertEqual(environ["MUSICX_PORT"], "5050")
        self.assertEqual(environ["MUSICX_ACCESS_PASSWORD"], "a-custom-password")
        self.assertNotIn("MUSICX_NO_BROWSER", environ)

    def test_lan_mode_aborts_without_explicit_confirmation(self):
        answers = iter(["2", "n"])
        with self.assertRaises(StartupCancelled):
            configure_environment(
                input_fn=lambda _prompt: next(answers),
                password_fn=lambda _prompt: self.fail("password must not be requested"),
                output_fn=lambda _message: None,
                environ={},
            )

    def test_lan_mode_can_generate_a_random_password(self):
        answers = iter(["2", "y", "", "n"])
        environ: dict[str, str] = {}
        configure_environment(
            input_fn=lambda _prompt: next(answers),
            password_fn=lambda _prompt: "",
            output_fn=lambda _message: None,
            environ=environ,
        )
        self.assertGreaterEqual(len(environ["MUSICX_ACCESS_PASSWORD"]), 24)


if __name__ == "__main__":
    unittest.main()
