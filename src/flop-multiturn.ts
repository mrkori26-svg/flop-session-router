import { createHash } from "node:crypto";
import { computeChannel, getFlopNetworkProfile } from "@flop-labs/sdk";
import { decodeAddress } from "@polkadot/util-crypto";

type Envelope = computeChannel.ChatTurnEnvelope;
type SessionConfig = computeChannel.LongSessionConfig;
type Task = { id: string; model: string; turns: readonly string[]; maxOutputTokens: number };
type VerifiedTurn = { channelId: string; text: string; gn: bigint; replayed: boolean };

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
