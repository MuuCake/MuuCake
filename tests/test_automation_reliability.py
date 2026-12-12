import io
import os
import shlex
import shutil
import subprocess
import tempfile
from datetime import datetime, timedelta, timezone
import sys
import unittest
from pathlib import Path
from urllib.error import HTTPError, URLError

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from github_retry import read_json
from verify_snake import validate, read_svg

DAY = "2026-12-12"


def svg(active=True, x=18, y=98):
    css = ".c{fill:var(--ce)}.c.c0{fill:var(--c1);animation-name:c0}"
    cls = "c c0" if active else "c"
    return (f'<svg xmlns="http://www.w3.org/2000/svg"><desc>Generated with '
            f'https://github.com/Platane/snk</desc><style>{css}</style>'
            f'<rect class="c" x="2" y="2"/><rect class="{cls}" '
            f'x="{x}" y="{y}"/></svg>')


def weeks(count):
    return [{"contributionDays": [{"date": "2026-11-29", "weekday": 0,
                                   "contributionCount": 0}]},
            {"contributionDays": [{"date": DAY, "weekday": 6,
                                   "contributionCount": count}]}]


class RetryTests(unittest.TestCase):
    def test_recovers_after_transient_http_failure(self):
        calls, waits = [], []
        def opener(*args, **kwargs):
            calls.append(1)
            if len(calls) < 3:
                raise HTTPError("url", 503, "busy", {}, None)
            return io.BytesIO(b'{"ok": true}')
        self.assertEqual(read_json(None, opener=opener, sleep=waits.append), {"ok": True})
        self.assertEqual(waits, [2, 4])

    def test_stops_after_three_retries(self):
        waits = []
        def opener(*args, **kwargs):
            raise URLError("connection")
        with self.assertRaises(URLError):
            read_json(None, opener=opener, sleep=waits.append)
        self.assertEqual(waits, [2, 4, 8])

    def test_auth_failure_not_retried(self):
        waits = []
        def opener(*args, **kwargs):
            raise HTTPError("url", 401, "unauthorized", {}, None)
        with self.assertRaises(HTTPError):
            read_json(None, opener=opener, sleep=waits.append)
        self.assertEqual(waits, [])

    def test_long_rate_limit_defers(self):
        waits = []
        def opener(*args, **kwargs):
            raise HTTPError("url", 429, "rate limited", {"Retry-After": "300"}, None)
        with self.assertRaises(HTTPError):
            read_json(None, opener=opener, sleep=waits.append)
        self.assertEqual(waits, [])


class SnakeTests(unittest.TestCase):
    def test_positive_today_both_themes(self):
        self.assertEqual(validate(weeks(1), DAY, {"light": svg(), "dark": svg()}), 1)

    def test_legitimate_zero(self):
        self.assertEqual(validate(weeks(0), DAY, {"light": svg(False)}), 0)

    def test_missing_positive_in_either_theme(self):
        with self.assertRaises(ValueError):
            validate(weeks(1), DAY, {"light": svg(), "dark": svg(False)})

    def test_wrong_day_or_grid(self):
        with self.assertRaises(ValueError):
            validate(weeks(1), "2026-12-13", {"light": svg()})
        with self.assertRaises(ValueError):
            validate(weeks(1), DAY, {"light": svg(x=2)})

    def test_invalid_svg(self):
        with self.assertRaises(ValueError):
            read_svg('<svg xmlns="http://www.w3.org/2000/svg"/>')


class PushTests(unittest.TestCase):
    """Use a real local bare remote; no network, credentials or GitHub writes."""
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.remote = self.root / "remote.git"
        self.runner = self.root / "runner"
        self.writer = self.root / "writer"
        self.git(self.root, "init", "--bare", "--initial-branch=main", str(self.remote))
        self.git(self.root, "clone", str(self.remote), str(self.runner))
        self.git(self.runner, "config", "user.name", "Test")
        self.git(self.runner, "config", "user.email", "test@example.invalid")
        (self.runner / "scripts").mkdir()
        (self.runner / "activity").mkdir()
        (self.runner / "activity/latest.md").write_text("Old snapshot\n")
        (self.runner / "README.md").write_text("Original README\n")
        shutil.copyfile(Path(__file__).resolve().parents[1] / "scripts/commit_daily_snapshot.sh",
                        self.runner / "scripts/commit_daily_snapshot.sh")
        # Deterministic generation stub: isolates git retry behavior from HTTP.
        (self.runner / "scripts/daily_stats.py").write_text(
            "from pathlib import Path\nfrom datetime import datetime, timezone\n"
            "d=datetime.now(timezone.utc).date().isoformat()\n"
            "Path('activity/latest.md').write_text(f'# Daily GitHub Snapshot — {d}\\n\\nDate: {d} (UTC)\\n')\n"
            "Path('generated.flag').touch()\n", encoding="utf-8")
        self.git(self.runner, "add", ".")
        self.git(self.runner, "commit", "-m", "Initial")
        self.git(self.runner, "push", "origin", "main")
        self.git(self.root, "clone", str(self.remote), str(self.writer))
        self.git(self.writer, "config", "user.name", "Manual author")
        self.git(self.writer, "config", "user.email", "manual@example.invalid")
        self.env = dict(os.environ, COMMIT_EMAIL="test@example.invalid",
                        GITHUB_OUTPUT=str(self.root / "output"),
                        GITHUB_STEP_SUMMARY=str(self.root / "summary"))

    def git(self, cwd, *args):
        result = subprocess.run(["git", *args], cwd=cwd, check=True,
                                text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        return result.stdout.strip()

    def snapshot(self, check=True, env=None):
        result = subprocess.run(["bash", "scripts/commit_daily_snapshot.sh"],
                                cwd=self.runner, env=env or self.env, text=True,
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        if check:
            self.assertEqual(result.returncode, 0, result.stdout)
        return result

    def competing_push_hook(self):
        # A concurrent writer pushes after the runner has started its push.
        hook = self.runner / ".git/hooks/pre-push"
        hook.write_text("#!/bin/sh\nrm -- \"$0\"\ngit -C " +
                        shlex.quote(str(self.writer)) + " push origin HEAD:main\n")
        hook.chmod(0o755)

    def remote_subjects(self):
        return self.git(self.remote, "log", "--format=%s", "main").splitlines()

    def test_conflict_preserves_manual_edit_and_no_duplicate(self):
        (self.writer / "README.md").write_text("Manual edit\n")
        self.git(self.writer, "add", "README.md")
        self.git(self.writer, "commit", "-m", "Manual README edit")
        self.competing_push_hook()
        result = self.snapshot()
        self.assertIn("Recoverable push failure", result.stdout)
        self.assertEqual(self.git(self.remote, "show", "main:README.md"), "Manual edit")
        self.snapshot()
        self.assertEqual(self.remote_subjects().count("docs: update daily GitHub stats"), 1)

    def test_competing_snapshot_not_duplicated(self):
        today = datetime.now(timezone.utc).date().isoformat()
        (self.writer / "activity/latest.md").write_text(
            f"# Daily GitHub Snapshot — {today}\n\nDate: {today} (UTC)\n")
        self.git(self.writer, "add", "activity/latest.md")
        self.git(self.writer, "commit", "-m", "docs: update daily GitHub stats")
        self.competing_push_hook()
        self.snapshot()
        self.assertEqual(self.remote_subjects().count("docs: update daily GitHub stats"), 1)

    def test_cross_midnight_prevents_push(self):
        fake_bin = self.root / "bin"
        fake_bin.mkdir()
        date_cmd = fake_bin / "date"
        today = datetime.now(timezone.utc).date()
        tomorrow = today + timedelta(days=1)
        date_cmd.write_text(
            "#!/bin/sh\nif [ -f generated.flag ]; then\n"
            f"  echo {tomorrow.isoformat()}\nelse\n  echo {today.isoformat()}\nfi\n")
        date_cmd.chmod(0o755)
        result = self.snapshot(check=False,
                               env=dict(self.env, PATH=str(fake_bin) + ":" + self.env["PATH"]))
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("UTC date changed", result.stdout)
        self.assertEqual(self.remote_subjects().count("docs: update daily GitHub stats"), 0)
