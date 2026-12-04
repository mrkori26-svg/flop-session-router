import { deepEqual, rejects } from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FinalizedIndex, type FinalitySource } from "../src/finalized-index.js";
import { TESTNET_MARKET_GENESIS } from "../src/testnet-marketplace.js";

const hash = (n: number) => "0x" + n.toString(16).padStart(64, "0");

test("incremental index resumes on disk and stops on incompatible finalized ancestry", async () => {
  const dir = mkdtempSync(join(tmpdir(), "finality-index-"));
  const db = join(dir, "finality.sqlite3");
  let head = 105;
  let conflict = false;
  const header = (height: number) => ({
    height, hash: hash(height), parentHash: hash(conflict && height === 105 ? 97 : height - 1)
  });
  const source: FinalitySource = {
    async genesis() { return TESTNET_MARKET_GENESIS; },
    async finalized() { return header(head); },
    async block(height) { return header(height); }
  };
  let index = new FinalizedIndex(db, TESTNET_MARKET_GENESIS);
  try {
    deepEqual(await index.advance(source, 101, 2), { first: 101, indexedTo: 102, sourceFinalizedHeight: 105, added: 2 });
    index.close();
    index = new FinalizedIndex(db, TESTNET_MARKET_GENESIS);
    deepEqual(await index.advance(source, 101, 2), { first: 101, indexedTo: 104, sourceFinalizedHeight: 105, added: 2 });
    conflict = true;
    await rejects(index.advance(source, 101, 2), /FINALIZED_PARENT_MISMATCH/);
    deepEqual(index.latest()?.height, 104);
    conflict = false;
    deepEqual(await index.advance(source, 101, 2), { first: 101, indexedTo: 105, sourceFinalizedHeight: 105, added: 1 });
    head = 104;
    await rejects(index.advance(source, 101, 1), /FINALIZED_HEAD_REGRESSED/);
    await rejects(index.advance({ ...source, async genesis() { return hash(0); } }, 101, 1), /WRONG_GENESIS/);
  } finally {
    index.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
