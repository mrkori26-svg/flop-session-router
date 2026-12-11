import { FlopClient } from "@flop-labs/client";
import { FLOP_NETWORK_PROFILES, SUPPORTED_SPEC_VERSIONS } from "@flop-labs/sdk";

export const TESTNET_OPENING = Object.freeze({
  rpc: "wss://testnet.flop.network/",
  genesis: "0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800",
  source: "https://ask.flop.finance/networks/testnet",
});

/** Verify the binding of the supervisor's retained read-only observation, using Unix seconds. */
export function assessTestnetChain(value: unknown, now = Math.floor(Date.now()/1000)) {
  const unverified = { readStatus: "UNVERIFIED" as const, sdkCompatible: false, economicOperationsEnabled: false as const };
  if (!value || typeof value !== "object" || Array.isArray(value)) return unverified;
  const observation = value as Record<string, unknown>;
  const { rpc, genesis, finalizedHead, height, checked, specVersion } = observation;
  if ((rpc !== TESTNET_OPENING.rpc && rpc !== "https://testnet.flop.network/") || genesis !== TESTNET_OPENING.genesis ||
      typeof finalizedHead !== "string" || !/^0x[0-9a-f]{64}$/.test(finalizedHead) || finalizedHead === genesis ||
      typeof height !== "number" || !Number.isSafeInteger(height) || height <= 0 ||
      typeof checked !== "number" || !Number.isSafeInteger(checked) || checked > now || now - checked > 900 ||
      typeof specVersion !== "number" || !Number.isSafeInteger(specVersion) || specVersion <= 0) return unverified;
  return { readStatus: "OBSERVED_FINALIZED" as const, genesis, finalizedHead, height, checked, specVersion,
    sdkCompatible: checkOfficialRuntimeVersion(specVersion).compatible, economicOperationsEnabled: false as const };
}

/** Authoritative published SDK versions, not a guessed interval or local eligibility rule. */
export function checkOfficialRuntimeVersion(specVersion: unknown) {
  const qualified = [...SUPPORTED_SPEC_VERSIONS];
  return { compatible: typeof specVersion === "number" && Number.isInteger(specVersion) && qualified.includes(specVersion),
    qualifiedSpecVersions: qualified, source: "@flop-labs/sdk@0.17.1" };
}

export interface FlopPublicCatalogOptions {
  fetch?: typeof globalThis.fetch;
  baseURL?: string;
  /** Requested network. A Devnet gateway must never silently satisfy Testnet discovery. */
  network?: "devnet" | "testnet";
}

/**
 * Read-only public gateway discovery. Gateway model offers and prices are
 * observations, NOT authenticated miner offers or economic authorizations.
 * Never returns MinerCandidate or enables FlopRuntimeAdapter buyerTransport.
 */
export class FlopPublicCatalog {
  private readonly client: FlopClient;
  constructor(options: FlopPublicCatalogOptions = {}) {
    // No official Testnet-specific consumer gateway or settlement attestation has
    // been verified. The default FlopClient endpoint must not be used for Testnet.
    if (options.network === "testnet") throw new Error("TESTNET_GATEWAY_IDENTITY_UNVERIFIED");
    this.client = new FlopClient(options);
  }
  async list(signal?: AbortSignal) {
    const result = await this.client.listModels({ signal });
    return {
      source: "@flop-labs/client@0.3.0",
      verified: "GATEWAY_CONTRACT_ONLY" as const,
      economicEligibility: "UNVERIFIED" as const,
      models: result.data.map(model => {
        const extension = (model["x-flop"] ?? {}) as Record<string, unknown>;
        return {
          id: model.id,
          name: model.name,
          modelHash: typeof extension.model_hash === "string" ? extension.model_hash : undefined,
          nominalPriceSourceCount: Array.isArray(extension.price_sources) ? extension.price_sources.length : 0,
        };
      }),
      totalCount: result.total_count,
    };
  }
  async getModel(modelId: string, signal?: AbortSignal) {
    const detail = await this.client.getModel(modelId, { signal });
    return { source: "@flop-labs/client@0.3.0", verified: "GATEWAY_CONTRACT_ONLY" as const,
      economicEligibility: "UNVERIFIED" as const, detail: detail.data };
  }
}

/** Report the official profile while the read-only discovery path keeps spending disabled. */
export function officialNetworkReadiness(network: "devnet" | "testnet") {
  const profile = FLOP_NETWORK_PROFILES[network];
  return { network, status: profile.status, rpc: profile.rpc, gateway: profile.gateway,
    economicOperationsEnabled: false, sdkQualifiedRuntimeSpecVersions: [...SUPPORTED_SPEC_VERSIONS] };
}
