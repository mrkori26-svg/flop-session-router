import { DatabaseSync } from "node:sqlite";
import { TESTNET_MARKET_GENESIS } from "./testnet-marketplace.js";

interface Header {
  height: number;
  hash: string;
  parentHash: string;
}

export interface FinalitySource {
  genesis(): Promise<string>;
  finalized(): Promise<Header>;
  block(height: number): Promise<Header>;
}

const hashPattern = /^0x[0-9a-f]{64}$/;
function checked(header: Header, height = header.height) {
  if (!Number.isSafeInteger(height) || height < 0 || header.height !== height ||
      !hashPattern.test(header.hash) || !hashPattern.test(header.parentHash)) throw Error("INVALID_HEADER");
  return header;
}

export class FinalizedIndex {
  private readonly db: DatabaseSync;

  constructor(path: string, private readonly genesis: string) {
    if (!hashPattern.test(genesis)) throw Error("INVALID_GENESIS");
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL");
    this.db.exec("CREATE TABLE IF NOT EXISTS finalized_header (genesis TEXT NOT NULL, height INTEGER NOT NULL, hash TEXT NOT NULL, parent_hash TEXT NOT NULL, PRIMARY KEY(genesis,height))");
  }

  close() { this.db.close(); }

  latest(): Header | undefined {
    return this.db.prepare("SELECT height, hash, parent_hash AS parentHash FROM finalized_header WHERE genesis = ? ORDER BY height DESC LIMIT 1")
      .get(this.genesis) as unknown as Header | undefined;
  }

  async advance(source: FinalitySource, first: number, limit: number) {
    if (!Number.isSafeInteger(first) || first < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 64) {
      throw Error("INVALID_SCAN_RANGE");
    }
    if (await source.genesis() !== this.genesis) throw Error("WRONG_GENESIS");
    const head = checked(await source.finalized());
    const previous = this.latest();
    if (previous && previous.height > head.height) throw Error("FINALIZED_HEAD_REGRESSED");
    if (previous && checked(await source.block(previous.height), previous.height).hash !== previous.hash) {
      throw Error("FINALIZED_CHECKPOINT_MISMATCH");
    }
    const earliest = this.db.prepare("SELECT min(height) AS height FROM finalized_header WHERE genesis = ?")
      .get(this.genesis)?.height;
    if (typeof earliest === "number" && earliest !== first) throw Error("INDEX_START_CHANGED");
    const pending: Header[] = [];
    const from = previous ? previous.height + 1 : first;
    let parent = previous?.hash;
    // Verify the start of partial coverage against the preceding canonical header.
    if (!parent && from > 0 && from <= head.height) parent = checked(await source.block(from - 1), from - 1).hash;
    for (let height = from; height <= head.height && pending.length < limit; height++) {
      const header = checked(height === head.height ? head : await source.block(height), height);
      if (parent && parent !== header.parentHash) throw Error("FINALIZED_PARENT_MISMATCH");
      if (height === 0 && header.hash !== this.genesis) throw Error("WRONG_GENESIS");
      pending.push(header);
      parent = header.hash;
    }
    if (previous?.height === head.height && previous.hash !== head.hash) throw Error("FINALIZED_CHECKPOINT_MISMATCH");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.latest();
      if (existing?.hash !== previous?.hash || existing?.height !== previous?.height) throw Error("INDEX_CONCURRENT_ADVANCE");
      const insert = this.db.prepare("INSERT INTO finalized_header(genesis,height,hash,parent_hash) VALUES (?,?,?,?)");
      for (const header of pending) insert.run(this.genesis, header.height, header.hash, header.parentHash);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return { first, indexedTo: pending.at(-1)?.height ?? previous?.height ?? null, sourceFinalizedHeight: head.height, added: pending.length };
  }
}

const rpcUrl = "https://testnet.flop.network/";

export function officialTestnetFinalitySource(): FinalitySource {
  async function rpc(method: string, params: readonly (string | number)[]) {
    const response = await fetch(rpcUrl, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(6000),
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
    });
    if (!response.ok || !response.body) throw Error("FINALITY_RPC_UNAVAILABLE");
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 32_768) throw Error("FINALITY_RPC_OVERSIZED");
        chunks.push(value);
      }
    } finally { await reader.cancel().catch(() => {}); }
    const reply = JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
    if (reply?.jsonrpc !== "2.0" || reply.id !== 1 || reply.error || reply.result == null) throw Error("FINALITY_RPC_INVALID");
    return reply.result as unknown;
  }
  function chainHash(value: unknown): string {
    if (typeof value !== "string" || !hashPattern.test(value)) throw Error("FINALITY_RPC_INVALID_HASH");
    return value;
  }
  async function byHash(hash: string) {
    const value = await rpc("chain_getHeader", [hash]) as { number?: unknown; parentHash?: unknown };
    if (typeof value.number !== "string" || !/^0x[0-9a-f]{1,13}$/.test(value.number)) throw Error("FINALITY_RPC_INVALID_HEIGHT");
    return checked({ height: Number.parseInt(value.number, 16), hash, parentHash: chainHash(value.parentHash) });
  }
  return {
    async genesis() { return chainHash(await rpc("chain_getBlockHash", [0])); },
    async finalized() { return byHash(chainHash(await rpc("chain_getFinalizedHead", []))); },
    async block(height) {
      if (height === 0) return { height, hash: TESTNET_MARKET_GENESIS, parentHash: "0x" + "0".repeat(64) };
      return byHash(chainHash(await rpc("chain_getBlockHash", [height])));
    }
  };
}
