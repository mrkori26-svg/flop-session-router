import { deepEqual, equal, throws } from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CommercialLedger, configureTestnetCatalog, initialCatalog, priceOperation } from "../src/commercial.js";

test("prices the gateway and router once with exact raw-unit math", () => {
  const baseRaw = "900719925474099312345";
  const price = priceOperation(initialCatalog.testnet, {
    services: ["router", "gateway", "receipt", "conformance", "control-center"],
    plan: "commercial", baseRaw
  });
  deepEqual(price.lines.map((line) => [line.service, line.feeRaw]), [["gateway", "4503599627370496561"]]);
  equal(price.feeRaw, "4503599627370496561");
  equal(price.mode, "simulation");
  equal(priceOperation(initialCatalog.testnet, {
    services: ["htlc"], plan: "commercial", baseRaw: "399"
  }).feeRaw, "0");
  equal(priceOperation(initialCatalog.testnet, {
    services: ["indexer"], plan: "commercial", quantity: 101
  }).feeRaw, "2000000000000000");
  equal(priceOperation(initialCatalog.testnet, {
    services: ["receipt"], plan: "free"
  }).feeRaw, "0");
});

test("mainnet pricing is separate and disabled by default", () => {
  throws(() => priceOperation(initialCatalog.mainnet, {
    services: ["gateway"], plan: "commercial", baseRaw: "100"
  }), /NETWORK_DISABLED/);
  throws(() => priceOperation(initialCatalog.testnet, {
    services: ["receipt", "receipt"], plan: "commercial"
  }), /INVALID_SERVICES/);
  throws(() => priceOperation(initialCatalog.testnet, {
    services: ["gateway"], plan: "commercial", baseRaw: "1e18"
  }), /INVALID_BASE/);
  throws(() => priceOperation(initialCatalog.testnet, {
    services: ["receipt", "conformance"], plan: "commercial"
  }), /STANDALONE_SERVICES_REQUIRE_SEPARATE_QUOTES/);
});

test("quotes, consent, tenant boundaries and simulation transitions survive reopening", () => {
  const dir = mkdtempSync(join(tmpdir(), "commercial-ledger-"));
  const path = join(dir, "ledger.db");
  let now = 1000;
  let ledger = new CommercialLedger(path, initialCatalog.testnet, () => now);
  try {
    const request = { services: ["router", "gateway"] as const, plan: "commercial" as const, baseRaw: "10000" };
    const q = ledger.quote("tenant-a", "unique-client-request", request);
    equal(q.state, "QUOTED");
    equal(q.feeRaw, "50");
    equal(ledger.quote("tenant-a", "unique-client-request", { ...request, services: ["gateway", "router"] }).id, q.id);
    throws(() => ledger.quote("tenant-a", "unique-client-request", { ...request, baseRaw: "1" }), /IDEMPOTENCY_CONFLICT/);
    throws(() => ledger.accept("tenant-b", q.id, q.termsDigest), /QUOTE_NOT_FOUND/);
    throws(() => ledger.accept("tenant-a", q.id, "other-digest"), /TERMS_MISMATCH/);
    equal(ledger.accept("tenant-a", q.id, q.termsDigest).state, "AUTHORIZED");
    ledger.close();
    ledger = new CommercialLedger(path, initialCatalog.testnet, () => now);
    equal(ledger.accept("tenant-a", q.id, q.termsDigest).state, "AUTHORIZED");
    throws(() => ledger.recordSimulation("tenant-a", q.id, "SETTLED"), /INVALID_TRANSITION/);
    for (const state of ["PAYMENT_PENDING", "PAYMENT_CONFIRMED", "SERVICE_EXECUTED", "SETTLED"] as const) {
      equal(ledger.recordSimulation("tenant-a", q.id, state).state, state);
      equal(ledger.recordSimulation("tenant-a", q.id, state).state, state);
    }
    equal(ledger.get("tenant-a", q.id).mode, "simulation");
    equal(ledger.get("tenant-a", q.id).realRevenueRaw, "0");

    const expiring = ledger.quote("tenant-a", "expiring-client-request", request);
    now = expiring.expiresAtMs;
    throws(() => ledger.accept("tenant-a", expiring.id, expiring.termsDigest), /QUOTE_EXPIRED/);
    equal(ledger.get("tenant-a", expiring.id).state, "EXPIRED");
  } finally {
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("operators can change or suspend simulated rates without enabling economic rails", () => {
  const catalog = configureTestnetCatalog({
    version: "testnet-20261204.2", quoteTtlMs: 9000,
    tariffs: { gateway: { bps: 75, enabled: true }, receipt: { raw: "100", unit: 1, enabled: false } }
  });
  equal(catalog.quoteTtlMs, 9000);
  equal(priceOperation(catalog, { services: ["gateway", "router"], plan: "commercial", baseRaw: "10000" }).feeRaw, "75");
  equal(priceOperation(catalog, { services: ["receipt"], plan: "commercial" }).mode, "free");
  equal(priceOperation(catalog, { services: ["gateway"], plan: "free", baseRaw: "10000" }).feeRaw, "0");
  throws(() => configureTestnetCatalog({ version: "testnet-2", enabled: false }), /INVALID_CATALOG/);
  throws(() => configureTestnetCatalog({ version: "testnet-2", tariffs: { gateway: { bps: 0.5, enabled: true } } }), /INVALID_CATALOG/);
  throws(() => configureTestnetCatalog({ version: "testnet-2", tariffs: { gateway: { bps: 50, enabled: true }, router: { bps: 5, enabled: true } } }), /COMBINED_RATE_MISMATCH/);
});
