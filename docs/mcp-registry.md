# Publish the Session Router MCP endpoint

The proposed Registry name is `io.github.mrkori26-svg/flop-session-router`. It uses the repository owner's GitHub namespace and the official remote-only Streamable HTTP format. The server supports MCP `2025-11-25`.

## Build and run in isolation

Use a dedicated unprivileged service account or VM. Install with `npm ci` and start only the compiled marketplace entrypoint. Give it a clean environment and read-only access to its build and dependencies. Keep wallet material, signer sockets, buyer configuration and contest files out of its service account. The marketplace process binds only to loopback.

Set these variables in the service environment:

| Variable | Value |
| --- | --- |
| `MARKET_MCP_ONLY` | `1` |
| `MARKET_PUBLIC_HOST` | Public DNS hostname, without scheme or port |
| `MARKET_PORT` | Optional loopback port, default `8789` |
| `MARKET_MINER_ORIGINS` | Approved JSON map of public Testnet miner accounts to opted-in HTTPS origins |
| `MARKET_MINER_AD_INDEX` | Optional public HTTPS operator index for `/api/session-offers` and `/api/endpoint-ad?miner=…` on the quote path. The offer, ad and fresh challenge still have to match. Public listings continue to use the official mailbox. |

Run `node dist/src/marketplace-server.js`. For a verified positive quote, configure at least one miner with a current signed offer, admissible evidence and enough capacity for the test model. With an empty map the service can list signed offers, but the acceptance check for a real quote will fail.

This deployment publishes the two MCP tools. Contest-waiver lookup requires the separately operated marketplace with access to the contest index. All amounts returned by the remote are estimates. Fee collection remains disabled.

## Deploy to Vercel

The dedicated project is `flop-session-router-mcp`. Its production alias supplies the HTTPS hostname. The function uses the same marketplace handler and accepts the production host from `VERCEL_PROJECT_PRODUCTION_URL`; set `MARKET_PUBLIC_HOST` explicitly when using another approved hostname. Set `MARKET_MINER_ORIGINS` in this project's production environment after verifying the public miner advertisements. The function has no buyer or signer configuration. Vercel terminates TLS and routes `/mcp` to the function. Its direct route `/api/mcp` uses the same public MCP handler.

## Configure HTTPS

Point the approved DNS hostname at the reverse proxy. Set its `MARKET_PUBLIC_HOST` and `MARKET_PORT` to the same values as the marketplace process. Validate `deploy/mcp/Caddyfile` using `caddy validate --config deploy/mcp/Caddyfile`, then run it with Caddy on the approved host. Allow public TCP 443 and TCP 80 for automatic certificate provisioning and redirect. Keep the marketplace port private. The supplied Caddyfile limits request size, keeps the public Host when proxying over HTTP, and forwards only `/mcp`. For a separate upstream edge, apply its request-rate policy before forwarding traffic to Caddy.

## Validate and publish

Run from the repository root. Set `MCP_URL` to the approved public HTTPS URL ending in `/mcp`. Supply a current Testnet model hash, precision and raw budget for which a miner can produce a verified preview.

```sh
npm run check
node tools/mcp-registry.mjs smoke "$MCP_URL" "$MODEL_HASH" "$PRECISION" "$BUDGET_RAW"
node tools/mcp-registry.mjs manifest "$MCP_URL" > server.json
curl --fail-with-body -H 'Content-Type: application/json' --data-binary @server.json \
  https://registry.modelcontextprotocol.io/v0.1/validate
```

Run the smoke from outside the deployment network. It verifies TLS, initialization, tool discovery, a Testnet listing and an actual verified quote with fee collection disabled. A successful schema validation answers only for the metadata. Use the Registry's exact-name lookup before publishing and confirm the target version is available.

With publication approved and the public checks passing, authenticate as the repository owner with the official [mcp-publisher CLI](https://github.com/modelcontextprotocol/registry/blob/main/docs/modelcontextprotocol-io/quickstart.mdx) and publish the generated `server.json`.

```sh
mcp-publisher login github
mcp-publisher publish
curl --fail-with-body \
  'https://registry.modelcontextprotocol.io/v0.1/servers/io.github.mrkori26-svg%2Fflop-session-router/versions/0.1.0-preview'
```

Verify that the returned record matches the reviewed name, version and HTTPS URL and that its Registry status is active. Run the smoke again using the URL returned in the record.

[Remote server documentation](https://github.com/modelcontextprotocol/registry/blob/main/docs/modelcontextprotocol-io/remote-servers.mdx) · [Registry validation API](https://github.com/modelcontextprotocol/registry/blob/main/docs/reference/api/official-registry-api.md)
