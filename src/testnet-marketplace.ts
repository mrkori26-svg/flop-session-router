export const TESTNET_MARKET_GENESIS = "0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800";
const hashPattern = /^0x[0-9a-f]{64}$/;
const amountPattern = /^(0|[1-9][0-9]{0,38})$/;
const feeBps = 1;

export interface MarketQuery { modelHash: string; precision: number; maxTotalRaw?: string; }
export interface MarketOffer {
  miner: string; modelHash: string; precision: number; nonce: string; expiry: string; minEscrow: string;
  minerSignature: string;
}
export interface MarketSnapshot { height: number; hash: string; offers: MarketOffer[]; checked: number; }
export interface MarketPrice {
  offer: MarketOffer; endpoint: string; escrowRaw: string; networkFeeRaw: string; observedHash: string;
}
export interface MarketSource {
  list(query: MarketQuery): Promise<MarketSnapshot>;
  price(query: MarketQuery, snapshot: MarketSnapshot): Promise<MarketPrice[]>;
}

export function feePreview(value: bigint) {
  if (value < 0n) throw new RangeError("INVALID_ESCROW");
  const fee = value * BigInt(feeBps) / 10000n;
  return {schedule:"testnet-preview-v1", collection:"disabled", buyerBps:feeBps, minerBps:feeBps, validatorBps:0,
    buyerRaw:String(fee), minerRaw:String(fee), validatorRaw:"0", totalRaw:String(2n * fee)};
}

export const marketQuerySchema = {
  type:"object", additionalProperties:false, required:["modelHash","precision"],
  properties:{
    modelHash:{type:"string",pattern:hashPattern.source},
    precision:{type:"integer",minimum:0,maximum:5},
    maxTotalRaw:{type:"string",pattern:"^[1-9][0-9]{0,38}$",description:"Buyer budget including estimated fees in 10^-18 FLOP."},
  },
};

function parseQuery(value: unknown, needsBudget: boolean): MarketQuery {
  const q = value as MarketQuery;
  if (!q || typeof q !== "object" || Array.isArray(q) ||
      Object.keys(q).some(key => !Object.hasOwn(marketQuerySchema.properties,key)) ||
      typeof q.modelHash !== "string" || !hashPattern.test(q.modelHash) ||
      !Number.isInteger(q.precision) || q.precision < 0 || q.precision > 5 ||
      ((needsBudget || q.maxTotalRaw !== undefined) &&
       (typeof q.maxTotalRaw !== "string" || !amountPattern.test(q.maxTotalRaw) || q.maxTotalRaw === "0"))) {
    throw Error("INVALID_MARKET_QUERY");
  }
  return q;
}

export function createMarketplace(source: MarketSource) {
  async function list(query: MarketQuery) {
    const snapshot = await source.list(query);
    if (!Number.isSafeInteger(snapshot.height) || snapshot.height < 1 || !hashPattern.test(snapshot.hash)) {
      throw Error("FINALIZED_SNAPSHOT_UNAVAILABLE");
    }
    const offers = snapshot.offers.filter(offer => offer.modelHash === query.modelHash && offer.precision === query.precision &&
      amountPattern.test(offer.minEscrow) && amountPattern.test(offer.expiry) &&
      BigInt(offer.expiry) > BigInt(snapshot.height) + 20n);
    return {...snapshot, offers};
  }
  const network = "testnet";
  const genesis = TESTNET_MARKET_GENESIS;
  return {
    async list(input: unknown) {
      const snapshot = await list(parseQuery(input, false));
      return {network, genesis, status:snapshot.offers.length ? "SIGNED_OFFERS" : "NO_SIGNED_OFFERS", ...snapshot};
    },
    async quote(input: unknown) {
      const query = parseQuery(input, true), snapshot = await list(query);
      const budget = BigInt(query.maxTotalRaw!);
      const quotes = snapshot.offers.length ? await source.price(query, snapshot) : [];
      const priced = quotes.flatMap(q => {
        if (q.observedHash !== snapshot.hash || !snapshot.offers.includes(q.offer) ||
            !amountPattern.test(q.escrowRaw) || !amountPattern.test(q.networkFeeRaw)) return [];
        const escrow = BigInt(q.escrowRaw), networkFee = BigInt(q.networkFeeRaw);
        if (escrow < BigInt(q.offer.minEscrow) || networkFee <= 0n) return [];
        const routerFeePreview = feePreview(escrow);
        const total = escrow + networkFee + BigInt(routerFeePreview.buyerRaw);
        return total <= budget ? [{...q, routerFeePreview, buyerTotalPreviewRaw:String(total),
          minerNetBeforeProtocolFeesPreviewRaw:String(escrow - BigInt(routerFeePreview.minerRaw))}] : [];
      });
      priced.sort((a, b) => {
        const cost = BigInt(a.buyerTotalPreviewRaw) - BigInt(b.buyerTotalPreviewRaw);
        return cost < 0n ? -1 : cost > 0n ? 1 : a.offer.minerSignature.localeCompare(b.offer.minerSignature);
      });
      return {network, genesis, status:priced.length ? "QUOTE_PREVIEW" : "NO_VERIFIED_OFFER",
        checked:snapshot.checked, signedOffers:snapshot.offers.length,
        reason:priced.length ? null : snapshot.offers.length ? "NO_SIGNED_OFFER_PASSED_PREFLIGHT_AND_BUDGET" : "NO_CURRENT_SIGNED_OFFERS",
        finalizedBlock:snapshot.height, finalizedHash:snapshot.hash, selected:priced[0] ?? null};
    },
  };
}
export type Marketplace = ReturnType<typeof createMarketplace>;
