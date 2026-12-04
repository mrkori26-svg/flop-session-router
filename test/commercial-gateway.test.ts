import { deepEqual, equal, match } from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import { CommercialLedger, initialCatalog } from "../src/commercial.js";
import { createCommercialGateway } from "../src/commercial-gateway.js";
import { InferenceGateway } from "../src/inference-gateway.js";

test("gateway isolates clients, keeps results out of receipts and never re-executes an idempotent request", async () => {
  const ledger = new CommercialLedger(":memory:", initialCatalog.testnet);
  let calls = 0;
  const gateway = new InferenceGateway([{
    id: "test-provider", models: ["model-a"],
    async health() { return { ok: true, latencyMs: 1, checkedAt: "fixture" }; },
    async *stream() {
      calls++;
      yield { text: "fixture output", done: false };
      yield { text: "", done: true };
    }
  }]);
  const alphaKey = "fixture-alpha-abcdefghijklmnopqrstuvwxyz";
  const betaKey = "fixture-beta-abcdefghijklmnopqrstuvwxyz";
  const clients = [[alphaKey, "alpha"], [betaKey, "beta"]].map(([key, tenant]) => ({
    keyDigest: createHash("sha256").update(key!).digest("hex"), tenant: tenant!, dailyRequests: 1
  }));
  const server = createCommercialGateway({ ledger, gateway, models: ["model-a"], clients, maxOutputTokens: 128 });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw Error("expected TCP");
    const url = "http://127.0.0.1:" + address.port;
    equal((await fetch(url + "/v1/models")).status, 401);
    const authorization = "Bearer " + alphaKey;
    const publicCatalog = await (await fetch(url + "/v1/catalog")).json();
    equal(publicCatalog.realPaymentsEnabled, false);
    equal(publicCatalog.networks.mainnet.enabled, false);
    equal((await fetch(url + "/v1/models", { headers: { authorization } })).status, 200);
    const chat = { model: "model-a", messages: [{ role: "user", content: "fixture prompt" }] };
    const submit = (key: string, body = chat, auth = authorization) => fetch(url + "/v1/chat/completions", {
      method: "POST", headers: { authorization: auth, "content-type": "application/json", "idempotency-key": key },
      body: JSON.stringify(body)
    });
    equal((await submit("fixture-invalid", { ...chat, model: "unknown" })).status, 404);
    const first = await submit("fixture-original");
    equal(first.status, 200);
    const value = await first.json();
    equal(value.choices[0].message.content, "fixture output");
    equal(value.x_flop.settlement, "UNSETTLED");
    const receiptPath = "/v1/executions/" + value.id;
    const receiptResponse = await fetch(url + receiptPath, { headers: { authorization } });
    equal(receiptResponse.status, 200);
    const receipt = await receiptResponse.json();
    deepEqual([receipt.state, receipt.costRaw, receipt.voucherEligibility], ["EXECUTION_OBSERVED", "0", "UNVERIFIED"]);
    equal(JSON.stringify(receipt).includes("fixture output"), false);
    equal((await fetch(url + receiptPath, { headers: { authorization: "Bearer " + betaKey } })).status, 404);
    equal((await submit("fixture-original")).status, 409);
    equal((await submit("fixture-original", { ...chat, messages: [{ role: "user", content: "different payload" }] })).status, 409);
    equal((await submit("fixture-quota-hit")).status, 429);
    const streamed = await submit("fixture-streaming", { ...chat, stream: true } as typeof chat, "Bearer " + betaKey);
    equal(streamed.status, 200);
    match(streamed.headers.get("content-type") ?? "", /text.event-stream/);
    const events = await streamed.text();
    match(events, /fixture output/);
    match(events, /data: \[DONE\]/);
    equal(calls, 2);
  } finally {
    server.close();
    await once(server, "close");
    ledger.close();
  }
});
