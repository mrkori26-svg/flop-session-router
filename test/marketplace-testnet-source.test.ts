import assert from "node:assert/strict";
import test from "node:test";
import {encodeAddress} from "@polkadot/util-crypto";
import {createOfficialMarketSource} from "../src/marketplace-testnet-source.js";
import {createMarketplace, TESTNET_MARKET_GENESIS} from "../src/testnet-marketplace.js";

test("quotes query the configured miners directly even when the public page omits them", async t => {
  const original = process.env.MARKET_MINER_ORIGINS;
  t.after(() => {
    if (original === undefined) delete process.env.MARKET_MINER_ORIGINS;
    else process.env.MARKET_MINER_ORIGINS = original;
  });
  const miners = [1, 2].map(value => encodeAddress(Buffer.alloc(32, value)));
  process.env.MARKET_MINER_ORIGINS = JSON.stringify(Object.fromEntries(
    miners.map((miner, index) => [miner, `https://miner${index}.example`]),
  ));
  const head = "0x" + "a".repeat(64);
  const modelHash = "0x" + "b".repeat(64);
  const directory: URL[] = [];
  let directoryUnavailable = false;
  t.mock.method(globalThis, "fetch", async (input: string, options?: RequestInit) => {
    const url = new URL(input);
    if (url.hostname === "mailbox.testnet.flop.network") {
      directory.push(url);
      if (directoryUnavailable && url.searchParams.get("miner") === miners[0]) return new Response(null, {status:503});
      return Response.json({data:[]});
    }
    const request = JSON.parse(String(options?.body));
    const states: Record<string, unknown> = {chain_getBlockHash:TESTNET_MARKET_GENESIS,
      chain_getFinalizedHead:head, chain_getHeader:{number:"0x64"}};
    assert(Object.hasOwn(states, request.method));
    return Response.json({id:1, result:states[request.method]});
  });
  const market = createMarketplace(createOfficialMarketSource());
  const input = {modelHash, precision:2, maxTotalRaw:"5000000000000000000"};
  assert.equal((await market.list(input)).status, "NO_SIGNED_OFFERS");
  const quote = await market.quote(input);
  assert.equal(quote.finalizedHash, head);
  assert.deepEqual(directory.map(url => url.searchParams.get("miner")), [null, ...miners]);
  assert(directory.every(url => url.searchParams.get("model") === modelHash && url.searchParams.get("minExpiry") === "121"));
  await assert.rejects(async () => {
    directoryUnavailable = true;
    await market.quote(input);
  }, /OFFER_DIRECTORY_UNAVAILABLE/);
});
