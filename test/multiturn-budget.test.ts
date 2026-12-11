import assert from "node:assert/strict";
import test from "node:test";
import { estimateMultiturnBudget } from "../src/flop-multiturn.js";

const pricing = { arch:{nLayer:2n,dModel:64n,nHeads:2n,nKvHeads:1n,dHead:32n,dFfn:256n,nVocab:2048n,
  nExperts:1n,nActiveExperts:1n,gatedMlp:true,tiedEmbeddings:true},capGflopsPerSec:100n,flopPerGn:"0.0001",
  blockTimeMs:2000n,basePerTurnRaw:10n,maxSettlementTurns:3,maxDurationBlocks:120n,minEscrowRaw:100_000_000_000_000_000n };
const steps = [{newInputTokens:4,outputCapTokens:2},{newInputTokens:5,outputCapTokens:3},{newInputTokens:7,outputCapTokens:4}];
const conf = {pricing,steps,maxContextTokens:100,openingFeeRaw:7n,budgetRaw:110_000_000_000_000_000n};

test("metering counts resubmitted context and compares funded exposure with fees for the same task", () => {
  const plan = estimateMultiturnBudget(conf);
  assert.deepEqual(plan.turns.map(turn=>turn.contextTokens),[4,11,21]);
  assert.deepEqual(plan.turns.map(turn=>turn.outputCapTokens),[2,3,4]);
  assert.match(plan.worstCaseGnRaw, /^\d+$/);
  assert.equal(plan.singleChannel?.networkFeesRaw,"7");
  assert.equal(plan.singleChannel?.fitsBudget,true);
  assert.equal(plan.oneChannelPerTurn?.networkFeesRaw,"21");
  assert.equal(plan.oneChannelPerTurn?.fitsBudget,false);
});

test("unfit signed limits and insufficient full context never become a one-channel plan", () => {
  assert.equal(estimateMultiturnBudget({...conf,pricing:{...pricing,maxSettlementTurns:2}}).singleChannel,null);
  assert.throws(()=>estimateMultiturnBudget({...conf,maxContextTokens:24}),/MULTITURN_CONTEXT_LIMIT/);
});
