"""Offline checks for the temporary R2 verification (#517)."""
from __future__ import annotations

import base64
import importlib.util
import json
import tempfile
import unittest
from contextlib import closing
import sqlite3
from pathlib import Path
from unittest.mock import patch

from kis_token_store import CONFIG, R2TokenStore
from test_kis_shared_token import FakeR2

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("r2_check", ROOT / "automation" / "r2_token_store_check.py")
check = importlib.util.module_from_spec(spec)
spec.loader.exec_module(check)


class DeletableR2(FakeR2):
    def delete_object(self, *, Bucket, Key):
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("DELETE FROM objects WHERE bucket = ? AND key = ?", (Bucket, Key))

    def count(self):
        with closing(sqlite3.connect(self.path)) as db:
            return db.execute("SELECT COUNT(*) FROM objects").fetchone()[0]


class IgnoresConditions(DeletableR2):
    def put_object(self, *, Bucket, Key, Body, IfMatch=None, IfNoneMatch=None):
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("INSERT OR REPLACE INTO objects VALUES (?, ?, ?, ?)", (Bucket, Key, Body, '"same"'))
        return {"ETag": '"same"'}


class R2CheckTest(unittest.TestCase):
    def run_check(self, client_type):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        client = client_type(str(Path(directory.name) / "r2.sqlite"))
        store = R2TokenStore(client, "synthetic-bucket", b"x" * 32, check.FAKE_BASE_URL, "synthetic")
        lines = []
        return check.run(store, pause=lambda: None, report=lines.append), lines, client

    def test_all_steps_pass_and_object_is_removed(self):
        passed, lines, client = self.run_check(DeletableR2)
        self.assertTrue(passed)
        self.assertEqual([line.split()[0] for line in lines], ["PASS"] * 9)
        self.assertEqual(client.count(), 0)

    def test_unconditional_store_fails_and_is_cleaned_up(self):
        passed, lines, client = self.run_check(IgnoresConditions)
        self.assertFalse(passed)
        self.assertIn("FAIL second_create_rejected", lines)
        self.assertIn("PASS cleanup", lines)
        self.assertEqual(client.count(), 0)

    def test_missing_or_invalid_config_prints_only_the_step(self):
        secret = "synthetic-secret-value"
        cases = (("", "FAIL secret_present"), (json.dumps({"account_id": secret}), "FAIL config_format"),
                 (base64.b64encode(secret.encode()).decode(), "FAIL config_format"))
        for raw, expected in cases:
            with patch.dict("os.environ", {CONFIG: raw}), patch("builtins.print") as printed:
                self.assertEqual(check.main(), 1)
            printed.assert_called_once_with(expected)

    def test_workflow_cannot_run_before_merge_or_reach_kis(self):
        text = (ROOT / ".github/workflows/r2_token_store_check.yml").read_text()
        for forbidden in ("pull_request:", "schedule:", "workflow_dispatch", "KIS_APP_"):
            self.assertNotIn(forbidden, text)
        self.assertIn("branches: [data-validation-mvp]", text)


if __name__ == "__main__":
    unittest.main()
