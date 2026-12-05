import {createServer} from "node:http";
import {readFileSync} from "node:fs";
import {DatabaseSync} from "node:sqlite";
import {pathToFileURL} from "node:url";
import {createMarketplace, type Marketplace, parseContestParticipants} from "./testnet-marketplace.js";
import {createOfficialMarketSource} from "./marketplace-testnet-source.js";
import {createMarketplaceHandler} from "./marketplace-handler.js";
import {openContestAccountIndex} from "./marketplace-contest-index.js";

export function createMarketplaceServer(market: Marketplace, options: Parameters<typeof createMarketplaceHandler>[1]) {
  const server = createServer(createMarketplaceHandler(market,options));
  server.requestTimeout = 12000;
  server.headersTimeout = 8000;
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.MARKET_PORT ?? "8789");
  const publicHost = process.env.MARKET_PUBLIC_HOST ?? "127.0.0.1";
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !/^[a-z0-9.-]+$/.test(publicHost)) {
    throw Error("INVALID_MARKET_LISTEN_CONFIGURATION");
  }
  const mcpOnly = process.env.MARKET_MCP_ONLY === "1";
  const roster = mcpOnly ? undefined : process.env.MARKET_CONTEST_PARTICIPANTS_FILE;
  const participants = roster ? parseContestParticipants(JSON.parse(readFileSync(roster,"utf8"))) : new Set<string>();
  const index = mcpOnly ? undefined : process.env.MARKET_TRADING_CONTEST_INDEX;
  const trading = index ? openContestAccountIndex(new DatabaseSync(index,{readOnly:true})) : undefined;
  const market = createMarketplace(createOfficialMarketSource(),{has:account=>participants.has(account) || trading?.has(account) === true});
  createMarketplaceServer(market,{publicHost,mcpOnly,allowedOrigin:process.env.MARKET_ALLOWED_ORIGIN})
    .listen(port,"127.0.0.1",() => console.error("FLOP Testnet marketplace listening on loopback"));
}
