"""Build a private SQLite eligibility index from the referee's frozen Close Call record."""
import argparse
import gzip
import hashlib
import io
import re
import sqlite3
import tempfile
from pathlib import Path

FINAL_SHA = "b642411aac2a3e336e97ee19aac9228d5d249b76bd41a56d4535f8be3d2f9d27"
FINAL_OWNERS = 18_790_926
ALPHABET = b"123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
DIGITS = {char: num for num, char in enumerate(ALPHABET)}
PAIRS = {bytes((a, b)): i*58+j for i, a in enumerate(ALPHABET) for j, b in enumerate(ALPHABET)}
DID = rb'"key":"did:key:z([1-9A-HJ-NP-Za-km-z]{47})"'
ROW = re.compile(rb'\{"fees":[^{}]+?,' + DID + rb',"places":\[[^\]]*\],"position":[^{}]+?,"score":[^{}]+?,"sharing":\d+\}')
BLOCK = 8 * 1024 * 1024


class JoinedParts(io.RawIOBase):
    def __init__(self, paths):
        self.paths = iter(paths)
        self.current = None

    def readable(self):
        return True

    def readinto(self, buf):
        while True:
            if self.current is None:
                path = next(self.paths, None)
                if path is None:
                    return 0
                self.current = path.open("rb")
            size = self.current.readinto(buf)
            if size:
                return size
            self.current.close()
            self.current = None

    def close(self):
        if self.current is not None:
            self.current.close()
        super().close()


def public_account(digits):
    number = DIGITS[digits[0]]
    for offset in range(1, len(digits), 2):
        number = number * 3364 + PAIRS[digits[offset:offset+2]]
    public_key = number.to_bytes(34, "big")
    if public_key[:2] != b"\xed\x01":
        raise ValueError("unsupported DID key")
    return public_key[2:]


def build_roster(parts, destination, expected_sha=FINAL_SHA, expected_owners=FINAL_OWNERS):
    if destination.exists():
        raise FileExistsError(destination)
    with tempfile.TemporaryDirectory(prefix="close-call-roster-", dir=destination.parent) as stage:
        path = Path(stage) / "database"
        conn = sqlite3.connect(path)
        try:
            conn.executescript("""
                PRAGMA journal_mode=OFF;
                PRAGMA synchronous=OFF;
                PRAGMA cache_size=-131072;
                CREATE TABLE contest_accounts (account BLOB NOT NULL CHECK(length(account)=32));
            """)
            sha, carry, count = hashlib.sha256(), b"", 0
            with io.BufferedReader(JoinedParts(parts)) as record, gzip.GzipFile(fileobj=record) as stream:
                while chunk := stream.read(BLOCK):
                    sha.update(chunk)
                    available = carry + chunk
                    end = available.rfind(b"}")
                    if end < 0 or len(available)-end > BLOCK:
                        raise ValueError("invalid record boundary")
                    carry = available[end+1:]
                    batch = [(public_account(row[1]),) for row in ROW.finditer(available,0,end+1)]
                    conn.executemany("INSERT INTO contest_accounts VALUES (?)",batch)
                    count += len(batch)
            if sha.hexdigest() != expected_sha:
                raise ValueError("final referee digest mismatch")
            if count != expected_owners:
                raise ValueError(f"expected {expected_owners} registered accounts, found {count}")
            conn.execute("CREATE UNIQUE INDEX contest_accounts_key ON contest_accounts(account)")
            conn.commit()
            if conn.execute("PRAGMA quick_check").fetchone() != ("ok",):
                raise ValueError("index verification failed")
        finally:
            conn.close()
        path.rename(destination)
    return count


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("destination",type=Path)
    cli.add_argument("parts",type=Path,nargs=3,help="Parts 00, 01 and 02 in that order")
    args = cli.parse_args()
    print(f"Verified {build_roster(args.parts,args.destination):,} Trading Contest accounts")
