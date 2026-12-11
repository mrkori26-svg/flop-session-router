import assert from "node:assert/strict";
import { test } from "node:test";
import { runSingleChannelTurns, type MultiturnPort } from "../src/flop-multiturn.js";

const channel = "0x" + "1".repeat(64);
const task = { id:"compare-codecs", model:"example-model", turns:["Compare A and B", "Show a counterexample", "Summarize the result"],
  maxOutputTokens:64 };

test("three turns reuse one channel and resend the conversation context", async () => {
  const requests: string[] = [];
  let closes = 0;
  const port: MultiturnPort = {
    async turn(envelope, requestId) {
      requests.push(requestId);
      assert.equal(envelope.messages.length, requests.length * 2 - 1);
      if (requests.length > 1) assert.equal(envelope.messages.at(-2)?.content, "answer");
      return {channelId:channel,text:"answer",gn:3n,replayed:false};
    },
    async close() { closes++; },
  };
  const result = await runSingleChannelTurns(task, port);
  assert.deepEqual(requests, ["compare-codecs:0","compare-codecs:1","compare-codecs:2"]);
  assert.equal(result.channelId, channel);
  assert.equal(result.verifiedGn, 9n);
  assert.equal(result.settlement, "PENDING_INDEPENDENT_FINALITY");
  assert.equal(closes, 1);
});

test("a changed channel stops the task and still releases the SDK session", async () => {
  let turns = 0, closes = 0;
  await assert.rejects(runSingleChannelTurns(task, {
    async turn() { return {channelId:++turns === 1 ? channel : "0x"+"2".repeat(64),text:"answer",gn:3n,replayed:false}; },
    async close() { closes++; },
  }), /CHANNEL_CHANGED/);
  assert.equal(turns, 2);
  assert.equal(closes, 1);
});
