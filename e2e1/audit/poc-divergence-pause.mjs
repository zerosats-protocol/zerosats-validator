// PoC: 2 attacker stakes vs 3 honest stakes force DIVERGED -> divergencePausesTrading() === true.
import assert from "node:assert/strict";
import { adjudicateDigestHeight, divergencePausesTrading } from "../../packages/zsat-core/src/state/digest-consensus.mjs";
const H = 1000, honestRoot = "11".repeat(32), junk = "ee".repeat(32);
const stakes = new Map();
const digests = [];
const add = (id, root) => {
  const stakeTxid = id.repeat(64).slice(0, 64);
  stakes.set(stakeTxid, { stakeTxid, stakedAtHeight: 10, unstakeRequestedHeight: null, digests: [] });
  digests.push({ stakeTxid, height: H, stateRoot: root });
};
["a", "b", "c"].forEach((id) => add(id, honestRoot)); // 3 honest nodes
["d", "e"].forEach((id) => add(id, junk));             // 2 attacker stakes, garbage roots
const nodeLedger = { stakes, digests, deviantStakeTxids: [] };
const record = adjudicateDigestHeight(nodeLedger, H);
console.log(record.status, "activeStakes:", record.activeStakeCount, "pause:", divergencePausesTrading(record));
assert.equal(divergencePausesTrading(record), true);
// And with 2 honest + 4 attacker stakes the honest nodes are labelled DEVIANT:
const s2 = new Map(), d2 = [];
const nl2 = { stakes: s2, digests: d2, deviantStakeTxids: [] };
const add2 = (id, root) => { const t = id.repeat(64).slice(0, 64); s2.set(t, { stakeTxid: t, stakedAtHeight: 10, unstakeRequestedHeight: null, digests: [] }); d2.push({ stakeTxid: t, height: H, stateRoot: root }); };
["a", "b"].forEach((id) => add2(id, honestRoot)); ["c", "d", "e", "f"].forEach((id) => add2(id, junk));
const r2 = adjudicateDigestHeight(nl2, H);
console.log(r2.status, "majorityRoot is junk:", r2.majorityRoot === junk, "deviant honest:", r2.deviantStakeTxids.length);
