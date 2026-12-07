import test from "node:test";
import assert from "node:assert/strict";
import { createRelayOwnPayoutCheck } from "../node-api/relay-own-payout.mjs";
import { STATUS_DIGEST_INTERVAL_BLOCKS } from "../../packages/zsat-core/src/params/consensus.mjs";

const stakedPayoutScriptHex = `5120${"1c".repeat(32)}`;
const otherPayoutScriptHex = `5120${"46".repeat(32)}`;
const stakeTxid = "7f".repeat(32);

// The node ledger fields getValidMarketNodes reads, as replay keeps them.
function nodeLedger({ latestDigestHeight, stake = {} }) {
  return {
    stakes: new Map([
      [
        stakeTxid,
        {
          stakeTxid,
          nodePayoutScriptHex: stakedPayoutScriptHex,
          stakedAtHeight: 100,
          unstakeRequestedHeight: null,
          unstakeCompleted: false,
          runningVersion: 1,
          ...stake,
        },
      ],
    ]),
    digests: latestDigestHeight === null ? [] : [{ stakeTxid, height: latestDigestHeight, runningVersion: 1 }],
    deviantStakeTxids: [],
    upgradeRequired: null,
    params: { digestIntervalBlocks: STATUS_DIGEST_INTERVAL_BLOCKS },
  };
}

function followerAt(height, ledger) {
  return { read: async (reader) => reader({ nodeLedger: ledger, height }) };
}

test("the configured payout script of a valid staked node may relay", async () => {
  const isOwnPayoutStaked = createRelayOwnPayoutCheck({
    follower: followerAt(200, nodeLedger({ latestDigestHeight: 150 })),
    ownPayoutScriptHex: stakedPayoutScriptHex,
  });
  assert.equal(await isOwnPayoutStaked(), true);
});

test("a payout script that is not the stake's is refused (the signet 2026-11-19 misconfiguration)", async () => {
  const isOwnPayoutStaked = createRelayOwnPayoutCheck({
    follower: followerAt(200, nodeLedger({ latestDigestHeight: 150 })),
    ownPayoutScriptHex: otherPayoutScriptHex,
  });
  assert.equal(await isOwnPayoutStaked(), false);
});

test("validity is judged at the next block: the latest DIGEST may be at most one interval behind it", async () => {
  const digestHeight = 1_000;
  // Next block = digest height + interval: still valid. One block later the DIGEST is too old.
  const lastValidTip = digestHeight + STATUS_DIGEST_INTERVAL_BLOCKS - 1;
  for (const [tipHeight, expected] of [
    [lastValidTip, true],
    [lastValidTip + 1, false],
  ]) {
    const isOwnPayoutStaked = createRelayOwnPayoutCheck({
      follower: followerAt(tipHeight, nodeLedger({ latestDigestHeight: digestHeight })),
      ownPayoutScriptHex: stakedPayoutScriptHex,
    });
    assert.equal(await isOwnPayoutStaked(), expected);
  }
});

test("a stake without a DIGEST, deviant, or leaving is refused", async () => {
  const cases = [
    nodeLedger({ latestDigestHeight: null }),
    { ...nodeLedger({ latestDigestHeight: 150 }), deviantStakeTxids: [stakeTxid] },
    nodeLedger({ latestDigestHeight: 150, stake: { unstakeRequestedHeight: 180 } }),
    nodeLedger({ latestDigestHeight: 150, stake: { unstakeCompleted: true } }),
  ];
  for (const ledger of cases) {
    const isOwnPayoutStaked = createRelayOwnPayoutCheck({
      follower: followerAt(200, ledger),
      ownPayoutScriptHex: stakedPayoutScriptHex,
    });
    assert.equal(await isOwnPayoutStaked(), false);
  }
});

test("the check requires a follower and a canonical lowercase script", () => {
  assert.throws(() => createRelayOwnPayoutCheck({ ownPayoutScriptHex: stakedPayoutScriptHex }), /chain follower/);
  assert.throws(
    () =>
      createRelayOwnPayoutCheck({
        follower: followerAt(1, nodeLedger({ latestDigestHeight: null })),
        ownPayoutScriptHex: stakedPayoutScriptHex.toUpperCase(),
      }),
    /canonical payout script/,
  );
});
