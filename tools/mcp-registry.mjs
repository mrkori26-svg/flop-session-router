import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";

function publicEndpoint(value) {
  const url = new URL(value);
  const dnsName = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
  const reserved = /(?:^|\.)(?:example\.(?:com|net|org)|invalid|local|localhost|test|onion|internal|example)$/;
  if (url.protocol !== "https:" || !dnsName.test(url.hostname) || reserved.test(url.hostname) ||
      url.username || url.password || url.search || url.hash || url.pathname !== "/mcp") {
    throw new Error("Use the public HTTPS /mcp URL without credentials or query parameters.");
  }
  return url;
}

async function manifest(endpoint) {
  const file = new URL("../deploy/mcp/server.template.json", import.meta.url);
  const metadata = JSON.parse(await readFile(file,"utf8"));
  metadata.remotes[0].url = endpoint.href;
  console.log(JSON.stringify(metadata,null,2));
}

async function smoke(endpoint, modelHash, precisionText, budget) {
  const precision = Number(precisionText);
  assert.match(modelHash ?? "", /^0x[0-9a-f]{64}$/);
  assert.match(precisionText ?? "", /^[0-5]$/);
  assert.match(budget ?? "", /^[1-9][0-9]{0,38}$/);

  for (const [path, method, expected] of [["/mcp","GET",405],["/openapi.json","GET",404],
    ["/v1/quote","POST",404],["/v1/offers","POST",404]]) {
    const response = await fetch(new URL(path,endpoint), {method,redirect:"error",signal:AbortSignal.timeout(10000)});
    assert.equal(response.status,expected,method + " " + path);
    await response.body?.cancel();
  }

  const protocol = "2025-11-25";
  const headers = {"content-type":"application/json", accept:"application/json, text/event-stream"};
  let id = 0;
  async function request(method, params, notification = false) {
    const message = {jsonrpc:"2.0", method, params};
    if (!notification) message.id = ++id;
    const response = await fetch(endpoint, {method:"POST", headers, redirect:"error",
      body:JSON.stringify(message), signal:AbortSignal.timeout(60000)});
    assert.equal(response.status, notification ? 202 : 200, method);
    if (notification) {
      assert.equal(await response.text(), "");
      return;
    }
    const reply = await response.json();
    assert.equal(reply.id, id, method);
    assert.equal(reply.jsonrpc, "2.0", method);
    assert.equal(reply.error, undefined, method);
    assert.notEqual(reply.result?.isError, true, method + ": " + reply.result?.content?.[0]?.text);
    return reply.result;
  }

  const initialized = await request("initialize", {protocolVersion:protocol, capabilities:{},
    clientInfo:{name:"session-router-registry-check",version:"1.0.0"}});
  assert.equal(initialized.protocolVersion, protocol);
  headers["mcp-protocol-version"] = protocol;
  await request("notifications/initialized", undefined, true);
  const catalog = await request("tools/list");
  assert.deepEqual(catalog.tools.map(tool => tool.name).sort(), ["list_miner_offers","quote_inference"]);
  assert(catalog.tools.every(tool => tool.annotations.readOnlyHint && !tool.annotations.destructiveHint));

  const query = {modelHash, precision};
  const listed = (await request("tools/call",{name:"list_miner_offers",arguments:query})).structuredContent;
  assert.equal(listed.network, "testnet");
  assert(["SIGNED_OFFERS","NO_SIGNED_OFFERS"].includes(listed.status));
  assert(Number.isSafeInteger(listed.height) && listed.height > 0);

  const quoted = (await request("tools/call",{name:"quote_inference",
    arguments:{...query,maxTotalRaw:budget}})).structuredContent;
  assert.equal(quoted.network, "testnet");
  assert.equal(quoted.status, "QUOTE_PREVIEW", "A verified quote is required for release: " + quoted.reason);
  assert.equal(quoted.selected.routerFeePreview.collection, "disabled");
  assert(BigInt(quoted.selected.buyerTotalPreviewRaw) <= BigInt(budget));
  console.log(JSON.stringify({protocol, tools:catalog.tools.map(tool => tool.name),
    listing:listed.status, quote:quoted.status, collection:"disabled"}));
}

const [command, url, ...args] = process.argv.slice(2);
if (command === "manifest" && args.length === 0) await manifest(publicEndpoint(url));
else if (command === "smoke" && args.length === 3) await smoke(publicEndpoint(url), ...args);
else throw new Error("Usage: mcp-registry.mjs manifest HTTPS_URL | smoke HTTPS_URL MODEL_HASH PRECISION BUDGET_RAW");
