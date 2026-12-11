export const TESTNET_MARKET_GENESIS = "0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800";
const hashPattern = /^0x[0-9a-f]{64}$/;
const amountPattern = /^(0|[1-9][0-9]{0,38})$/;
const maxU32 = 0xffff_ffff;
const feeBps = 1;

type SessionBudget = { turns: number; maxBlocks: number; worstCaseGnRaw: string };
type SessionQuote = { turns: number; worstCaseGnRaw: string; earliestSettlementBlocks: string; tariffRaw: string };
export interface MarketQuery { modelHash: string; precision: number; maxTotalRaw?: string; session?: SessionBudget; }
export interface MarketOffer {
  miner: string; modelHash: string; precision: number; nonce: string; expiry: string; minEscrow: string;
  minerSignature: string;
  maxTurns?: number; maxDurationBlocks?: string;
}
export interface MarketSnapshot { height: number; hash: string; offers: MarketOffer[]; checked: number; }
export interface MarketPrice {
  offer: MarketOffer; endpoint: string; escrowRaw: string; networkFeeRaw: string; observedHash: string;
  session?: SessionQuote;
}
export interface MarketSource {
  list(query: MarketQuery, scope?: "discovery" | "quote"): Promise<MarketSnapshot>;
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
    session:{type:"object",additionalProperties:false,required:["turns","maxBlocks","worstCaseGnRaw"],
      properties:{turns:{type:"integer",minimum:2,maximum:maxU32},maxBlocks:{type:"integer",minimum:1,maximum:maxU32},
        worstCaseGnRaw:{type:"string",pattern:"^[1-9][0-9]{0,38}$",description:"Upper bound for total metered Gn, including the full context of every turn."}}},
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
  const s = q.session;
  if (s !== undefined && (!s || typeof s !== "object" || Array.isArray(s) ||
      Object.keys(s).some(key => !Object.hasOwn(marketQuerySchema.properties.session.properties, key)) ||
      !Number.isInteger(s.turns) || s.turns < 2 || s.turns > maxU32 ||
      !Number.isSafeInteger(s.maxBlocks) || s.maxBlocks < 1 || s.maxBlocks > maxU32 ||
      typeof s.worstCaseGnRaw !== "string" || !amountPattern.test(s.worstCaseGnRaw) || s.worstCaseGnRaw === "0")) {
    throw Error("INVALID_MARKET_QUERY");
  }
  return q;
}

export function createMarketplace(source: MarketSource) {
  async function list(query: MarketQuery, scope: "discovery" | "quote") {
    const snapshot = await source.list(query, scope);
    if (!Number.isSafeInteger(snapshot.height) || snapshot.height < 1 || !hashPattern.test(snapshot.hash)) {
      throw Error("FINALIZED_SNAPSHOT_UNAVAILABLE");
    }
    const offers = snapshot.offers.filter(offer => offer.modelHash === query.modelHash && offer.precision === query.precision &&
      amountPattern.test(offer.minEscrow) && amountPattern.test(offer.expiry) &&
      BigInt(offer.expiry) > BigInt(snapshot.height) + 20n &&
      (!query.session || (Number.isSafeInteger(offer.maxTurns) && offer.maxTurns! >= query.session.turns &&
        typeof offer.maxDurationBlocks === "string" && amountPattern.test(offer.maxDurationBlocks) &&
        BigInt(offer.maxDurationBlocks) > 0n && BigInt(offer.maxDurationBlocks) <= BigInt(query.session.maxBlocks))));
    return {...snapshot, offers};
  }
  const network = "testnet";
  const genesis = TESTNET_MARKET_GENESIS;
  return {
    async list(input: unknown) {
      const snapshot = await list(parseQuery(input, false), "discovery");
      return {network, genesis, status:snapshot.offers.length ? "SIGNED_OFFERS" : "NO_SIGNED_OFFERS", ...snapshot};
    },
    async quote(input: unknown) {
      const query = parseQuery(input, true), snapshot = await list(query, "quote");
      const budget = BigInt(query.maxTotalRaw!);
      const quotes = snapshot.offers.length ? await source.price(query, snapshot) : [];
      const priced = quotes.flatMap(q => {
        if (q.observedHash !== snapshot.hash || !snapshot.offers.includes(q.offer) ||
            !amountPattern.test(q.escrowRaw) || !amountPattern.test(q.networkFeeRaw)) return [];
        const escrow = BigInt(q.escrowRaw), networkFee = BigInt(q.networkFeeRaw);
        if (escrow < BigInt(q.offer.minEscrow) || networkFee <= 0n) return [];
        if (query.session && (!q.session || q.session.turns !== query.session.turns ||
            q.session.worstCaseGnRaw !== query.session.worstCaseGnRaw ||
            !amountPattern.test(q.session.earliestSettlementBlocks) || !amountPattern.test(q.session.tariffRaw) ||
            BigInt(q.session.tariffRaw) > escrow || BigInt(q.session.earliestSettlementBlocks) < 1n ||
            BigInt(q.session.earliestSettlementBlocks) > BigInt(q.offer.maxDurationBlocks!))) return [];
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
