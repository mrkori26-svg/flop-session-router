import { isAbsolute } from "node:path";
import { FinalizedIndex, officialTestnetFinalitySource } from "./finalized-index.js";
import { TESTNET_MARKET_GENESIS } from "./testnet-marketplace.js";

const [path, start, limit] = process.argv.slice(2);
if (!path || !isAbsolute(path) || !start || !/^(0|[1-9][0-9]{0,9})$/.test(start) ||
    (limit !== undefined && !/^[1-9][0-9]?$/.test(limit))) {
  throw Error("USAGE: finalized-index-cli ABSOLUTE_DATABASE START_HEIGHT [LIMIT_1_TO_64]");
}
const index = new FinalizedIndex(path, TESTNET_MARKET_GENESIS);
try {
  const result = await index.advance(officialTestnetFinalitySource(), Number(start), Number(limit ?? "16"));
  console.log(JSON.stringify({
    schema: "flop.finalized-header-coverage.v1", genesis: TESTNET_MARKET_GENESIS,
    observedAt: new Date().toISOString(), ...result, tip: index.latest() ?? null, settlementCoverage: "UNVERIFIED"
  }));
} finally {
  index.close();
}
