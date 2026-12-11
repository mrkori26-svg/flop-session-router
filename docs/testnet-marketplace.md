# FLOP Testnet inference marketplace

Discover signed miner offers and compare estimated cooperative costs by model, budget and finalized block. The marketplace is a community Testnet preview. Every quote is an observation tied to a signed offer. Clients hold their own wallets.

## Run the API

```sh
npm ci
npm run marketplace:serve
```

The service listens on `127.0.0.1:8789`. Set `MARKET_PORT` to use a different port. Set `MARKET_MINER_ORIGINS` to a JSON map from Testnet SS58 miner accounts to their opted-in HTTPS origins. The Router checks each configured miner's signed endpoint advertisement and challenge response before attempting to price its offer. Offers without a configured origin remain discoverable through the listing.

Quotes fetch up to 16 current offers per configured miner directly from the official mailbox at the same finalized height. If the directory fails during that lookup, the request returns an upstream error. The public listing uses its own unfiltered page.

All amounts use integer strings in 10^-18 FLOP. Use the Testnet model catalog to resolve `modelHash` and numeric `precision`. For example:

```sh
curl -sS http://127.0.0.1:8789/v1/quote \
  -H 'Content-Type: application/json' \
  -d '{"modelHash":"0x2dc476dabd39fb86d216e04f3c50313a22fa9e5bfa65f8e236557c30ddfaba55","precision":2,"maxTotalRaw":"2000000000000000000"}'
```

The first page contains up to 100 rows from the official Testnet mailbox. `POST /v1/offers` returns the exact signed terms and the reference block. `POST /v1/quote` returns the lowest eligible buyer total among checked offers, or a reason that no offer qualified. An HTTP 503 indicates an unavailable source. The estimated opening fee uses a synthetic transaction and can change with the payer nonce and chain conditions. Settlement mode, actual token usage and the fee at authorization must be verified before sending funds.

To compare one channel for several turns, add `"session":{"turns":3,"maxBlocks":1200,"worstCaseGnRaw":"3000"}` to the request. Compute the `worstCaseGnRaw` bound using the chosen model and the full body of every turn, including the conversation history. The quote includes the aggregate tariff and earliest estimated settlement block count allowed by the miner's rate. The signed offer governs the maximum turns and duration.

Use `estimateMultiturnBudget` from the Router SDK to produce this work bound. Supply the pinned model architecture and tokenizer counts for the new input and framing in each step. Earlier answers enter later contexts at their output caps. The estimate compares one channel with a separate opening per turn for the same workload, reports the base tariff, escrow and fees separately, and rejects a transcript that would exceed the model window. Its response-length prediction is display-only.

## Connect an agent

- Streamable HTTP MCP endpoint `/mcp` supports revision `2025-11-25`.
- `list_miner_offers` accepts `modelHash` and `precision`.
- `quote_inference` also requires `maxTotalRaw`.
- Both tools accept the same optional `session` object as the HTTP API.

Buyers that already have a finality-bound `SpendingSubmitter` can call `runApprovedMultiturn` with a protected SDK spend journal dedicated to the task. Authorize the quoted opening escrow and fee at the signer. The helper allows one profiled offer, resends the conversation context and co-operatively closes the channel. Consume the independently finalized settlement event before booking a payment.
- `GET /openapi.json` exposes the same request schemas for HTTP clients.

For public hosting, run behind an HTTPS reverse proxy with request limits. Set `MARKET_PUBLIC_HOST` to the public host and preserve that `Host` header upstream. `MARKET_ALLOWED_ORIGIN` optionally authorizes one exact browser origin. The API exposes only listing and quotation. Operate it independently from buyer and custody services. After a public client smoke test, publish the HTTPS `/mcp` endpoint through the official MCP Registry using its remote transport. Registry listing helps compatible clients discover the endpoint.

## Platform fee preview

| Participant | Proposed rate | Base |
| --- | --- | --- |
| Buyer | 0.01% | Cooperative escrow |
| Miner | 0.01% | Cooperative escrow |
| Validator | 0% | No separate Router fee |

The preview charges **0 FLOP** and requires no deposit. Proposed fees round down to a base unit with no minimum. Responses show the buyer total including the proposed buyer fee and estimated opening fee, plus miner proceeds after the proposed Router fee before chain protocol distribution. The Router does not collect fees, take custody, or change validator or protocol shares. Any paid launch needs verified settlement, an authorized receiver and explicit consent to the exact fee terms. The documented rate describes this marketplace and does not imply a lowest-price or best-market ranking.

- [FLOP direct sessions and signed offers](https://docs.flop.network/docs/send-to-specific-miner)
- [Official MCP remote registry guide](https://github.com/modelcontextprotocol/registry/blob/main/docs/modelcontextprotocol-io/remote-servers.mdx)
