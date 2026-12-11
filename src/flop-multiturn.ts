import { createHash } from "node:crypto";
import { computeChannel, getFlopNetworkProfile } from "@flop-labs/sdk";
import { decodeAddress } from "@polkadot/util-crypto";

type Envelope = computeChannel.ChatTurnEnvelope;
type SessionConfig = computeChannel.LongSessionConfig;
type Task = { id: string; model: string; turns: readonly string[]; maxOutputTokens: number };
type VerifiedTurn = { channelId: string; text: string; gn: bigint; replayed: boolean };
type BudgetPricing = Omit<Parameters<typeof computeChannel.estimateSession>[0], "turns">;

export interface MultiturnBudgetInput {
  pricing: BudgetPricing;
  /** New input and template overhead from the pinned tokenizer. Earlier replies are added here. */
  steps: readonly {newInputTokens:number; outputCapTokens:number}[];
  maxContextTokens: number;
  openingFeeRaw: bigint;
  budgetRaw: bigint;
}

/** Quote one channel and one channel per turn for the same full conversation. */
export function estimateMultiturnBudget(input: MultiturnBudgetInput) {
  const {pricing,steps,maxContextTokens,openingFeeRaw,budgetRaw} = input;
  if (steps.length<2 || !Number.isSafeInteger(maxContextTokens) || maxContextTokens<1 || openingFeeRaw<0n || budgetRaw<=0n)
    throw Error("INVALID_MULTITURN_BUDGET");
  let context=0;
  const turns = steps.map(({newInputTokens,outputCapTokens}) => {
    if (!Number.isSafeInteger(newInputTokens) || newInputTokens<1 || !Number.isSafeInteger(outputCapTokens) || outputCapTokens<1)
      throw Error("INVALID_MULTITURN_TOKENS");
    const contextTokens=context+newInputTokens;
    context=contextTokens+outputCapTokens;
    if (!Number.isSafeInteger(context) || context>maxContextTokens) throw Error("MULTITURN_CONTEXT_LIMIT");
    const prediction=computeChannel.predictResponseLength({promptTokens:contextTokens,maxTokens:outputCapTokens});
    return {contextTokens,outputCapTokens,predictedOutputTokens:prediction.p90};
  });
  const work=turns.map(t=>({contextTokens:BigInt(t.contextTokens),generatedTokens:BigInt(t.outputCapTokens)}));
  const session=computeChannel.estimateSession({...pricing,turns:work});
  const separate=computeChannel.estimateSession({...pricing,turns:work,maxSettlementTurns:1});
  const cost = (estimate:typeof session) => {
    const fees=openingFeeRaw*BigInt(estimate.channels.length);
    const total=estimate.escrowRaw+fees;
    return {channels:estimate.channels.length,meteredComputeRaw:String(estimate.costRaw),
      baseTariffRaw:String(pricing.basePerTurnRaw*BigInt(turns.length)),escrowRaw:String(estimate.escrowRaw),
      networkFeesRaw:String(fees),maximumDebitRaw:String(total),minSettlementBlocks:String(estimate.minBlocks),fitsBudget:total<=budgetRaw};
  };
  return {state:"ESTIMATE_ONLY" as const, turns,worstCaseGnRaw:String(session.totalGn),
    singleChannel:session.channels.length===1?cost(session):null,oneChannelPerTurn:cost(separate)};
}

export interface MultiturnPort {
  turn(envelope: Envelope, requestId: string): Promise<VerifiedTurn>;
  close(): Promise<void>;
}

function validateTask(task: Task) {
  if (!/^[a-zA-Z0-9_-]{1,96}$/.test(task.id) || !task.model.trim() || task.turns.length < 2 ||
      task.turns.some(turn => !turn.trim()) || !Number.isSafeInteger(task.maxOutputTokens) || task.maxOutputTokens < 1) {
    throw Error("INVALID_MULTITURN_TASK");
  }
}

/** Drives one SDK session. A paid settlement still needs an independently verified chain event. */
export async function runSingleChannelTurns(task: Task, session: MultiturnPort) {
  const messages: Envelope["messages"] = [];
  const outputs: VerifiedTurn[] = [];
  let channelId: string | undefined;
  try {
    validateTask(task);
    for (const [index, text] of task.turns.entries()) {
      messages.push({role:"user", content:text});
      const turn = await session.turn({version:computeChannel.STRUCTURED_CHAT_TURN_VERSION, model:task.model,
        messages:[...messages], max_tokens:task.maxOutputTokens}, task.id + ":" + index);
      if (!/^0x[0-9a-f]{64}$/.test(turn.channelId) || (channelId && channelId !== turn.channelId))
        throw Error("CHANNEL_CHANGED");
      if (!turn.text.trim() || turn.gn < 0n) throw Error("TURN_EVIDENCE_INVALID");
      channelId = turn.channelId;
      outputs.push(turn);
      messages.push({role:"assistant", content:turn.text});
    }
  } catch (error) {
    await session.close().catch(() => {});
    throw error;
  }
  await session.close();
  return {taskId:task.id, channelId, outputs, verifiedGn:outputs.reduce((sum, turn) => sum + turn.gn, 0n),
    settlement:"PENDING_INDEPENDENT_FINALITY" as const};
}

/**
 * Host integration for an already authorized vault submitter and a protected SDK spend journal dedicated to this task.
 * One profiled offer opening is allowed. The host's signer still owns the exact call and fee checks.
 */
export async function runApprovedMultiturn(task: Task, config: SessionConfig) {
  validateTask(task);
  const payer = config.submitter.payer;
  const owner = Buffer.from(decodeAddress(payer));
  const requireSpend = config.beforeSpend;
  const openingEscrow = config.minChannelPlanck;
  if (config.journal.genesis !== getFlopNetworkProfile("testnet").expectedGenesisHash ||
      !owner.equals(Buffer.from(decodeAddress(config.journal.owner))) ||
      owner.equals(Buffer.from(decodeAddress(config.miner))) || config.submitter.waitsForFinality !== true ||
      !requireSpend || config.expectedOfferEnclaveKey?.length !== 32 || !config.indexerUrl ||
      task.model !== config.modelIdentity.requestedSlug || config.maxTurns < task.turns.length ||
      !openingEscrow || openingEscrow <= 0n || openingEscrow > config.maxChannelPlanck ||
      config.maxChannelPlanck > config.budgetPlanck) throw Error("MULTITURN_AUTHORIZATION_UNVERIFIED");
  const boundId = createHash("sha256").update(JSON.stringify([task.id,task.model,task.turns,task.maxOutputTokens])).digest("hex");
  let prepared = false;
  const sdk = await computeChannel.LongSession.open({...config,
    async beforeSpend(kind) {
      const {channels, requests} = config.journal.state();
      if (kind !== "open" || prepared || channels.length > 0 ||
          Object.keys(requests).some(id => id.startsWith(boundId + ":"))) throw Error("MULTITURN_RECOVERY_REQUIRED");
      await requireSpend(kind);
    },
    submitter:{
      payer, waitsForFinality:true,
      async submit() { throw Error("UNJOURNALED_MULTITURN_SUBMISSION"); },
      async prepare(pallet, method, args) {
        const opening = config.journal.state().channels.filter(channel => channel.state === "opening");
        if (prepared || opening.length !== 1 || opening[0]!.maxTurns < task.turns.length ||
            pallet !== "computeChannel" || method !== "openChannelWithProfiledOffer") throw Error("SINGLE_PROFILED_OFFER_REQUIRED");
        if (computeChannel.computeChannelSpend(pallet, method, args) !== openingEscrow)
          throw Error("MULTITURN_ESCROW_OUTSIDE_SCOPE");
        prepared = true;
        return config.submitter.prepare(pallet, method, args);
      },
    },
  });
  const decode = (receipt: computeChannel.TurnReceipt) =>
    new TextDecoder("utf-8",{fatal:true}).decode(computeChannel.decodeTextTurnOutput(receipt.output));
  const result = await runSingleChannelTurns({...task,id:boundId}, {
    async turn(envelope, requestId) {
      const row = await sdk.turn(envelope,{requestId,acceptReceipt:receipt => {
        if (!decode(receipt).trim()) throw Error("TURN_OUTPUT_EMPTY");
      }});
      return {channelId:row.channelId,text:decode(row.receipt),gn:row.receipt.gN,replayed:row.replayed};
    },
    async close() { await sdk.close(); },
  });
  return {...result,taskId:task.id,miner:config.miner,model:task.model};
}
