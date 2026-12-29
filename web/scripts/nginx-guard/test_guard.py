import io
import json
import os
import stat
import subprocess
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest.mock import patch

import guard

GOOD = b"server {\n    # site\n}\n"
COMMENT = b"# known marker"
# 只有惰性注释，不保存或执行攻击载荷
ROWS = [b"# inert-weifile.sbs-iframe-" + str(i).encode() for i in range(10)]
BLOCK = b"\n".join([COMMENT, *ROWS, b"", b""])
BEFORE = GOOD.replace(b"}", BLOCK + b"}")
CURL_OK = (b"HTTP/1.1 200 OK\r\nContent-Security-Policy: frame-src 'none'\r\n\r\n"
           b'<meta http-equiv="Content-Security-Policy">')


class Fixture(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.state = self.root / "state"
        self.tree = self.root / "nginx"
        for p in (self.state, self.tree, self.tree / "sites-available", self.tree / "sites-enabled",
                  self.tree / "conf.d", self.tree / "modules-enabled"):
            p.mkdir(mode=0o700)
        self.site = self.tree / "sites-available/mapletools-web"
        self.link = self.tree / "sites-enabled/mapletools-web"
        self.link.symlink_to(self.site)
        self.site.write_bytes(BEFORE)
        self.site.chmod(0o644)
        main = b"http {\n    " + guard.INCLUDE + b"\n}\n"
        (self.tree / "nginx.conf").write_bytes(main)
        (self.tree / "mime.types").write_bytes(b"types {}")
        deps = {"mime.types": guard.digest(b"types {}")}
        (self.state / "approved.conf").write_bytes(GOOD)
        self.commands = []
        self.out = io.StringIO()
        self.worker_sets = [{"10"}, {"11"}]
        self.handler = self.fake_command
        self.patch(patch.multiple(guard, NGINX=self.tree, STATE=self.state, SITE=self.site,
                                  OWNER=(os.getuid(), self.site.stat().st_gid), MAIN_SHA=guard.digest(main),
                                  DEPS_SHA=guard.digest(json.dumps(deps, sort_keys=True).encode()),
                                  SITE_SHA=guard.digest(GOOD), COMMENT_SHA=guard.digest(COMMENT),
                                  DIRECTIVES_SHA=guard.digest(b"\n".join(ROWS))))
        self.patch(patch.object(guard, "command", side_effect=self.dispatch))
        self.patch(patch.object(guard, "workers", side_effect=lambda pid: self.worker_sets.pop(0)))
        self.patch(patch.object(guard.time, "sleep"))

    def patch(self, mock):
        result = mock.start()
        self.addCleanup(mock.stop)
        return result

    def fake_command(self, *args):
        if args[1:2] == ("show",):
            return b"100\n"
        if args[0] == "/usr/bin/curl":
            return CURL_OK
        if args[1:3] == ("-t", "-c"):
            self.assertIn(str(self.state), args[3])
            self.assertEqual((Path(args[3]).parent / self.site.name).read_bytes(), GOOD)
            self.assertNotIn(guard.INCLUDE, Path(args[3]).read_bytes())
            if self.site.read_bytes() != GOOD:
                self.assertEqual(self.events()[-1]["action"], "prepared")
                self.assertEqual((self.folder() / "before.conf").read_bytes(), self.site.read_bytes())
        if args[1:2] == ("reload",):
            self.assertEqual(self.site.read_bytes(), GOOD)
            self.assertEqual(self.events()[-1]["action"], "replaced")
        return b""

    def dispatch(self, *args):
        self.commands.append(args)
        return self.handler(*args)

    def events(self):
        log = self.state / "events.jsonl"
        return [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []

    def folder(self):
        return self.state / self.events()[-1]["id"]

    def run_guard(self, mode="run"):
        with redirect_stdout(self.out), redirect_stderr(self.out):
            return guard.handle(mode)

    def count(self, value):
        return sum(value in cmd for cmd in self.commands)

    def test_clean_run_is_passive(self):
        self.site.write_bytes(GOOD)
        self.assertEqual(self.run_guard(), 0)
        self.assertEqual(self.commands, [])
        self.assertEqual(self.events(), [])
        self.assertEqual(self.run_guard("verify"), 0)
        self.assertEqual(self.count("-t"), 2)
        self.assertEqual(self.count("reload"), 0)

    def test_read_only_modes(self):
        for mode in ("verify", "status"):
            self.assertEqual(self.run_guard(mode), 2)
        self.assertEqual(self.site.read_bytes(), BEFORE)
        self.assertFalse(self.events() or self.commands)

    def test_one_cleanup_with_private_evidence(self):
        self.assertEqual(self.run_guard(), 0)
        self.assertEqual([e["action"] for e in self.events()], ["prepared", "replaced", "verified"])
        self.assertEqual(self.events()[-1]["lines"], [[3, 14]])
        self.assertEqual(self.events()[-1]["after"], guard.digest(GOOD))
        self.assertEqual(self.site.read_bytes(), GOOD)
        self.assertEqual(stat.S_IMODE(self.site.stat().st_mode), 0o644)
        self.assertEqual((self.folder() / "before.conf").read_bytes(), BEFORE)
        self.assertEqual((self.folder() / "approved.conf").read_bytes(), GOOD)
        diff = (self.folder() / "to-approved.diff").read_bytes()
        self.assertIn(b"-" + ROWS[0], diff)
        self.assertEqual(self.events()[-1]["diff_sha256"], guard.digest(diff))
        self.assertNotIn("inert-weifile", (self.state / "events.jsonl").read_text() + self.out.getvalue())
        for p in (*self.folder().iterdir(), self.state / "events.jsonl"):
            self.assertEqual(stat.S_IMODE(p.stat().st_mode), 0o600)
        self.assertEqual(self.run_guard(), 0)
        self.assertEqual(len(self.events()), 3)
        self.assertEqual(self.count("reload"), 1)
        self.assertEqual(self.count("-t"), 2)
        self.assertEqual(self.count("/usr/bin/curl"), 1)

    def test_multiple_known_blocks_and_indent(self):
        self.site.write_bytes(BLOCK.replace(b"#", b"  #") + BEFORE + BLOCK)
        self.assertEqual(self.run_guard(), 0)
        self.assertEqual(len(self.events()[-1]["lines"]), 3)
        self.assertEqual(self.site.read_bytes(), GOOD)

    def test_any_other_changes_only_review(self):
        for data in (GOOD + b"# weifile.sbs iframe\n", GOOD + b"# maintenance\n", BEFORE + b"# other\n",
                     BEFORE.replace(ROWS[0], b"# altered"), BEFORE[:-2], GOOD[:-1], b"", BLOCK):
            with self.subTest(data_length=len(data)):
                self.site.write_bytes(data)
                self.assertEqual(self.run_guard(), 2)
                self.assertEqual(self.events()[-1]["action"], "review")
                self.assertNotIn("after", self.events()[-1])
                self.assertEqual(self.site.read_bytes(), data)
                self.assertEqual((self.folder() / "before.conf").read_bytes(), data)
        self.assertFalse(self.commands)

    def test_scope_drift_and_link_refuse(self):
        for target in (self.tree / "conf.d/extra.conf", self.tree / "sites-enabled/other",
                       self.tree / "modules-enabled/unexpected.conf", self.tree / "mime.types",
                       self.tree / "nginx.conf", self.state / "approved.conf"):
            with self.subTest(target=target.name):
                old = target.read_bytes() if target.exists() else None
                target.write_bytes(b"# unapproved")
                self.assertEqual(self.run_guard(), 1)
                self.assertEqual(self.events()[-1]["action"], "review")
                if old is not None:
                    target.write_bytes(old)
                else:
                    target.unlink()
        self.link.unlink()
        self.link.symlink_to(self.tree / "mime.types")
        self.assertEqual(self.run_guard(), 1)
        self.assertEqual(self.site.read_bytes(), BEFORE)
        self.assertFalse(self.commands)

    def test_unsafe_files_never_written(self):
        self.site.chmod(0o666)
        self.assertEqual(self.run_guard(), 1)
        self.site.chmod(0o644)
        other = self.root / "other"
        os.link(self.site, other)
        self.assertEqual(self.run_guard(), 1)
        self.site.unlink()
        self.site.symlink_to(other)
        self.assertEqual(self.run_guard(), 1)
        self.assertEqual(other.read_bytes(), BEFORE)
        self.assertFalse(self.commands)

    def test_preservation_failure(self):
        with patch.object(guard, "write_file", side_effect=OSError(28, "No space")):
            self.assertEqual(self.run_guard(), 1)
        self.assertIn("preserve:", self.events()[-1]["reason"])
        self.assertEqual(self.site.read_bytes(), BEFORE)
        self.assertFalse(self.commands)

    def test_archive_readback_before_write(self):
        def broken_write(path, data):
            path.write_bytes(data[:-1])
        with patch.object(guard, "write_file", side_effect=broken_write):
            self.assertEqual(self.run_guard(), 1)
        self.assertIn("archive-readback-failed", self.events()[-1]["reason"])
        self.assertEqual(self.site.read_bytes(), BEFORE)
        self.assertFalse(self.commands)

    def test_private_diagnostic(self):
        def reject(*args):
            raise subprocess.CalledProcessError(1, args, stderr=b"private-diagnostic")
        self.handler = reject
        self.assertEqual(self.run_guard(), 1)
        self.assertEqual(self.events()[-1]["reason"], "candidate-test:nginx-exit-1")
        self.assertEqual((self.folder() / "error.txt").read_bytes(), b"private-diagnostic")
        self.assertNotIn("private-diagnostic", (self.state / "events.jsonl").read_text() + self.out.getvalue())
        self.assertEqual(self.site.read_bytes(), BEFORE)

    def test_no_audit_no_change(self):
        (self.state / "events.jsonl").symlink_to(self.site)
        with self.assertRaises(OSError):
            self.run_guard()
        self.assertEqual(self.site.read_bytes(), BEFORE)
        self.assertFalse(self.commands)

    def test_history_does_not_expose_payload(self):
        with redirect_stdout(self.out):
            guard.history()
            self.assertEqual(self.run_guard(), 0)
            guard.history()
        self.assertIn("暂无清除或待复核记录", self.out.getvalue())
        self.assertIn("已清除并验收", self.out.getvalue())
        self.assertNotIn("inert-weifile", self.out.getvalue())

    def test_preflight_failure(self):
        self.handler = lambda *args: guard.require(False, "test-rejected")
        self.assertEqual(self.run_guard(), 1)
        self.assertEqual(self.events()[-1]["reason"], "candidate-test:test-rejected")
        self.assertEqual(self.site.read_bytes(), BEFORE)
        self.assertEqual(self.count("reload"), 0)

    def test_race_during_preflight(self):
        def concurrent(*args):
            if "-c" in args:
                self.site.write_bytes(GOOD + b"# legitimate edit\n")
                return b""
            return self.fake_command(*args)
        self.handler = concurrent
        self.assertEqual(self.run_guard(), 1)
        self.assertEqual(self.site.read_bytes(), GOOD + b"# legitimate edit\n")
        self.assertIn("concurrently", self.events()[-1]["reason"])
        self.assertEqual(self.count("reload"), 0)

    def test_recheck_failure_never_restores_injection(self):
        def reject(*args):
            if args[1:] == ("-t",):
                raise guard.Unsafe("bad-installed")
            return self.fake_command(*args)
        self.handler = reject
        self.assertEqual(self.run_guard(), 1)
        self.assertEqual(self.site.read_bytes(), GOOD)
        self.assertEqual(self.events()[-1]["action"], "failed")
        self.assertEqual(self.count("reload"), 0)

    def test_reload_failure_recorded(self):
        def reject(*args):
            if "reload" in args:
                raise guard.Unsafe("no-reload")
            return self.fake_command(*args)
        self.handler = reject
        self.assertEqual(self.run_guard(), 1)
        self.assertEqual(self.count("reload"), 1)
        self.assertEqual(self.events()[-1]["reason"], "reload:no-reload")
        self.assertEqual(self.site.read_bytes(), GOOD)

    def test_worker_change_required(self):
        self.worker_sets[1] = {"10"}
        self.assertEqual(self.run_guard(), 1)
        self.assertIn("worker-generation", self.events()[-1]["reason"])
        self.assertEqual(self.count("/usr/bin/curl"), 0)

    def test_postcheck_no_retry(self):
        self.handler = lambda *args: CURL_OK + b"weifile.sbs" if "curl" in args[0] else self.fake_command(*args)
        self.assertEqual(self.run_guard(), 1)
        self.assertEqual(self.events()[-1]["action"], "failed")
        self.assertEqual(self.count("/usr/bin/curl"), 1)
        self.assertEqual(self.count("reload"), 1)
        self.assertEqual(self.site.read_bytes(), GOOD)


if __name__ == "__main__":
    unittest.main()
