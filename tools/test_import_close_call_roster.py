import gzip
import hashlib
import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path

from import_close_call_roster import build_roster


class CloseCallRosterTest(unittest.TestCase):
    def test_includes_registered_zero_score_participant_and_rejects_wrong_digest(self):
        did = "did:key:z6MkowHQwsx9xr84WbWN3YCnKutyBnBXkT1ChKY4uEAAMzte"
        raw = ('{"output":{"owners":1,"standings":[{"fees":"0","key":"'+did+
               '","places":[],"position":"0","score":"0","sharing":0}],"zero_sum":"0.000000"}}').encode()
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            zipped = gzip.compress(raw)
            parts = [root / "p0", root / "p1"]
            parts[0].write_bytes(zipped[:40])
            parts[1].write_bytes(zipped[40:])
            dest = root / "roster.db"
            with self.assertRaisesRegex(ValueError, "digest"):
                build_roster(parts, dest, "0"*64, 1)
            self.assertFalse(dest.exists())
            build_roster(parts, dest, hashlib.sha256(raw).hexdigest(), 1)
            with closing(sqlite3.connect(dest)) as conn:
                self.assertEqual(conn.execute("select length(account) from contest_accounts").fetchall(), [(32,)])


if __name__ == "__main__":
    unittest.main()
