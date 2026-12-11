import assert from "node:assert/strict";
import test from "node:test";
import { createMarketplace, feePreview, type MarketSource } from "../src/testnet-marketplace.js";
import { createMarketplaceServer } from "../src/marketplace-server.js";

const modelHash = "0x" + "a".repeat(64);
const hash = "0x" + "b".repeat(64);
const query = {modelHash, precision: 2, maxTotalRaw: "10001"};
const offers = ["1", "2", "3"].map(nonce => ({
  miner: "miner-" + nonce, nonce, expiry: "160", minEscrow: "9999", modelHash, precision: 2,
  minerSignature: "0x" + nonce.repeat(128),
}));
const source: MarketSource = {
  list: async () => ({height:100, hash, offers, checked: 3}),
  price: async (_query, snapshot) => snapshot.offers.map((offer, index) => ({
    offer, endpoint: "https://miner.example", escrowRaw: "9999", networkFeeRaw: String(index === 0 ? 4 : 1),
    observedHash: snapshot.hash,
  })),
};

test("fees are transparent, floor-rounded, symmetric and never collected in preview", () => {
  assert.deepEqual(feePreview(10000n), {
    schedule: "testnet-preview-v1", collection: "disabled", buyerBps: 1, minerBps: 1, validatorBps: 0,
    buyerRaw: "1", minerRaw: "1", validatorRaw: "0", totalRaw: "2",
  });
  assert.equal(feePreview(9999n).totalRaw, "0");
});

test("quote ranks by buyer total, omits stale or unbound evidence and breaks ties deterministically", async () => {
  const market = createMarketplace(source);
  const listed = await market.list(query);
  assert.equal(listed.status, "SIGNED_OFFERS");
  const result = await market.quote(query);
  assert.equal(result.status, "QUOTE_PREVIEW");
  assert.equal(result.selected?.offer.nonce, "2");
  assert.equal(result.selected?.buyerTotalPreviewRaw, "10000");
  const empty = await createMarketplace({...source, price: async (q,s) =>
    (await source.price(q,s)).map(p => ({...p, observedHash: "wrong"}))}).quote(query);
  assert.equal(empty.status, "NO_VERIFIED_OFFER");
  await assert.rejects(market.quote({...query, maxTotalRaw:"1e18"}), /INVALID_MARKET_QUERY/);
});

test("multiturn quotes require one signed offer and an exact match to the quoted compute budget", async () => {
  const session = {turns:3, maxBlocks:80, worstCaseGnRaw:"90"};
  const sessionOffers = offers.map((offer, i) => ({...offer, maxTurns:i === 0 ? 2 : 3, maxDurationBlocks:i === 1 ? "81" : "80"}));
  const market = createMarketplace({
    list: async () => ({height:100, hash, offers:sessionOffers, checked:3}),
    price: async (_input, snap) => {
      assert.deepEqual(snap.offers.map(offer => offer.nonce), ["3"]);
      return snap.offers.map(offer => ({offer, endpoint:"https://miner.example", escrowRaw:"9999", networkFeeRaw:"1",
        observedHash:hash, session:{turns:3, worstCaseGnRaw:"90", earliestSettlementBlocks:"12", tariffRaw:"9999"}}));
    },
  });
  const result = await market.quote({...query, session});
  assert.equal(result.selected?.offer.nonce, "3");
  assert.equal(result.selected?.session?.turns, 3);
  await assert.rejects(market.quote({...query, session:{...session, worstCaseGnRaw:"1e2"}}), /INVALID_MARKET_QUERY/);
  const unbound = await createMarketplace({...source, list: async () => ({height:100, hash, offers:sessionOffers, checked:3})})
    .quote({...query, session});
  assert.equal(unbound.status, "NO_VERIFIED_OFFER");
});

test("REST and MCP share the same selection, and MCP rejects an untrusted Origin", async t => {
  const server = createMarketplaceServer(createMarketplace(source), {publicHost: "127.0.0.1"});
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert(address && typeof address !== "string");
  const base = "http://127.0.0.1:" + address.port;
  const rest = await fetch(base + "/v1/quote", {method:"POST", headers:{"content-type":"application/json"}, body:JSON.stringify(query)});
  assert.equal(rest.status, 200);
  const mcp = (message: object, origin?: string) => fetch(base + "/mcp", {method:"POST",
    headers:{"content-type":"application/json", accept:"application/json, text/event-stream",
      ...(origin ? {origin} : {})}, body:JSON.stringify(message)});
  const rpc = {jsonrpc:"2.0", id:1};
  const handshake = await mcp({...rpc, method:"initialize", params:{protocolVersion:"2025-11-25", capabilities:{}, clientInfo:{name:"test",version:"1"}}});
  assert.equal((await handshake.json()).result.protocolVersion, "2025-11-25");
  const tools = await mcp({...rpc, method:"tools/list"});
  assert.deepEqual((await tools.json()).result.tools.map((tool: {name:string}) => tool.name), ["list_miner_offers","quote_inference"]);
  const response = await mcp({...rpc, method:"tools/call", params:{name:"quote_inference", arguments:query}});
  assert.deepEqual((await response.json()).result.structuredContent, await rest.json());
  assert.equal((await mcp({...rpc, method:"tools/list"}, "https://foreign.example")).status, 403);
});
