import {createMarketplaceHandler} from "../dist/src/marketplace-handler.js";
import {createOfficialMarketSource} from "../dist/src/marketplace-testnet-source.js";
import {createMarketplace} from "../dist/src/testnet-marketplace.js";

let handle;

export default function mcp(req, res) {
  const publicHost = process.env.MARKET_PUBLIC_HOST ?? process.env.VERCEL_PROJECT_PRODUCTION_URL;
  if (!publicHost) {
    res.writeHead(503).end();
    return;
  }
  handle ??= createMarketplaceHandler(createMarketplace(createOfficialMarketSource()), {publicHost,mcpOnly:true});
  // Vercel can pass the original path or the rewrite target depending on the invocation.
  if (req.url?.split("?",1)[0] === "/api/mcp") req.url = "/mcp";
  return handle(req,res);
}
