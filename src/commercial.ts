import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

const services = ["gateway", "router", "htlc", "receipt", "conformance", "indexer", "control-center"] as const;
type Service = typeof services[number];
type Network = "testnet" | "mainnet";
type Plan = "free" | "commercial";
type Tariff = { bps: number; enabled: boolean } | { raw: string; unit: number; enabled: boolean };

export interface CommercialCatalog {
  network: Network;
  genesis: string | null;
  version: string;
  enabled: boolean;
  quoteTtlMs: number;
  tariffs: Readonly<Record<Service, Tariff>>;
}

const quoteTtlMs = 5 * 60 * 1000;
const fixed = (unit = 1): Tariff => ({ raw: "1000000000000000", unit, enabled: true });
const tariffs = (): CommercialCatalog["tariffs"] => ({
  gateway: { bps: 50, enabled: true },
  router: { bps: 50, enabled: true },
  htlc: { bps: 25, enabled: true },
  receipt: fixed(),
  conformance: fixed(),
  indexer: fixed(100),
  "control-center": fixed()
});

export const initialCatalog: Readonly<Record<Network, CommercialCatalog>> = {
  testnet: {
    network: "testnet", genesis: "0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800",
    version: "testnet-1", enabled: true, quoteTtlMs, tariffs: tariffs()
  },
  mainnet: {
    network: "mainnet", genesis: null, version: "mainnet-1", enabled: false, quoteTtlMs,
    tariffs: tariffs()
  }
};

function record(value: unknown): Record<string, unknown> {
  if (!value || Array.isArray(value) || typeof value !== "object") throw Error("INVALID_CATALOG");
  return value as Record<string, unknown>;
}

function integer(value: unknown, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw Error("INVALID_CATALOG");
  }
  return value;
}

export function configureTestnetCatalog(input: unknown): CommercialCatalog {
  const config = record(input);
  if (Object.keys(config).some((key) => !["version", "quoteTtlMs", "tariffs"].includes(key)) ||
      typeof config.version !== "string" || !/^testnet-[a-zA-Z0-9._-]{1,40}$/.test(config.version) ||
      config.version === initialCatalog.testnet.version) throw Error("INVALID_CATALOG");
  const overrides = config.tariffs === undefined ? {} : record(config.tariffs);
  const next = { ...initialCatalog.testnet.tariffs };
  for (const [key, value] of Object.entries(overrides)) {
    if (!Object.hasOwn(next, key)) throw Error("INVALID_CATALOG");
    const service = key as Service;
    const categorical = "bps" in next[service];
    const rule = record(value);
    if (typeof rule.enabled !== "boolean") throw Error("INVALID_CATALOG");
    if (categorical) {
      if (Object.keys(rule).length !== 2) throw Error("INVALID_CATALOG");
      next[service] = { enabled: rule.enabled, bps: integer(rule.bps, 0, 10_000) };
    } else {
      if (Object.keys(rule).length !== 3) throw Error("INVALID_CATALOG");
      next[service] = {
        enabled: rule.enabled, raw: String(requireRaw(rule.raw, "INVALID_CATALOG")),
        unit: integer(rule.unit, 1, 1_000_000)
      };
    }
  }
  if (Object.hasOwn(overrides, "gateway") && Object.hasOwn(overrides, "router") &&
      JSON.stringify(next.gateway) !== JSON.stringify(next.router)) throw Error("COMBINED_RATE_MISMATCH");
  if (Object.hasOwn(overrides, "gateway")) next.router = next.gateway;
  if (Object.hasOwn(overrides, "router")) next.gateway = next.router;
  return {
    ...initialCatalog.testnet, version: config.version, tariffs: next,
    quoteTtlMs: config.quoteTtlMs === undefined ? quoteTtlMs : integer(config.quoteTtlMs, 1, 86_400_000)
  };
}

export function commercialCatalog(testnet = initialCatalog.testnet) {
  return { schema: "flop.commercial.catalog.v1", networks: { ...initialCatalog, testnet }, commercialMode: "simulation", realPaymentsEnabled: false };
}

interface PriceRequest {
  services: readonly Service[];
  plan: Plan;
  baseRaw?: string;
  quantity?: number;
}

const rawPattern = /^(0|[1-9][0-9]{0,38})$/;
const bundledServices: readonly Service[] = ["receipt", "conformance", "control-center"];

function requireRaw(raw: unknown, reason: string): bigint {
  if (typeof raw !== "string" || !rawPattern.test(raw)) throw Error(reason);
  return BigInt(raw);
}

export function priceOperation(catalog: CommercialCatalog, request: PriceRequest) {
  if (!catalog.enabled) throw Error("NETWORK_DISABLED");
  if (request.plan !== "free" && request.plan !== "commercial") throw Error("INVALID_PLAN");
  const requested = request.services;
  if (!Array.isArray(requested) || requested.length === 0 || requested.length > services.length ||
      new Set(requested).size !== requested.length || requested.some((service) => !services.includes(service))) {
    throw Error("INVALID_SERVICES");
  }
  const inference = requested.includes("gateway") || requested.includes("router");
  const billed = inference ? requested.filter((service) =>
    !bundledServices.includes(service) && !(service === "router" && requested.includes("gateway"))) : requested;
  if (billed.length !== 1) throw Error("STANDALONE_SERVICES_REQUIRE_SEPARATE_QUOTES");

  const service: Service = billed[0]!;
  const tariff = catalog.tariffs[service];
  const quantity = request.quantity ?? 1;
  if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 1_000_000) throw Error("INVALID_QUANTITY");
  let calculatedRaw: bigint;
  if ("bps" in tariff) {
    if (quantity !== 1) throw Error("INVALID_QUANTITY");
    if (!Number.isInteger(tariff.bps) || tariff.bps < 0 || tariff.bps > 10_000) throw Error("INVALID_CATALOG");
    calculatedRaw = requireRaw(request.baseRaw, "INVALID_BASE") * BigInt(tariff.bps) / 10_000n;
  } else {
    if (request.baseRaw !== undefined) throw Error("INVALID_BASE");
    if (!Number.isSafeInteger(tariff.unit) || tariff.unit < 1) throw Error("INVALID_CATALOG");
    const unit = BigInt(tariff.unit);
    const blocks = (BigInt(quantity) + unit - 1n) / unit;
    calculatedRaw = blocks * requireRaw(tariff.raw, "INVALID_CATALOG");
  }
  const mode = request.plan === "commercial" && tariff.enabled ? "simulation" : "free";
  const feeRaw = String(mode === "simulation" ? calculatedRaw : 0n);
  return {
    catalogVersion: catalog.version, network: catalog.network, genesis: catalog.genesis,
    currency: "FLOP" as const, decimals: 18, plan: request.plan, mode, feeRaw,
    services: services.filter((name) => requested.includes(name)),
    baseRaw: request.baseRaw ?? null, quantity, lines: [{ service, feeRaw }],
    realRevenueRaw: "0" as const
  };
}

export type PaymentState =
  "QUOTED" | "AUTHORIZED" | "PAYMENT_PENDING" | "PAYMENT_CONFIRMED" | "SERVICE_EXECUTED" |
  "SETTLED" | "REFUNDED" | "EXPIRED" | "FAILED" | "OUTCOME_UNKNOWN";

type SimulatedState = Exclude<PaymentState, "QUOTED" | "AUTHORIZED" | "EXPIRED">;
const transitions: Readonly<Partial<Record<PaymentState, readonly SimulatedState[]>>> = {
  AUTHORIZED: ["PAYMENT_PENDING", "FAILED"],
  PAYMENT_PENDING: ["PAYMENT_CONFIRMED", "FAILED", "OUTCOME_UNKNOWN"],
  PAYMENT_CONFIRMED: ["SERVICE_EXECUTED", "REFUNDED", "OUTCOME_UNKNOWN"],
  SERVICE_EXECUTED: ["SETTLED", "REFUNDED", "OUTCOME_UNKNOWN"],
  SETTLED: ["REFUNDED"]
};

type Terms = ReturnType<typeof priceOperation> & { id: string; expiresAtMs: number };
interface QuoteRow {
  id: string;
  fingerprint: string;
  terms_json: string;
  terms_digest: string;
  state: PaymentState;
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function readQuote(row: QuoteRow) {
  return { ...JSON.parse(row.terms_json) as Terms, termsDigest: row.terms_digest, state: row.state };
}

export class CommercialLedger {
  private readonly db: DatabaseSync;

  constructor(path: string, readonly catalog: CommercialCatalog, private readonly now: () => number = Date.now) {
    if (!Number.isSafeInteger(catalog.quoteTtlMs) || catalog.quoteTtlMs <= 0) throw Error("INVALID_CATALOG");
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS commercial_quote (
        id TEXT PRIMARY KEY, network TEXT NOT NULL, tenant TEXT NOT NULL,
        client_key TEXT NOT NULL, fingerprint TEXT NOT NULL, terms_json TEXT NOT NULL,
        terms_digest TEXT NOT NULL, state TEXT NOT NULL,
        UNIQUE (network, tenant, client_key)
      );
      CREATE TABLE IF NOT EXISTS commercial_event (
        sequence INTEGER PRIMARY KEY, quote_id TEXT NOT NULL REFERENCES commercial_quote(id),
        state TEXT NOT NULL, at_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS commercial_execution (
        id TEXT PRIMARY KEY, tenant TEXT NOT NULL, client_key TEXT NOT NULL, fingerprint TEXT NOT NULL,
        model TEXT NOT NULL, day INTEGER NOT NULL, started_ms INTEGER NOT NULL, finished_ms INTEGER,
        state TEXT NOT NULL, output_tokens_estimate INTEGER, UNIQUE (tenant, client_key)
      );
      CREATE INDEX IF NOT EXISTS commercial_execution_day ON commercial_execution(tenant, day);
    `);
  }

  close() {
    this.db.close();
  }

  private atomic<T>(action: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = action();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private event(id: string, state: PaymentState) {
    this.db.prepare("INSERT INTO commercial_event(quote_id, state, at_ms) VALUES (?, ?, ?)").run(id, state, this.now());
  }

  private update(row: QuoteRow, state: PaymentState) {
    this.db.prepare("UPDATE commercial_quote SET state = ? WHERE id = ?").run(state, row.id);
    this.event(row.id, state);
    return readQuote({ ...row, state });
  }

  private find(tenant: string, id: string) {
    const row = this.db.prepare("SELECT * FROM commercial_quote WHERE network = ? AND tenant = ? AND id = ?")
      .get(this.catalog.network, tenant, id) as unknown as QuoteRow | undefined;
    if (!row) throw Error("QUOTE_NOT_FOUND");
    return row;
  }

  get(tenant: string, id: string) {
    return readQuote(this.find(tenant, id));
  }

  audit(tenant: string, id: string) {
    this.find(tenant, id);
    return this.db.prepare("SELECT state, at_ms FROM commercial_event WHERE quote_id = ? ORDER BY sequence").all(id);
  }

  quote(tenant: string, clientKey: string, request: PriceRequest) {
    if (!/^[a-zA-Z0-9_-]{3,80}$/.test(tenant) || !/^[a-zA-Z0-9_.:-]{8,128}$/.test(clientKey)) {
      throw Error("INVALID_CLIENT_IDEMPOTENCY_KEY");
    }
    const fingerprint = digest(JSON.stringify({
      plan: request.plan, services: Array.isArray(request.services) ? [...request.services].sort() : request.services,
      baseRaw: request.baseRaw ?? null, quantity: request.quantity ?? 1
    }));
    return this.atomic(() => {
      const existing = this.db.prepare("SELECT * FROM commercial_quote WHERE network = ? AND tenant = ? AND client_key = ?")
        .get(this.catalog.network, tenant, clientKey) as unknown as QuoteRow | undefined;
      if (existing) {
        if (existing.fingerprint !== fingerprint) throw Error("IDEMPOTENCY_CONFLICT");
        return readQuote(existing);
      }
      const terms: Terms = {
        ...priceOperation(this.catalog, request), id: randomUUID(), expiresAtMs: this.now() + this.catalog.quoteTtlMs
      };
      const termsJson = JSON.stringify(terms);
      const termsDigest = digest(termsJson);
      this.db.prepare(`INSERT INTO commercial_quote
        (id, network, tenant, client_key, fingerprint, terms_json, terms_digest, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(terms.id, this.catalog.network, tenant, clientKey, fingerprint, termsJson, termsDigest, "QUOTED");
      this.event(terms.id, "QUOTED");
      return { ...terms, termsDigest, state: "QUOTED" as const };
    });
  }

  accept(tenant: string, id: string, termsDigest: string) {
    const result = this.atomic(() => {
      const row = this.find(tenant, id);
      if (row.terms_digest !== termsDigest) throw Error("TERMS_MISMATCH");
      const quote = readQuote(row);
      if (row.state !== "QUOTED") return quote;
      if (this.now() >= quote.expiresAtMs) return this.update(row, "EXPIRED");
      if (!this.catalog.enabled || quote.catalogVersion !== this.catalog.version ||
          quote.genesis !== this.catalog.genesis) throw Error("CATALOG_CHANGED");
      const current = priceOperation(this.catalog, {
        services: quote.services, plan: quote.plan, baseRaw: quote.baseRaw ?? undefined, quantity: quote.quantity
      });
      if (quote.mode !== current.mode || quote.feeRaw !== current.feeRaw) throw Error("CATALOG_CHANGED");
      return this.update(row, "AUTHORIZED");
    });
    if (result.state === "EXPIRED") throw Error("QUOTE_EXPIRED");
    return result;
  }

  recordSimulation(tenant: string, id: string, next: SimulatedState) {
    return this.atomic(() => {
      const row = this.find(tenant, id);
      const quote = readQuote(row);
      if (quote.mode !== "simulation") throw Error("SIMULATION_REQUIRED");
      if (row.state === next) return quote;
      if (!transitions[row.state]?.includes(next)) throw Error("INVALID_TRANSITION");
      return this.update(row, next);
    });
  }

  beginExecution(tenant: string, clientKey: string, fingerprint: string, model: string, dailyLimit: number) {
    return this.atomic(() => {
      const existing = this.db.prepare("SELECT id, fingerprint FROM commercial_execution WHERE tenant = ? AND client_key = ?")
        .get(tenant, clientKey);
      if (existing) {
        if (existing.fingerprint !== fingerprint) throw Error("IDEMPOTENCY_CONFLICT");
        return { id: String(existing.id), replay: true };
      }
      const at = this.now();
      const day = Math.floor(at / 86_400_000);
      const count = this.db.prepare("SELECT count(*) AS total FROM commercial_execution WHERE tenant = ? AND day = ?")
        .get(tenant, day)?.total;
      if (typeof count !== "number" || count >= dailyLimit) throw Error("DAILY_QUOTA_EXCEEDED");
      const id = "chatcmpl-" + randomUUID();
      this.db.prepare(`INSERT INTO commercial_execution
        (id, tenant, client_key, fingerprint, model, day, started_ms, state) VALUES (?, ?, ?, ?, ?, ?, ?, 'IN_PROGRESS')`)
        .run(id, tenant, clientKey, fingerprint, model, day, at);
      return { id, replay: false };
    });
  }

  finishExecution(tenant: string, id: string, completionTokensEstimate?: number) {
    const state = completionTokensEstimate === undefined ? "OUTCOME_UNKNOWN" : "EXECUTION_OBSERVED";
    this.db.prepare(`UPDATE commercial_execution SET state = ?, output_tokens_estimate = ?, finished_ms = ?
      WHERE tenant = ? AND id = ? AND state = 'IN_PROGRESS'`)
      .run(state, completionTokensEstimate ?? null, this.now(), tenant, id);
  }

  execution(tenant: string, id: string) {
    const row = this.db.prepare(`SELECT id, model, state, started_ms AS startedAtMs, finished_ms AS finishedAtMs,
      output_tokens_estimate AS outputTokensEstimate FROM commercial_execution WHERE tenant = ? AND id = ?`).get(tenant, id);
    if (!row) return undefined;
    const state = row.state === "IN_PROGRESS" && this.now() - Number(row.startedAtMs) >= 120_000 ?
      "OUTCOME_UNKNOWN" : row.state;
    return {
      ...row, state, schema: "flop.gateway.execution-observation.v1",
      settlement: "UNSETTLED", voucherEligibility: "UNVERIFIED", costRaw: "0"
    };
  }

}
