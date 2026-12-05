import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { CommercialLedger, configureTestnetCatalog, initialCatalog } from "./commercial.js";
import { createCommercialGateway } from "./commercial-gateway.js";
import { InferenceGateway, OpenAICompatibleWorker } from "./inference-gateway.js";

const paths = {
  db: process.env.COMMERCIAL_GATEWAY_DB,
  clients: process.env.COMMERCIAL_GATEWAY_CLIENT_REGISTRY
};
if (!paths.db || !isAbsolute(paths.db) || !paths.clients || !isAbsolute(paths.clients) || paths.db === paths.clients) {
  throw Error("COMMERCIAL_GATEWAY_REQUIRES_SEPARATE_DATABASE_AND_CLIENT_REGISTRY");
}

const clients = JSON.parse(readFileSync(paths.clients, "utf8"));
if (!Array.isArray(clients) || !clients.length) throw Error("INVALID_CLIENT_REGISTRY");
const upstreamOrigin = process.env.COMMERCIAL_GATEWAY_SPONSORED_UPSTREAM;
const models = (process.env.COMMERCIAL_GATEWAY_MODELS ?? "").split(",").map((model) => model.trim()).filter(Boolean);
const workers: OpenAICompatibleWorker[] = [];
if (upstreamOrigin || models.length || process.env.COMMERCIAL_GATEWAY_UPSTREAM_TOKEN) {
  if (!upstreamOrigin || !models.length) throw Error("INCOMPLETE_SPONSORED_UPSTREAM_CONFIGURATION");
  const upstream = new URL(upstreamOrigin);
  if (upstream.protocol !== "https:" || upstream.username || upstream.password ||
      upstream.search || upstream.hash || upstream.port || upstream.hostname === "localhost") {
    throw Error("INVALID_SPONSORED_UPSTREAM_URL");
  }
  workers.push(new OpenAICompatibleWorker({
    id: "commercial-sponsored-provider", baseUrl: upstream.href, models, timeoutMs: 25_000,
    apiKey: process.env.COMMERCIAL_GATEWAY_UPSTREAM_TOKEN
  }));
}
const port = Number(process.env.COMMERCIAL_GATEWAY_PORT ?? "8791");
if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) throw Error("INVALID_COMMERCIAL_GATEWAY_PORT");

const catalogPath = process.env.COMMERCIAL_GATEWAY_CATALOG_FILE;
if (catalogPath && !isAbsolute(catalogPath)) throw Error("INVALID_COMMERCIAL_GATEWAY_CATALOG_PATH");
const catalog = catalogPath ? configureTestnetCatalog(JSON.parse(readFileSync(catalogPath, "utf8"))) : initialCatalog.testnet;
const ledger = new CommercialLedger(paths.db, catalog);
const server = createCommercialGateway({ ledger, gateway: new InferenceGateway(workers), models, clients, maxOutputTokens: 2048 });
server.listen(port, "127.0.0.1", () => console.error("Commercial gateway listening on loopback"));
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => server.close(() => ledger.close()));
}
