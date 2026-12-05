import {createServer, type IncomingMessage, type ServerResponse} from "node:http";
import {readFileSync} from "node:fs";
import {DatabaseSync} from "node:sqlite";
import {pathToFileURL} from "node:url";
import {createMarketplace, type Marketplace, marketQuerySchema, parseContestParticipants} from "./testnet-marketplace.js";
import {createOfficialMarketSource} from "./marketplace-testnet-source.js";
import {openContestAccountIndex} from "./marketplace-contest-index.js";

const protocol = "2025-11-25";
const tools = [
  {name:"list_miner_offers", description:"List verified miner signatures and expiry for an exact FLOP Testnet model. Does not establish endpoint readiness.", inputSchema:marketQuerySchema},
  {name:"quote_inference", description:"Return the lowest verified cooperative cost preview within a FLOP Testnet budget. Verified Sonnet or Trading Contest participants pay zero Router fee on their own side. Does not purchase inference.",
    inputSchema:{...marketQuerySchema,required:[...marketQuerySchema.required,"maxTotalRaw"]}},
].map(tool => ({...tool, annotations:{readOnlyHint:true, destructiveHint:false, openWorldHint:true}}));

type Rpc = {jsonrpc?: string; id?: string | number | null; method?: string; params?: {
  protocolVersion?:string; name?:string; arguments?:unknown;
}};
type Options = {publicHost: string; allowedOrigin?: string; mcpOnly?: boolean};
const bodyLimit = 8192;
const operation = (tool: typeof tools[number]) => ({
  post:{operationId:tool.name,description:tool.description,
    requestBody:{required:true,content:{"application/json":{schema:tool.inputSchema}}},
    responses:{"200":{description:"Testnet market observation"},"400":{description:"Invalid request"},
      "429":{description:"Marketplace busy"},"503":{description:"Market source unavailable"}}},
});
const openApi = {openapi:"3.1.0",info:{title:"FLOP Session Router Marketplace",version:"0.1.0-preview"},
  paths:{"/v1/offers":operation(tools[0]!),"/v1/quote":operation(tools[1]!)}};

function send(res: ServerResponse, status: number, data?: unknown) {
  res.setHeader("cache-control","no-store");
  if (data !== undefined) res.setHeader("content-type","application/json; charset=utf-8");
  res.writeHead(status).end(data === undefined ? undefined : JSON.stringify(data));
}

async function body(req: IncomingMessage): Promise<unknown> {
  if (!(req.headers["content-type"] ?? "").startsWith("application/json")) throw Error("UNSUPPORTED_CONTENT_TYPE");
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of req.iterator({destroyOnReturn:false})) {
    length += chunk.length;
    if (length > bodyLimit) throw Error("PAYLOAD_TOO_LARGE");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export function createMarketplaceHandler(market: Marketplace, options: Options) {
  const advertisedTools = options.mcpOnly ? tools.map(tool => tool.name === "quote_inference" ? {
    ...tool, description:"Preview the lowest verified cooperative cost within a FLOP Testnet budget. Fee collection is disabled.",
  } : tool) : tools;
  let inFlight = 0;
  async function run(query: unknown, isQuote: boolean) {
    if (inFlight >= 4) throw Error("MARKET_BUSY");
    inFlight++;
    try { return await (isQuote ? market.quote(query) : market.list(query)); }
    finally { inFlight--; }
  }
  return async (req: IncomingMessage, res: ServerResponse) => {
    const path = req.url?.split("?",1)[0];
    const host = req.headers.host?.toLowerCase().replace(/:\d+$/, "");
    if (host !== options.publicHost || (req.headers.origin !== undefined && req.headers.origin !== options.allowedOrigin)) {
      return send(res,403,{error:"ORIGIN_OR_HOST_NOT_ALLOWED"});
    }
    if (req.method === "GET" && path === "/healthz") return send(res,200,{status:"ok", mode:"testnet-preview"});
    if (!options.mcpOnly && req.method === "GET" && path === "/openapi.json") return send(res,200,openApi);
    if (path === "/mcp" && req.method !== "POST") {
      res.setHeader("allow","POST");
      return send(res,405);
    }
    const rest = !options.mcpOnly && (path === "/v1/offers" || path === "/v1/quote");
    if (req.method !== "POST" || (path !== "/mcp" && !rest)) return send(res,404,{error:"NOT_FOUND"});
    let id: Rpc["id"];
    try {
      if (path === "/mcp") {
        const accept = req.headers.accept ?? "";
        if (!accept.includes("application/json") || !accept.includes("text/event-stream")) return send(res,406);
        const version = req.headers["mcp-protocol-version"];
        if (version && version !== protocol) return send(res,400,{error:"UNSUPPORTED_MCP_VERSION"});
        const rpc = await body(req) as Rpc;
        if (!rpc || rpc.jsonrpc !== "2.0" || typeof rpc.method !== "string" ||
            (rpc.id !== undefined && !["string","number"].includes(typeof rpc.id))) {
          return send(res,400,{jsonrpc:"2.0",id:null,error:{code:-32600,message:"Invalid Request"}});
        }
        id = rpc.id;
        const result = (value: unknown) => send(res,200,{jsonrpc:"2.0",id,result:value});
        if (id === undefined) return send(res,202);
        if (rpc.method === "initialize") return result({protocolVersion:protocol,capabilities:{tools:{}},
          serverInfo:{name:"flop-session-router-marketplace",version:"0.1.0-preview"}});
        if (rpc.method === "ping") return result({});
        if (rpc.method === "tools/list") return result({tools:advertisedTools});
        if (rpc.method === "tools/call" && tools.some(tool => tool.name === rpc.params?.name)) {
          const data = await run(rpc.params?.arguments,rpc.params?.name === "quote_inference");
          return result({content:[{type:"text",text:JSON.stringify(data)}],structuredContent:data});
        }
        return send(res,200,{jsonrpc:"2.0",id,error:{code:rpc.method === "tools/call" ? -32602 : -32601,
          message:rpc.method === "tools/call" ? "Unknown tool" : "Method not found"}});
      }
      return send(res,200,await run(await body(req),path === "/v1/quote"));
    } catch (error) {
      const reason = error instanceof Error ? error.message : "";
      const status = reason === "PAYLOAD_TOO_LARGE" ? 413 :
        reason === "UNSUPPORTED_CONTENT_TYPE" ? 415 :
        error instanceof SyntaxError || reason === "INVALID_MARKET_QUERY" ? 400 :
        reason === "MARKET_BUSY" ? 429 : 503;
      if (status === 429 || status === 503) res.setHeader("retry-after","15");
      const message = status === 503 ? "MARKET_SOURCE_UNAVAILABLE" : status === 400 ? "INVALID_MARKET_QUERY" : reason;
      if (path === "/mcp" && id !== undefined && reason === "INVALID_MARKET_QUERY") {
        return send(res,200,{jsonrpc:"2.0",id,error:{code:-32602,message}});
      }
      if (path === "/mcp" && id !== undefined && (status === 429 || status === 503)) {
        return send(res,200,{jsonrpc:"2.0",id,result:{isError:true,content:[{type:"text",text:message}]}});
      }
      return send(res,status,path === "/mcp" ?
        {jsonrpc:"2.0",id:id ?? null,error:{code:error instanceof SyntaxError ? -32700 : -32602,message}} : {error:message});
    }
  };
}

export function createMarketplaceServer(market: Marketplace, options: Options) {
  const server = createServer(createMarketplaceHandler(market,options));
  server.requestTimeout = 12000;
  server.headersTimeout = 8000;
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.MARKET_PORT ?? "8789");
  const publicHost = process.env.MARKET_PUBLIC_HOST ?? "127.0.0.1";
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !/^[a-z0-9.-]+$/.test(publicHost)) {
    throw Error("INVALID_MARKET_LISTEN_CONFIGURATION");
  }
  const mcpOnly = process.env.MARKET_MCP_ONLY === "1";
  const roster = mcpOnly ? undefined : process.env.MARKET_CONTEST_PARTICIPANTS_FILE;
  const participants = roster ? parseContestParticipants(JSON.parse(readFileSync(roster,"utf8"))) : new Set<string>();
  const index = mcpOnly ? undefined : process.env.MARKET_TRADING_CONTEST_INDEX;
  const trading = index ? openContestAccountIndex(new DatabaseSync(index,{readOnly:true})) : undefined;
  const market = createMarketplace(createOfficialMarketSource(),{has:account=>participants.has(account) || trading?.has(account) === true});
  createMarketplaceServer(market,{publicHost,mcpOnly,allowedOrigin:process.env.MARKET_ALLOWED_ORIGIN})
    .listen(port,"127.0.0.1",() => console.error("FLOP Testnet marketplace listening on loopback"));
}
