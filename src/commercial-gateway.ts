import { createHash, createHmac, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { commercialCatalog, type CommercialLedger } from "./commercial.js";
import type { ChatMessage, InferenceGateway, InferenceRequest } from "./inference-gateway.js";

interface Client {
  keyDigest: string;
  tenant: string;
  dailyRequests: number;
}

interface Options {
  ledger: CommercialLedger;
  gateway: InferenceGateway;
  models: readonly string[];
  clients: readonly Client[];
  maxOutputTokens: number;
  maxContextBytes?: number;
  timeoutMs?: number;
  maxConcurrent?: number;
}

const MAX_BODY_BYTES = 64 * 1024;
const idempotencyPattern = /^[a-zA-Z0-9_.:-]{8,128}$/;
const roles = new Set(["system", "user", "assistant"]);
const supportedChatFields = new Set(["model", "messages", "temperature", "max_tokens", "stream"]);

class HttpError extends Error {
  constructor(readonly status: number, code: string) { super(code); }
}

function send(res: ServerResponse, status: number, value: unknown) {
  if (res.destroyed) return;
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(value));
}

function sendError(res: ServerResponse, status: number, code: string, id?: string) {
  if (status === 429 || status === 503) res.setHeader("retry-after", "30");
  if (status === 401) res.setHeader("www-authenticate", "Bearer");
  return send(res, status, { error: {
    message: code, type: status === 401 ? "authentication_error" : status >= 500 ? "server_error" : "invalid_request_error",
    code, ...(id ? { execution_id: id } : {})
  } });
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function readObject(req: IncomingMessage) {
  if (!(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
    throw new HttpError(415, "UNSUPPORTED_CONTENT_TYPE");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, "BODY_TOO_LARGE");
    chunks.push(chunk);
  }
  const body: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!object(body)) throw new HttpError(400, "INVALID_BODY");
  return body;
}

function parseChat(body: Record<string, unknown>, options: Options) {
  if (Object.keys(body).some((name) => !supportedChatFields.has(name))) throw new HttpError(400, "UNSUPPORTED_OPTION");
  if (typeof body.model !== "string" || !options.models.includes(body.model)) throw new HttpError(404, "MODEL_UNAVAILABLE");
  if (!Array.isArray(body.messages) || body.messages.length === 0 || body.messages.length > 64) {
    throw new HttpError(400, "INVALID_MESSAGES");
  }
  const messages = body.messages.map((message: unknown): ChatMessage => {
    if (!object(message) || Object.keys(message).length !== 2 || typeof message.role !== "string" ||
        !roles.has(message.role) || typeof message.content !== "string" || message.content.length === 0) {
      throw new HttpError(400, "INVALID_MESSAGES");
    }
    return { role: message.role as ChatMessage["role"], content: message.content };
  });
  const contextBytes = messages.reduce((total, message) => total + Buffer.byteLength(message.content), 0);
  if (contextBytes > (options.maxContextBytes ?? 16_384)) throw new HttpError(400, "CONTEXT_TOO_LARGE");
  const maxTokens = body.max_tokens ?? options.maxOutputTokens;
  if (typeof maxTokens !== "number" || !Number.isSafeInteger(maxTokens) ||
      maxTokens < 1 || maxTokens > options.maxOutputTokens) throw new HttpError(400, "INVALID_MAX_TOKENS");
  const temperature = body.temperature;
  if (temperature !== undefined &&
      (typeof temperature !== "number" || !Number.isFinite(temperature) || temperature < 0 || temperature > 2)) {
    throw new HttpError(400, "INVALID_TEMPERATURE");
  }
  if (body.stream !== undefined && typeof body.stream !== "boolean") throw new HttpError(400, "INVALID_STREAM");
  const request: InferenceRequest = { model: body.model, messages, temperature, maxTokens };
  return { request, stream: body.stream === true };
}

function fingerprint(key: string, payload: unknown) {
  return createHmac("sha256", key).update(JSON.stringify(payload)).digest("hex");
}

const requestErrors: Readonly<Record<string, number>> = {
  INVALID_CLIENT_IDEMPOTENCY_KEY: 400, INVALID_SERVICES: 400, INVALID_PLAN: 400, INVALID_BASE: 400,
  INVALID_QUANTITY: 400, STANDALONE_SERVICES_REQUIRE_SEPARATE_QUOTES: 400,
  QUOTE_NOT_FOUND: 404, TERMS_MISMATCH: 409, IDEMPOTENCY_CONFLICT: 409, QUOTE_EXPIRED: 410,
  CATALOG_CHANGED: 409, DAILY_QUOTA_EXCEEDED: 429
};

export function createCommercialGateway(options: Options) {
  const clients = new Map<string, Client>();
  for (const client of options.clients) {
    if (!/^[0-9a-f]{64}$/.test(client.keyDigest) || clients.has(client.keyDigest) ||
        !/^[a-zA-Z0-9_-]{3,80}$/.test(client.tenant) || !Number.isSafeInteger(client.dailyRequests) ||
        client.dailyRequests < 1) throw Error("INVALID_CLIENT_CONFIGURATION");
    clients.set(client.keyDigest, client);
  }
  if (!Number.isSafeInteger(options.maxOutputTokens) || options.maxOutputTokens < 1 || options.maxOutputTokens > 8192 ||
      options.models.some((model) => !/^[a-zA-Z0-9._/-]{1,120}$/.test(model))) throw Error("INVALID_GATEWAY_CONFIGURATION");
  let active = 0;
  const server = createServer(async (req, res) => {
    const path = req.url?.split("?", 1)[0];
    if (req.method === "GET" && path === "/healthz") {
      return send(res, 200, { status: "ok", interface: "commercial-gateway-v1", modelsConfigured: options.models.length });
    }
    if (req.method === "GET" && path === "/v1/catalog") {
      return send(res, 200, commercialCatalog(options.ledger.catalog));
    }
    const token = /^Bearer ([a-zA-Z0-9_.~-]{32,200})$/.exec(req.headers.authorization ?? "")?.[1];
    const client = token && clients.get(createHash("sha256").update(token).digest("hex"));
    if (!client || !token) return sendError(res, 401, "INVALID_API_KEY");
    const tenant = client.tenant;
    const clientKey = req.headers["idempotency-key"];
    const key = typeof clientKey === "string" && idempotencyPattern.test(clientKey) ? clientKey : undefined;
    try {
      if (req.method === "GET" && path === "/v1/models") {
        return send(res, 200, { object: "list", data: options.models.map((id) => ({ id, object: "model", created: 0, owned_by: "flop-tools" })) });
      }
      const quotePath = /^\/v1\/quotes\/([0-9a-f-]{36})(\/accept)?$/.exec(path ?? "");
      if (req.method === "GET" && quotePath && !quotePath[2]) {
        return send(res, 200, options.ledger.get(tenant, quotePath[1]!));
      }
      if (req.method === "POST" && quotePath?.[2]) {
        const body = await readObject(req);
        if (typeof body.termsDigest !== "string" || !/^[0-9a-f]{64}$/.test(body.termsDigest)) {
          return sendError(res, 400, "INVALID_TERMS_DIGEST");
        }
        return send(res, 200, options.ledger.accept(tenant, quotePath[1]!, body.termsDigest));
      }
      if (req.method === "POST" && path === "/v1/quotes") {
        if (!key) return sendError(res, 400, "INVALID_IDEMPOTENCY_KEY");
        const body = await readObject(req);
        if (Object.keys(body).some((field) => !["services", "plan", "baseRaw", "quantity"].includes(field))) {
          return sendError(res, 400, "UNSUPPORTED_OPTION");
        }
        const quote = options.ledger.quote(tenant, key, body as unknown as Parameters<CommercialLedger["quote"]>[2]);
        return send(res, 200, quote);
      }
      const executionPath = /^\/v1\/executions\/(chatcmpl-[0-9a-f-]{36})$/.exec(path ?? "");
      if (req.method === "GET" && executionPath) {
        const execution = options.ledger.execution(tenant, executionPath[1]!);
        return execution ? send(res, 200, { ...execution, costRaw: "0", settlement: "UNSETTLED",
          evidence: "PROVIDER_TERMINAL_OBSERVED_IF_COMPLETE", voucherEligibility: "UNVERIFIED" })
          : sendError(res, 404, "EXECUTION_NOT_FOUND");
      }
      if (req.method !== "POST" || path !== "/v1/chat/completions") return sendError(res, 404, "NOT_FOUND");
      if (clientKey !== undefined && !key) return sendError(res, 400, "INVALID_IDEMPOTENCY_KEY");
      if (options.models.length === 0) return sendError(res, 503, "NO_AUTHORIZED_PROVIDER");
      if (active >= (options.maxConcurrent ?? 4)) return sendError(res, 503, "GATEWAY_BUSY");

      const body = parseChat(await readObject(req), options);
      if (active >= (options.maxConcurrent ?? 4)) return sendError(res, 503, "GATEWAY_BUSY");
      const execution = options.ledger.beginExecution(tenant, key ?? randomUUID(), fingerprint(token, body), body.request.model, client.dailyRequests);
      if (execution.replay) return sendError(res, 409, "REQUEST_ALREADY_RECORDED", execution.id);
      active++;
      res.setHeader("x-flop-execution-id", execution.id);
      const disconnect = new AbortController();
      res.once("close", () => disconnect.abort());
      const signal = AbortSignal.any([disconnect.signal, AbortSignal.timeout(options.timeoutMs ?? 45_000)]);
      const identity = { id: execution.id, created: Math.floor(Date.now() / 1000), model: body.request.model };
      const x_flop = { mode: "free", settlement: "UNSETTLED", voucher_eligibility: "UNVERIFIED" };
      const event = async (value: unknown) => {
        signal.throwIfAborted();
        if (!res.headersSent) res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store, no-transform",
          "x-accel-buffering": "no"
        });
        if (!res.write("data: " + (value === "[DONE]" ? value : JSON.stringify(value)) + "\n\n")) {
          await once(res, "drain", { signal });
        }
      };
      const part = (delta: Record<string, string>, finish: "stop" | null) => event({
        ...identity, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }]
      });
      let roleSent = false;
      try {
        const result = await options.gateway.generate(body.request, {
          signal, maxOutputBytes: 128 * 1024,
          onText: body.stream ? async (text) => {
            if (!roleSent) {
              await part({ role: "assistant" }, null);
              roleSent = true;
            }
            await part({ content: text }, null);
          } : undefined
        });
        options.ledger.finishExecution(tenant, execution.id, result.outputTokensEstimate);
        if (!body.stream) return send(res, 200, {
          ...identity, object: "chat.completion",
          choices: [{ index: 0, message: { role: "assistant", content: result.text }, finish_reason: "stop" }],
          x_flop: { ...x_flop, output_tokens_estimate: result.outputTokensEstimate }
        });
        if (!roleSent) await part({ role: "assistant" }, null);
        await part({}, "stop");
        await event("[DONE]");
        res.end();
      } catch {
        options.ledger.finishExecution(tenant, execution.id);
        if (!res.headersSent) return sendError(res, 503, "EXECUTION_OUTCOME_UNKNOWN", execution.id);
        if (!res.destroyed) res.end("data: " + JSON.stringify({ error: { code: "STREAM_INTERRUPTED", execution_id: execution.id } }) + "\n\n");
      } finally {
        active--;
      }
    } catch (error) {
      if (res.headersSent) { res.destroy(); return; }
      if (error instanceof HttpError) return sendError(res, error.status, error.message);
      if (error instanceof SyntaxError) return sendError(res, 400, "INVALID_JSON");
      const message = error instanceof Error ? error.message : "";
      const status = Object.hasOwn(requestErrors, message) ? requestErrors[message] : undefined;
      return sendError(res, status ?? 500, status ? message : "INTERNAL_ERROR");
    }
  });
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  return server;
}
