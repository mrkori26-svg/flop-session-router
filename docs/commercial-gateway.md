# Commercial gateway and pricing

This service runs independently from the FLOP personal runtime. The read-only Testnet marketplace keeps its existing signed-offer and fee-preview API. Its /v1/catalog endpoint describes the versioned commercial schedule separately. All real payment adapters are disabled. Simulated authorizations authorize only local simulation.

## Run the gateway

Build with npm ci and npm run build. Run node dist/src/commercial-serve.js on a dedicated host behind an HTTPS proxy. The process binds to 127.0.0.1:8791 by default. A deployment needs its own authorization, a persistent dedicated SQLite volume, and one authorized sponsored upstream before exposing chat. Set COMMERCIAL_GATEWAY_MODELS to the comma-separated offered model IDs. Leaving the upstream unset exposes an empty model catalog and returns 503 for chat. Never configure a personal signer, wallet, authenticated workstation runtime, or API key issued for personal use.

- COMMERCIAL_GATEWAY_DB is an absolute path to a dedicated SQLite file. Back up with SQLite's online backup utility or stop the gateway first. Include the WAL in any filesystem snapshot.
- COMMERCIAL_GATEWAY_CLIENT_REGISTRY is an absolute path to a private JSON array of records with tenant, keyDigest, and dailyRequests. Use independent random bearer tokens of at least 256 bits and store only their SHA-256 digests. Daily admission windows start at 00:00 UTC and include failed or ambiguous upstream calls.
- COMMERCIAL_GATEWAY_SPONSORED_UPSTREAM is the HTTPS base URL supplied by the approved sponsored operator. Verify that admission fits that operator's authorized quota. COMMERCIAL_GATEWAY_UPSTREAM_TOKEN, if needed, is a separately provisioned secret. No upstream redirects are followed.
- COMMERCIAL_GATEWAY_CATALOG_FILE optionally points to an absolute JSON file with a new Testnet version, quoteTtlMs and partial tariffs. Each override gives either bps or raw and unit plus enabled. Gateway and Router share the same override. Setting enabled to false on a simulated tariff preserves free access. This file does not enable real payments or Mainnet.
- COMMERCIAL_GATEWAY_PORT overrides the loopback port. Run one process per SQLite volume. Configure an edge request and connection limit and private log retention. No prompt, response, bearer token or provider error body is persisted by the gateway.

## API

- GET /v1/catalog is public. GET /v1/models and chat require a client bearer token.
- POST /v1/chat/completions supports text messages, max_tokens, temperature, and stream. Send Idempotency-Key for safe client retries. Reuse after dispatch returns HTTP 409 with the original execution ID, with no second provider call and no saved completion. The optional compatibility path without this header treats every call as a new execution.
- GET /v1/executions/{id} returns tenant-scoped observations. Terminal provider evidence establishes observed execution only. Output tokens are estimates. Settlement and voucher eligibility require independent evidence.
- POST /v1/quotes requires Idempotency-Key. A quote fixes the service IDs, mode, raw-unit fees, network, genesis, catalog version, and expiration. POST /v1/quotes/{id}/accept requires the exact termsDigest. A commercial quote has mode simulation and actual revenue of zero. There is no public payment-confirmation route.
- Each operation has one billable service. Gateway and Router consolidate into one line. Receipt, Conformance and Control Center are included when submitted with an inference operation. Standalone work has its own explicit quote. Percentages round down to the smallest unit. Indexer quotes reserve whole packs of up to 100 queries, so 101 requests quote two packs.

Examples for a configured instance use a client bearer token and a real model listed by /v1/models.

~~~
curl "$BASE_URL/v1/models" -H "Authorization: Bearer $GATEWAY_API_KEY"
curl "$BASE_URL/v1/chat/completions" -H "Authorization: Bearer $GATEWAY_API_KEY" \
  -H 'Content-Type: application/json' -H 'Idempotency-Key: sample-call-001' \
  --data '{"model":"configured-model","messages":[{"role":"user","content":"Respond with OK."}],"max_tokens":16}'
~~~

~~~python
import os
from openai import OpenAI

client = OpenAI(base_url=os.environ["BASE_URL"] + "/v1", api_key=os.environ["GATEWAY_API_KEY"])
result = client.chat.completions.create(
    model="configured-model",
    messages=[{"role": "user", "content": "Respond with OK."}],
    max_tokens=16,
    extra_headers={"Idempotency-Key": "python-sample-001"},
)
print(result.choices[0].message.content)
~~~

~~~js
import OpenAI from "openai";

const client = new OpenAI({
  baseURL: process.env.BASE_URL + "/v1",
  apiKey: process.env.GATEWAY_API_KEY,
});
const result = await client.chat.completions.create({
  model: "configured-model",
  messages: [{ role: "user", content: "Respond with OK." }],
  max_tokens: 16,
}, { headers: { "Idempotency-Key": "node-sample-0001" } });
console.log(result.choices[0].message.content);
~~~


## Run the finalized Testnet header index

Run node dist/src/finalized-index-cli.js ABSOLUTE_DATABASE START_HEIGHT LIMIT with the read-only public Testnet RPC. Start and limit must be explicit in scheduled use. The SQLite checkpoint rejects another genesis, finality regression, an incompatible stored checkpoint, or a discontinuous parent hash. Run serially and retain the same START_HEIGHT after each restart.

The output records the observed finalized head and the bounded indexed interval. Header coverage establishes chain continuity at the pinned RPC. Decode and independently verify exchange, settlement and voucher events before using the index for economic metrics. The command performs no transaction or inference.
