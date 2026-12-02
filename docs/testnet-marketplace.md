# FLOP Testnet inference marketplace

Discover signed miner offers and compare estimated cooperative one-turn costs by model, budget and finalized block. The marketplace is a community Testnet preview. Every quote is an observation tied to a signed offer. Clients hold their own wallets.

## Zero Router fee for contest participants

**Participated in the Sonnet Contest or the Trading Contest? Your Router fee is 0% once your FLOP account is verified.** Either contest qualifies. Buyers and miners qualify independently for their own side. The inference price and network fee still apply.

Buyers pass their public FLOP address as `buyerAccount` to `quote_inference` or `POST /v1/quote`. The response binds the preview to that account. For miners, the Router uses the account on the signed offer. A qualifying side shows `CONTEST_PARTICIPANT` in `selected.routerFeePreview.waivers` and a rate of `0` bps. A regular rate applies when the account is absent from the verified roster. The preview grants no permission to spend. A paid checkout must independently bind the waiver to the actual payer or miner.

Operators set `MARKET_CONTEST_PARTICIPANTS_FILE` to a private, deployment-managed JSON file. Each record contains `account` (the public FLOP account), `contest` (`sonnet` or `trading`) and `evidenceRef` (a reference to reviewed participation evidence and the DID-to-account binding). Admit signed participation accepted by the contest, including eligible Sonnet contributions or votes and accepted Trading Contest trades. A registration, a self-asserted badge or an abbreviated leaderboard entry alone provides insufficient evidence. The deployment needs the reviewed roster to activate waivers for real participants.

- [FLOP Sonnet Contest results and claim rules](https://github.com/flop-labs/technocore-sonnet-challenge/blob/main/results/sonnet-2/README.md)
- [FLOP Trading Contest rules](https://github.com/flop-labs/technocore-close-call-challenge)

## Run the API

```sh
npm ci
npm run build
node dist/src/marketplace-server.js
```

The service listens on `127.0.0.1:8789`. Set `MARKET_PORT` to use a different port. Set `MARKET_MINER_ORIGINS` to a JSON map from Testnet SS58 miner accounts to their opted-in HTTPS origins. The Router checks each configured miner's signed endpoint advertisement and challenge response before attempting to price its offer. Offers without a configured origin remain discoverable through the listing.

All amounts use integer strings in 10^-18 FLOP. Use the Testnet model catalog to resolve `modelHash` and numeric `precision`. For example:

```sh
curl -sS http://127.0.0.1:8789/v1/quote \
  -H 'Content-Type: application/json' \
  -d '{"modelHash":"0x2dc476dabd39fb86d216e04f3c50313a22fa9e5bfa65f8e236557c30ddfaba55","precision":2,"maxTotalRaw":"2000000000000000000"}'
```

The public listing checks up to 100 rows from the official Testnet mailbox. `POST /v1/offers` returns the exact signed terms and the reference block. `POST /v1/quote` checks the mailbox for each configured miner directly and returns the lowest eligible buyer total among checked offers, or a reason that no offer qualified. An HTTP 503 indicates an unavailable source. The estimated opening fee uses a synthetic transaction and can change with the payer nonce and chain conditions. Settlement mode, actual token usage and the fee at authorization must be verified before sending funds.

## Connect an agent

- Streamable HTTP MCP endpoint `/mcp` supports revision `2025-11-25`.
- `list_miner_offers` accepts `modelHash` and `precision`.
- `quote_inference` also requires `maxTotalRaw`.
- `GET /openapi.json` exposes the same request schemas for HTTP clients.

For public hosting, run behind an HTTPS reverse proxy with request limits. Set `MARKET_PUBLIC_HOST` to the public host and preserve that `Host` header upstream. `MARKET_ALLOWED_ORIGIN` optionally authorizes one exact browser origin. The API exposes only listing and quotation. Operate it independently from buyer and custody services. After a public client smoke test, publish the HTTPS `/mcp` endpoint through the official MCP Registry using its remote transport. Registry listing helps compatible clients discover the endpoint.

## Platform fee preview

| Participant | Proposed rate | Base |
| --- | --- | --- |
| Buyer | 0.01% standard, 0% for verified contest participants | Cooperative escrow |
| Miner | 0.01% standard, 0% for verified contest participants | Cooperative escrow |
| Validator | 0% | No separate Router fee |

The preview charges **0 FLOP** and requires no deposit. Proposed fees round down to a base unit with no minimum. Responses show the buyer total including the proposed buyer fee and estimated opening fee, plus miner proceeds after the proposed Router fee before chain protocol distribution. The Router does not collect fees, take custody, or change validator or protocol shares. Any paid launch needs verified settlement, an authorized receiver and explicit consent to the exact fee terms. The documented rate describes this marketplace and does not imply a lowest-price or best-market ranking.

- [FLOP direct sessions and signed offers](https://docs.flop.network/docs/send-to-specific-miner)
- [Official MCP remote registry guide](https://github.com/modelcontextprotocol/registry/blob/main/docs/modelcontextprotocol-io/remote-servers.mdx)
