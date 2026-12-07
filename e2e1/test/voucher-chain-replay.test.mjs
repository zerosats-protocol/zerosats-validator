import test from "node:test";
import assert from "node:assert/strict";
import { replayVoucherBlocks, encodeVoucherMarkerScript } from "../src/voucher-chain-replay.mjs";

const pool = "0020" + "11".repeat(32),
  pay = "0014" + "22".repeat(20);
const tx = (id, inputs, outputs, marker) => ({
  txid: id.repeat(64),
  vin: inputs.map(([txid, vout]) => ({
    txid,
    vout,
    txinwitness: marker?.type === "SETTLE" ? ["", ...Array(marker.signerCount ?? 0).fill("aa"), "bb"] : [],
  })),
  vout: [
    ...outputs.map((o, n) => ({ ...o, n, value: o.value / 100000000 })),
    ...(marker ? [{ n: outputs.length, value: 0, scriptPubKey: { hex: encodeVoucherMarkerScript(marker) } }] : []),
  ],
});

test("voucher replay links a funded pool and 3-of-5 settlement from marked chain transactions", () => {
  const blocks = [
    {
      height: 1,
      tx: [
        tx("a", [], [{ value: 26000, scriptPubKey: { hex: pool } }], {
          type: "ISSUE",
          batchId: "batch-1",
          count: 5,
          poolVout: 0,
          amountSats: 26000,
          poolScriptHex: pool,
        }),
      ],
    },
    {
      height: 2,
      tx: [
        tx(
          "b",
          [["a".repeat(64), 0]],
          [
            { value: 10000, scriptPubKey: { hex: pool } },
            { value: 15000, scriptPubKey: { hex: pay } },
          ],
          {
            type: "SETTLE",
            batchId: "batch-1",
            count: 3,
            poolInputTxid: "a".repeat(64),
            poolInputVout: 0,
            poolChangeVout: 0,
            payoutVout: 1,
            payoutScriptHex: pay,
            signerCount: 3,
          },
        ),
      ],
    },
    { height: 6, tx: [] },
  ];
  const result = replayVoucherBlocks({
    blocks,
    config: { voucherValueSats: 5000, settlementThreshold: 3 },
    poolScriptHex: pool,
  });
  assert.deepEqual(result.batches["batch-1"], {
    issued: 5,
    redeemed: 3,
    remaining: 2,
    issuedAtHeight: 1,
    poolOutpoint: { txid: "b".repeat(64), vout: 0 },
    poolAmountSats: 10000,
  });
  assert.equal(result.settlements[0].payoutSats, 15000);
});

test("voucher replay rejects underfunded settlement and fewer than three signers", () => {
  const blocks = [
    {
      height: 1,
      tx: [
        tx("c", [], [{ value: 25000, scriptPubKey: { hex: pool } }], {
          type: "ISSUE",
          batchId: "batch-2",
          count: 5,
          poolVout: 0,
          amountSats: 25000,
          poolScriptHex: pool,
        }),
      ],
    },
    {
      height: 2,
      tx: [
        tx(
          "d",
          [["c".repeat(64), 0]],
          [
            { value: 20000, scriptPubKey: { hex: pool } },
            { value: 4000, scriptPubKey: { hex: pay } },
          ],
          {
            type: "SETTLE",
            batchId: "batch-2",
            count: 1,
            poolInputTxid: "c".repeat(64),
            poolInputVout: 0,
            poolChangeVout: 0,
            payoutVout: 1,
            payoutScriptHex: pay,
            signerCount: 2,
          },
        ),
      ],
    },
  ];
  assert.throws(
    () =>
      replayVoucherBlocks({
        blocks,
        config: { voucherValueSats: 5000, settlementThreshold: 3 },
        poolScriptHex: pool,
      }),
    /threshold|payout/i,
  );
});

test("voucher replay keeps unspent vouchers after arbitrary elapsed blocks", () => {
  const result = replayVoucherBlocks({
    blocks: [
      {
        height: 1,
        tx: [
          tx("e", [], [{ value: 1, scriptPubKey: { hex: pool } }], {
            type: "ISSUE",
            batchId: "batch-3",
            count: 1,
            poolVout: 0,
            amountSats: 1,
            poolScriptHex: pool,
          }),
        ],
      },
      { height: 2, tx: [] },
    ],
    config: { voucherValueSats: 1, settlementThreshold: 3 },
    poolScriptHex: pool,
  });
  assert.equal(result.batches["batch-3"].remaining, 1);
});
