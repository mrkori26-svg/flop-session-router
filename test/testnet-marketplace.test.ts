import assert from "node:assert/strict";
import test from "node:test";
import {encodeAddress} from "@polkadot/util-crypto";
import { createMarketplace, feePreview, parseContestParticipants, type MarketSource } from "../src/testnet-marketplace.js";
import { createMarketplaceServer } from "../src/marketplace-server.js";
import {DatabaseSync} from "node:sqlite";
import {openContestAccountIndex} from "../src/marketplace-contest-index.js";
import {indexedEndpointAd,normalizeMinerEvidenceHash,offerDirectoryQueries} from "../src/marketplace-testnet-source.js";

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

test("a disk-backed contest index recognizes exactly the stored AccountId32", () => {
  const db=new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE contest_accounts(account BLOB NOT NULL UNIQUE)");
    db.prepare("INSERT INTO contest_accounts VALUES (?)").run(Buffer.alloc(32,7));
    const index=openContestAccountIndex(db);
    assert.equal(index.has("0x"+"07".repeat(32)),true);
    assert.equal(index.has("0x"+"08".repeat(32)),false);
    assert.equal(index.has("0x07"),false);
  } finally { db.close(); }
});

test("quote discovery scopes directory reads to configured miners without changing public listing", async () => {
  assert.deepEqual(offerDirectoryQueries(modelHash,100,["miner-A","miner-B"]).map(u=>u.searchParams.get("miner")),
    ["miner-A","miner-B"]);
  assert.equal(offerDirectoryQueries(modelHash,100)[0]?.searchParams.has("miner"),false);
  const index = offerDirectoryQueries(modelHash,100,["miner-A"],"https://index.example")[0]!;
  assert.equal(index.origin,"https://index.example");
  assert.equal(index.pathname,"/api/session-offers");
  assert.equal(index.searchParams.get("miner"),"miner-A");
  const purposes: string[] = [];
  const market=createMarketplace({...source,list:async (query,purpose)=>{
    purposes.push(purpose);
    return source.list(query,purpose);
  }});
  await market.list(query);
  await market.quote(query);
  assert.deepEqual(purposes,["listing","quotation"]);
});

test("operator ad index selects only one exact miner and endpoint pair", () => {
  const endpoint = "https://miner.example", miner = "miner-1", ad = {signature:"fixture"};
  const row = {miner, endpoint, ad};
  assert.equal(indexedEndpointAd({data:[row]},miner,endpoint),ad);
  assert.equal(indexedEndpointAd({data:[row]},miner,"https://other.example"),undefined);
  assert.equal(indexedEndpointAd({data:[row,row]},miner,endpoint),undefined);
  assert.equal(indexedEndpointAd({data:{}},miner,endpoint),undefined);
});

test("miner proof normalizes bare SDK hashes and refuses malformed evidence", () => {
  assert.equal(normalizeMinerEvidenceHash(modelHash.slice(2).toUpperCase()),modelHash);
  assert.equal(normalizeMinerEvidenceHash(modelHash),modelHash);
  assert.equal(normalizeMinerEvidenceHash(modelHash.slice(2,-1)),undefined);
  assert.equal(normalizeMinerEvidenceHash("0x"+"zz".repeat(32)),undefined);
});

test("fees are transparent, floor-rounded, symmetric and never collected in preview", () => {
  assert.deepEqual(feePreview(10000n), {
    schedule: "testnet-preview-v2", collection: "disabled", buyerBps: 1, minerBps: 1, validatorBps: 0,
    buyerRaw: "1", minerRaw: "1", validatorRaw: "0", totalRaw: "2",
    waivers: {buyer:null,miner:null},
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

test("either contest qualifies the verified account for its own platform fee waiver", async () => {
  const buyer = encodeAddress(Buffer.alloc(32,1),42), alias = encodeAddress(Buffer.alloc(32,1),2);
  const miner = encodeAddress(Buffer.alloc(32,2),42);
  const others = encodeAddress(Buffer.alloc(32,3),42);
  const participants = parseContestParticipants([
    {account:buyer, contest:"sonnet", evidenceRef:"accepted-signed-entry"},
    {account:miner, contest:"trading", evidenceRef:"accepted-signed-trade"},
  ]);
  const eligible = {...offers[0]!, miner, minEscrow:"10000"};
  const market = createMarketplace({
    list: async () => ({height:100,hash,offers:[eligible],checked:1}),
    price: async (_query,snapshot) => [{offer:snapshot.offers[0]!, endpoint:"https://miner.example",
      escrowRaw:"10000", networkFeeRaw:"3", observedHash:hash}],
  },participants);
  const result = await market.quote({...query, buyerAccount:alias, maxTotalRaw:"10003"});
  assert.equal(result.buyerAccount, "0x" + "01".repeat(32));
  assert.equal(result.selected?.routerFeePreview.buyerBps,0);
  assert.equal(result.selected?.routerFeePreview.minerBps,0);
  assert.equal(result.selected?.routerFeePreview.waivers.buyer,"CONTEST_PARTICIPANT");
  assert.equal(result.selected?.buyerTotalPreviewRaw,"10003");
  assert.equal(result.selected?.networkFeeRaw,"3");
  const regularBuyer = await market.quote({...query,buyerAccount:others,maxTotalRaw:"10004"});
  assert.equal(regularBuyer.selected?.routerFeePreview.buyerBps,1);
  assert.equal(regularBuyer.selected?.routerFeePreview.minerBps,0);
  await assert.rejects(market.quote({...query,buyerAccount:"bad"}), /INVALID_MARKET_QUERY/);
  await assert.rejects(market.quote({...query,contest:"sonnet"}), /INVALID_MARKET_QUERY/);
  assert.throws(() => parseContestParticipants([{account:buyer,contest:"sonnet"}]), /INVALID_CONTEST_ROSTER/);
});

test("REST and MCP share the same selection, and MCP rejects an untrusted Origin", async t => {
  const buyerAccount = encodeAddress(Buffer.alloc(32,4),42);
  const participants = parseContestParticipants([{account:buyerAccount,contest:"trading",evidenceRef:"accepted-trade"}]);
  const request = {...query,buyerAccount};
  const server = createMarketplaceServer(createMarketplace(source,participants), {publicHost: "127.0.0.1"});
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert(address && typeof address !== "string");
  const base = "http://127.0.0.1:" + address.port;
  const api = await (await fetch(base + "/openapi.json")).json();
  assert.match(api.paths["/v1/quote"].post.description,/Sonnet or Trading Contest/);
  const rest = await fetch(base + "/v1/quote", {method:"POST", headers:{"content-type":"application/json"}, body:JSON.stringify(request)});
  assert.equal(rest.status, 200);
  const mcp = (message: object, origin?: string) => fetch(base + "/mcp", {method:"POST",
    headers:{"content-type":"application/json", accept:"application/json, text/event-stream",
      ...(origin ? {origin} : {})}, body:JSON.stringify(message)});
  const rpc = {jsonrpc:"2.0", id:1};
  const handshake = await mcp({...rpc, method:"initialize", params:{protocolVersion:"2025-11-25", capabilities:{}, clientInfo:{name:"test",version:"1"}}});
  assert.equal((await handshake.json()).result.protocolVersion, "2025-11-25");
  const tools = await mcp({...rpc, method:"tools/list"});
  const catalog = (await tools.json()).result.tools;
  assert.deepEqual(catalog.map((tool: {name:string}) => tool.name), ["list_miner_offers","quote_inference"]);
  assert.match(catalog[1].description,/Sonnet or Trading Contest/);
  assert.equal(catalog[1].inputSchema.properties.buyerAccount.type,"string");
  const response = await mcp({...rpc, method:"tools/call", params:{name:"quote_inference", arguments:request}});
  const result = (await response.json()).result.structuredContent;
  assert.equal(result.selected.routerFeePreview.waivers.buyer,"CONTEST_PARTICIPANT");
  assert.deepEqual(result, await rest.json());
  assert.equal((await mcp({...rpc, method:"tools/list"}, "https://foreign.example")).status, 403);
});

test("public MCP mode serves only discovery and quotation with collection disabled", async t => {
  const server = createMarketplaceServer(createMarketplace(source), {publicHost:"127.0.0.1", mcpOnly:true});
  await new Promise<void>(resolve => server.listen(0,"127.0.0.1",resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert(address && typeof address !== "string");
  const base = "http://127.0.0.1:" + address.port;
  const mcp = (message: object, extraHeaders: Record<string,string> = {}) => fetch(base + "/mcp", {
    method:"POST", headers:{"content-type":"application/json", accept:"application/json, text/event-stream",
      "mcp-protocol-version":"2025-11-25", ...extraHeaders}, body:JSON.stringify({jsonrpc:"2.0", ...message}),
  });
  assert.equal((await fetch(base + "/mcp")).status,405);
  for (const path of ["/openapi.json","/v1/offers","/v1/quote","/purchase","/sign"]) {
    assert.equal((await fetch(base + path,{method:path.endsWith(".json") ? "GET" : "POST"})).status,404);
  }
  const init = await mcp({method:"initialize",id:1,params:{protocolVersion:"2025-11-25",capabilities:{},
    clientInfo:{name:"acceptance",version:"1"}}});
  assert.equal((await init.json()).result.protocolVersion,"2025-11-25");
  assert.equal((await mcp({method:"notifications/initialized"})).status,202);
  assert.equal((await mcp({method:"tools/list",id:2},{origin:"https://untrusted.example"})).status,403);
  assert.equal((await mcp({method:"tools/list",id:2},{"mcp-protocol-version":"1900-01-01"})).status,400);

  const listed = await mcp({method:"tools/call",id:3,params:{name:"list_miner_offers",arguments:query}});
  assert.equal((await listed.json()).result.structuredContent.status,"SIGNED_OFFERS");
  const quoted = await mcp({method:"tools/call",id:4,params:{name:"quote_inference",arguments:query}});
  const quote = (await quoted.json()).result.structuredContent;
  assert.equal(quote.status,"QUOTE_PREVIEW");
  assert.equal(quote.selected.routerFeePreview.collection,"disabled");
  const invalid = await mcp({method:"tools/call",id:5,params:{name:"quote_inference",arguments:{...query,maxTotalRaw:"0"}}});
  assert.equal(invalid.status,200);
  assert.equal((await invalid.json()).error.code,-32602);
  const purchase = await mcp({method:"tools/call",id:6,params:{name:"purchase_inference",arguments:query}});
  assert.equal((await purchase.json()).error.code,-32602);
});
