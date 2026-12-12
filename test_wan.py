import hashlib
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch
from subprocess import CompletedProcess

import history
import probe


class WanTests(unittest.TestCase):
    def test_partial_and_changed_transfers(self):
        body = b"a" * 32768
        spec = {"url": "https://example.org/file", "bytes": len(body),
                "sha256": hashlib.sha256(body).hexdigest()}
        client = {"server": "192.0.2.1", "port": 4443}
        for data, code, error in [(body, 0, None), (body[:16384], 28, "Partial transfer"),
                                  (body[:-1], 0, "Size changed"), (body.upper(), 0, "Hash mismatch")]:
            def curl(args, **kwargs):
                Path(args[args.index("--output") + 1]).write_bytes(data)
                return CompletedProcess(args, code, "200 0.1 0.2 1.0")
            with patch("probe.subprocess.run", side_effect=curl):
                result, _ = probe.download(spec, client)
            self.assertEqual(result["bytes"], len(data))
            self.assertEqual(result["error"], error)
            self.assertEqual(result["ok"], error is None)

    def test_upgrade_gaps_and_retention(self):
        old = {"lastSuccess": 120, "history": [[120, True]]}
        previous = {"time": 120, "sites": {"branch": {"edge": old}}}
        row = {"transfers": {"direct": {}}, "reality": False, "ok": False}
        current = probe.update(previous, [("branch", "edge", row)], 240)
        self.assertIsNone(row["lastSuccess"])
        with tempfile.TemporaryDirectory() as work:
            root = Path(work)
            history.save(root, previous, current, 1)
            history.save(root, previous, current, 1)
            db = sqlite3.connect(root / "history.sqlite")
            try:
                def samples(metric):
                    return history.query(db, dict(start=0, minutes=360, metric=metric))["samples"]
                self.assertEqual(samples("auth"), [("branch", "edge", 1, 1, 1, None, 2)])
                self.assertEqual(samples("reality"), [("branch", "edge", 2, 0, 1, 4, 4)])
                self.assertEqual(history.query(db, {"minute": 3})["sites"], {})
                with self.assertRaises(ValueError):
                    samples("unknown")
                history.save(root, current, {"time": 90000, "sites": {}}, 1)
                self.assertEqual(samples("reality"), [])
                self.assertEqual(samples("auth"), [])
            finally:
                db.close()
