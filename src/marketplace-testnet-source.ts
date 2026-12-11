import {randomBytes} from "node:crypto";
import {lookup} from "node:dns/promises";
import {request} from "node:https";
import {BlockList} from "node:net";
import {computeChannel, connectFlopApi} from "@flop-labs/sdk";
import {decodeAddress, encodeAddress} from "@polkadot/util-crypto";
import {TESTNET_MARKET_GENESIS, type MarketOffer, type MarketPrice, type MarketSource} from "./testnet-marketplace.js";

const genesis = Buffer.from(TESTNET_MARKET_GENESIS.slice(2),"hex");
const estimateAccount = encodeAddress(Buffer.alloc(32));
const hash = /^0x[0-9a-f]{64}$/i, signature = /^0x[0-9a-f]{128}$/i;
const uint = /^(0|[1-9][0-9]{0,38})$/;
const catalog = "https://mailbox.testnet.flop.network/api/session-offers";
const precisions = ["F32","F16","BF16","INT8","INT4","Mixed"] as const;
const maxRows = 100;
const privateRanges = new BlockList();
for (const [network,prefix] of [
  ["0.0.0.0",8],["10.0.0.0",8],["100.64.0.0",10],["127.0.0.0",8],["169.254.0.0",16],
  ["172.16.0.0",12],["192.0.0.0",24],["192.0.2.0",24],["192.168.0.0",16],
  ["198.18.0.0",15],["198.51.100.0",24],["203.0.113.0",24],["224.0.0.0",4],["240.0.0.0",4],
] as const) privateRanges.addSubnet(network,prefix);
type Api = Awaited<ReturnType<typeof connectFlopApi>>;
type Offer = computeChannel.SessionOffer;
type ListedOffer = MarketOffer & {signedTerms: Record<string, unknown>};
type Admission = {
  verifyMinerEndpointAd(ad: unknown, genesisHash: Uint8Array): {endpoint: string; account: Uint8Array; enclaveKey: Uint8Array;
    modelIdentityHash: Uint8Array; issuedAtMs: number} | undefined;
  fetchSessionInfoProof(endpoint: string, challenge: Uint8Array, fetchImpl: typeof fetch, version: 2): Promise<unknown>;
  verifySessionInfoProof(proof: unknown, expected: {challenge: Uint8Array; genesisHash: Uint8Array; account: Uint8Array;
    enclaveKey: Uint8Array; modelIdentityHash: Uint8Array}): unknown;
  modelIdentityHash(model: object): Uint8Array;
};

const bytes = (str: string) => Buffer.from(str.slice(2),"hex");
const equals = (a: Uint8Array, b: Uint8Array) => Buffer.from(a).equals(b);
const positiveNumber = (n: unknown) => Number.isSafeInteger(n) && (n as number) > 0;

function loadOrigins() {
  const raw: unknown = JSON.parse(process.env.MARKET_MINER_ORIGINS ?? "{}");
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw Error("INVALID_MINER_ORIGINS");
  return new Map(Object.entries(raw).map(([miner, origin]) => {
    const endpoint = new URL(origin);
    if (decodeAddress(miner).length !== 32 || endpoint.protocol !== "https:" || endpoint.origin !== origin) {
      throw Error("INVALID_MINER_ORIGINS");
    }
    return [miner, origin as string];
  }));
}

async function boundedFetch(input: Parameters<typeof fetch>[0], options?: RequestInit) {
  const signal = AbortSignal.timeout(6000);
  const upstream = await fetch(input,{...options,redirect:"error",
    signal:options?.signal ? AbortSignal.any([options.signal,signal]) : signal});
  if (!upstream.ok || !upstream.body) return upstream;
  const reader = upstream.body.getReader();
  const chunks: Buffer[] = [];
  let len = 0;
  try {
    for (;;) {
      const {value, done} = await reader.read();
      if (done) break;
      len += value.length;
      if (len > 524288) throw Error("MARKET_UPSTREAM_TOO_LARGE");
      chunks.push(Buffer.from(value));
    }
  } catch (e) {
    await reader.cancel().catch(() => {});
    throw e;
  } finally { reader.releaseLock(); }
  return new Response(upstream.status === 204 ? null : Buffer.concat(chunks), {status:upstream.status});
}

/** Bind the HTTPS connection to the same public IP checked during DNS resolution. */
async function minerFetch(input: Parameters<typeof fetch>[0], options?: RequestInit) {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.protocol !== "https:" || url.username || url.password) throw Error("UNSAFE_MINER_ORIGIN");
  let timer: ReturnType<typeof setTimeout> | undefined;
  const addresses = await Promise.race([lookup(url.hostname,{all:true,family:4}),new Promise<never>((_,reject) => {
    timer = setTimeout(() => reject(Error("MINER_DNS_DEADLINE")),3500);
  })]).finally(() => clearTimeout(timer));
  if (!addresses.length || addresses.some(({address}) => privateRanges.check(address))) throw Error("MINER_ORIGIN_NOT_PUBLIC");
  const timeout = AbortSignal.timeout(6000);
  return new Promise<Response>((resolve,reject) => {
    const req = request(url,{
      method:options?.method,headers:Object.fromEntries(new Headers(options?.headers)),
      signal:options?.signal ? AbortSignal.any([options.signal,timeout]) : timeout,
      family:4,agent:false,
      lookup:(_hostname,_options,cb) => cb(null,addresses[0]!.address,4),
    }, res => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data",(chunk: Buffer) => {
        size += chunk.length;
        if (size > 131072) req.destroy(Error("MINER_RESPONSE_TOO_LARGE"));
        else chunks.push(chunk);
      });
      res.on("error",reject);
      res.on("end",() => resolve(new Response(res.statusCode === 200 ? Buffer.concat(chunks) : null,
        {status:res.statusCode && res.statusCode >= 200 ? res.statusCode : 502})));
    });
    req.on("error",reject);
    req.end(typeof options?.body === "string" ? options.body : undefined);
  });
}

function parseOffer(raw: ListedOffer["signedTerms"]): Offer {
  if (raw.feeProfile !== 1 || raw.forward !== undefined || typeof raw.miner !== "string" ||
      typeof raw.modelHash !== "string" || !hash.test(raw.modelHash) ||
      typeof raw.enclaveKey !== "string" || !hash.test(raw.enclaveKey) ||
      !Number.isInteger(raw.precision) || !positiveNumber(raw.maxTurns) ||
      !positiveNumber(raw.reattestEvery) || !Number.isSafeInteger(raw.capacityHint) ||
      !["minEscrow","maxDuration","expiry","nonce"].every(key => typeof raw[key] === "string" && uint.test(raw[key] as string))) {
    throw Error("UNSUPPORTED_SIGNED_TERMS");
  }
  return {feeProfile:1,miner:raw.miner,modelHash:bytes(raw.modelHash),enclaveKey:bytes(raw.enclaveKey),
    precision:Number(raw.precision),minEscrow:BigInt(raw.minEscrow as string),maxTurns:Number(raw.maxTurns),
    maxDuration:BigInt(raw.maxDuration as string),reattestEvery:Number(raw.reattestEvery),capacityHint:Number(raw.capacityHint),
    expiry:BigInt(raw.expiry as string),nonce:BigInt(raw.nonce as string)};
}

async function withApi<T>(read: (api: Api) => Promise<T>): Promise<T> {
  const api = await connectFlopApi("wss://testnet.flop.network/",undefined,
    {expectedGenesisHash:TESTNET_MARKET_GENESIS,timeoutMs:12000});
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([read(api),new Promise<never>((_,reject) => {
      timeout = setTimeout(() => reject(Error("MARKET_RPC_DEADLINE")),14500);
    })]);
  } finally { clearTimeout(timeout); await api.disconnect().catch(() => {}); }
}

async function chainRead(method: string, params: unknown[] = []) {
  const response = await boundedFetch("https://testnet.flop.network/",{
    method:"POST",headers:{"content-type":"application/json"},
    body:JSON.stringify({jsonrpc:"2.0",id:1,method,params}),
  });
  if (!response.ok) throw Error("MARKET_RPC_HTTP_" + response.status);
  const reply = await response.json();
  if (reply.id !== 1 || reply.error || reply.result === undefined) throw Error("MARKET_RPC_INCOMPLETE");
  return reply.result;
}

export function createOfficialMarketSource(): MarketSource {
  const origins = loadOrigins();
  return {
    async list(query, scope) {
      const [chain,head] = await Promise.all([chainRead("chain_getBlockHash",[0]),chainRead("chain_getFinalizedHead")]);
      if (chain !== TESTNET_MARKET_GENESIS || typeof head !== "string" || !hash.test(head)) throw Error("INVALID_TESTNET_HEAD");
      const header = await chainRead("chain_getHeader",[head]);
      if (typeof header?.number !== "string" || !/^0x[0-9a-f]{1,12}$/.test(header.number)) throw Error("INVALID_BLOCK_HEIGHT");
      const height = Number(BigInt(header.number));
      const targets = scope === "quote" && origins.size ? [...origins.keys()] : [undefined];
      const signal = AbortSignal.timeout(8000);
      await computeChannel.ready();
      async function readOffers(miner: string | undefined) {
        const limit = miner ? 16 : maxRows;
        const params = new URLSearchParams({model:query.modelHash,minExpiry:String(height+21),limit:String(limit)});
        if (miner) params.set("miner", miner);
        const res = await boundedFetch(`${catalog}?${params}`, {signal});
        if (!res.ok) throw Error("OFFER_DIRECTORY_UNAVAILABLE");
        const {data} = await res.json();
        if (!Array.isArray(data) || data.length > limit) throw Error("INVALID_OFFER_DIRECTORY");
        const offers = data.flatMap((row: {offer?: ListedOffer["signedTerms"]; minerSignature?:string}): ListedOffer[] => {
          try {
            const raw = row.offer!, signed = row.minerSignature!;
            const o = parseOffer(raw);
            if ((miner && o.miner !== miner) || !signature.test(signed) || raw.modelHash !== query.modelHash || o.precision !== query.precision ||
                o.minEscrow <= 0n || o.maxDuration <= 0n || o.expiry <= BigInt(height)+20n ||
                !computeChannel.verify(decodeAddress(o.miner),computeChannel.sessionOfferMessage(genesis,o),bytes(signed))) return [];
            return [{miner:raw.miner as string,modelHash:query.modelHash,precision:query.precision,nonce:String(o.nonce),
              expiry:String(o.expiry),minEscrow:String(o.minEscrow),maxTurns:o.maxTurns,
              maxDurationBlocks:String(o.maxDuration),minerSignature:signed,signedTerms:raw}];
          } catch { return []; }
        });
        return {offers,checked:data.length};
      }
      const offers: ListedOffer[] = [];
      let checked = 0;
      for (let offset = 0; offset < targets.length; offset += 4) {
        signal.throwIfAborted();
        const batch = await Promise.all(targets.slice(offset, offset+4).map(readOffers));
        for (const page of batch) {
          offers.push(...page.offers);
          checked += page.checked;
        }
      }
      return {height,hash:head,offers,checked};
    },
    async price(query,snapshot) {
      const candidates = (snapshot.offers as ListedOffer[]).filter(o => origins.has(o.miner) &&
        BigInt(o.minEscrow) < BigInt(query.maxTotalRaw!));
      if (!candidates.length) return [];
      const admission = await import(new URL("./miner-admission.js",import.meta.resolve("@flop-labs/sdk")).href) as Admission;
      return withApi(async api => {
        const at = await api.at(snapshot.hash);
        const q = at.query;
        const model = query.modelHash, precision = precisions[query.precision];
        const [registry,root,policies,stamp,price] = await Promise.all([
          q.modelRegistry!.models!(model),q.modelRegistry!.measuredRoots!(model,precision),
          q.modelRegistry!.allowedDecodePolicies!(model),q.timestamp!.now!(),computeChannel.readModelPricePerGn(at,model),
        ]);
        const time = Number(stamp.toString());
        const fresh = () => Date.now() >= time && Date.now()-time <= 60000;
        if (registry.toJSON() === null || root.toJSON() === null || !fresh() ||
            (registry.toJSON() as {status?:string}).status?.toLowerCase() !== "verified") return [];
        const rootHash = String(root.toJSON()), policyList = policies.toJSON();
        if (!Array.isArray(policyList)) return [];
        const allowed = new Set(policyList);
        const base = BigInt(at.consts.computeChannel!.basePerTurn!.toString());
        const maxSettlementTurns = at.consts.computeChannel?.maxSettlementTurns;
        if (query.session && (!maxSettlementTurns || BigInt(maxSettlementTurns.toString()) < BigInt(query.session.turns))) return [];
        async function check(row: ListedOffer): Promise<MarketPrice | null> {
          const endpoint = origins.get(row.miner)!;
          const o = parseOffer(row.signedTerms);
          const account = decodeAddress(row.miner);
          const adResponse = await minerFetch(endpoint + "/.well-known/flop-miner-endpoint.json");
          if (!adResponse.ok) return null;
          const ad = admission.verifyMinerEndpointAd(await adResponse.json(),genesis);
          if (!ad || ad.endpoint !== endpoint || !equals(ad.account,account) || !equals(ad.enclaveKey,o.enclaveKey) ||
              ad.issuedAtMs > Date.now()+5000 || Date.now()-ad.issuedAtMs > 86400000) return null;
          const challenge = randomBytes(32);
          const proof = await admission.fetchSessionInfoProof(endpoint,challenge,minerFetch,2) as {model_identity?:Record<string,unknown>};
          const w = proof.model_identity;
          if (!w || w.model_hash !== model || w.measured_root !== rootHash ||
              typeof w.decode_policy_hash !== "string" || !hash.test(w.decode_policy_hash) ||
              !allowed.has(w.decode_policy_hash) || w.precision !== o.precision) return null;
          const measuredRoot = bytes(rootHash), decodePolicyHash = bytes(w.decode_policy_hash);
          const identity = admission.modelIdentityHash({requestedSlug:w.requested_slug,registryModel:w.registry_model,
            registryVersion:w.registry_version,backendModelName:w.backend_model_name,
            modelHash:o.modelHash,measuredRoot,decodePolicyHash,precision:o.precision});
          if (!equals(identity,ad.modelIdentityHash) || !admission.verifySessionInfoProof(proof,{challenge,
              genesisHash:genesis,account,enclaveKey:o.enclaveKey,modelIdentityHash:identity})) return null;
          const [active,used,capacity] = await Promise.all([q.minerStaking!.miners!(row.miner),
            q.computeChannel!.usedOfferNonces!(row.miner,o.nonce),computeChannel.readMinerCapacity(api,row.miner,snapshot.hash)]);
          if (!(active.toJSON() as {isActive?:boolean} | null)?.isActive || used.toJSON() !== null || !capacity?.fits ||
              capacity.block !== BigInt(snapshot.height) || !fresh()) return null;
          let tariff = base + price;
          let session: MarketPrice["session"];
          if (query.session) {
            const {turns, maxBlocks, worstCaseGnRaw} = query.session;
            const work = BigInt(worstCaseGnRaw);
            if (o.maxTurns < turns || o.maxDuration > BigInt(maxBlocks) || capacity.rate <= 0n || capacity.cap <= 0n) return null;
            const rate = capacity.rate < capacity.cap ? capacity.rate : capacity.cap;
            const minBlocks = (work + rate - 1n) / rate;
            if (minBlocks > o.maxDuration) return null;
            tariff = base * BigInt(turns) + price * work;
            session = {turns,worstCaseGnRaw,earliestSettlementBlocks:String(minBlocks),tariffRaw:String(tariff)};
          }
          const escrow = o.minEscrow > tariff ? o.minEscrow : tariff;
          if (escrow >= BigInt(query.maxTotalRaw!)) return null;
          const [method,args] = computeChannel.offerOpenCall({offer:o,minerSignature:bytes(row.minerSignature),
            measuredRoot, decodePolicyHash,agentKey:Buffer.alloc(32,9),escrow,agentSignature:Buffer.alloc(64,17)});
          if (method !== "openChannelWithProfiledOffer" || !api.tx.computeChannel?.[method]) return null;
          const tx = api.tx.computeChannel[method](...args);
          const era = api.registry.createType("ExtrinsicEra",{current:snapshot.height,period:64});
          const fee = await tx.paymentInfo(estimateAccount,{nonce:0,era,blockHash:snapshot.hash,tip:0});
          if (!fresh()) return null;
          return {offer:row,endpoint,escrowRaw:String(escrow),networkFeeRaw:fee.partialFee.toString(),observedHash:snapshot.hash,
            ...(session ? {session} : {})};
        }
        const priced: MarketPrice[] = [];
        for (let offset=0;offset<candidates.length;offset+=4) {
          const outcomes = await Promise.allSettled(candidates.slice(offset,offset+4).map(check));
          for (const result of outcomes) if (result.status === "fulfilled" && result.value) priced.push(result.value);
        }
        return priced;
      });
    },
  };
}
