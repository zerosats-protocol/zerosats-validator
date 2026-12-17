import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { replayMarketBlocks as replayMarketBlocksWithoutFixture } from "../src/market-chain-replay.mjs";
import { withSyntheticPayloadCarriers } from "./helpers/payload-carrier-fixture.mjs";
import { processClaimTransaction } from "../../packages/zsat-core/src/state/market-replay-claim.mjs";
import { applyMarketBlock } from "../../packages/zsat-core/src/state/market-blocks.mjs";
import { replayMarketBlocksWithTestConfiguration } from "../../packages/zsat-core/src/testing/market-replay.mjs";
import { createValidatedTestConfiguration } from "../../packages/zsat-core/src/testing/test-configuration.mjs";
import { replayMarketBlocksInChunks } from "../scripts/replay-mini-market-entry.mjs";

const replayMarketBlocks = (options) =>
  replayMarketBlocksWithoutFixture({ ...options, blocks: withSyntheticPayloadCarriers(options.blocks ?? []) });
import { createMintPayloadV4 } from "../src/mint-builder.mjs";
import { createClaimOwnerProof } from "../src/claim-owner-proof.mjs";
import { claimOwnerProofVerifierFor, verifyClaimOwnerProof } from "../src/claim-owner-proof.mjs";
import {
  computeClaimPayloadHash as computeClaimPayloadHashForNetwork,
  encodeClaimPayload,
} from "../src/claim-payload.mjs";
import { deriveClaimNote } from "../src/claim-verifier.mjs";
import { createBuyPayload } from "../src/market-payload.mjs";
import { createMarketLedger, registerMarketListing } from "../src/market-settlement.mjs";
import { MINT_DURATION_BLOCKS } from "../../packages/zsat-core/src/params/consensus.mjs";
import { validateReferralPayment } from "../../packages/zsat-core/src/rules/market-buy-verifier.mjs";
import { validateMultiListingBuyPayment } from "../../packages/zsat-core/src/rules/market-multi-buy-verifier.mjs";
import { createStatusViewRaw } from "../../packages/zsat-core/src/status-view-raw.mjs";
import { readAgreedReferrerPayoutSeq } from "../wallet-api/node-discovery.mjs";
import { setWalletNetwork } from "../wallet-api/wallet-network.mjs";

setWalletNetwork("regtest");

// These tests run on regtest (config.json); C5 puts the network name in every v3 statement hash.
const computeClaimPayloadHash = (payload) => computeClaimPayloadHashForNetwork(payload, { network: "regtest" });

const sha = (value) => createHash("sha256").update(value).digest("hex");

test(
  "claim-aware market replay keeps MINT pending and exposes its note only after a proof-backed CLAIM at E",
  { timeout: 120_000 },
  async () => {
    const config = JSON.parse(await readFile(new URL("../config.json", import.meta.url), "utf8"));
    const mintCloseHeight = 1 + MINT_DURATION_BLOCKS;
    const output = (sats, scriptHex) => ({ sats, scriptHex });
    const outputs = [
      output(config.mint.p2a_marker_sats, config.mint.p2a_marker_script),
      output(125000, config.mint.treasury_script),
      output(25000, config.mint.voucher_pool_script),
    ];
    const mint = await createMintPayloadV4({
      requestedShares: 1,
      outputs,
      config,
      buyerSpendSecret: "123456789",
    });
    const mintTxid = "21".repeat(32),
      claimTxid = "31".repeat(32);
    const entitlementId = sha(Buffer.from(`${mintTxid}:buyer`));
    const row = {
      recordId: entitlementId,
      ownerId: mint.buyerPk,
      oneTimeOwnerPk: "42",
      buyerKeyIndex: "7",
      valueAtomic: "100000000000",
      credits: 5,
    };
    const ticket = {
      ownerPk: row.oneTimeOwnerPk,
      buyerKeyIndex: row.buyerKeyIndex,
    };
    const payload = {
      type: "CLAIM",
      version: 3,
      records: [{ recordId: entitlementId }],
      ticket,
      fees: { feeSats: 1000, feeOutputIndex: 0 },
      proofs: [],
    };
    const claimPayloadHash = computeClaimPayloadHash(payload);
    payload.proofs.push({
      ownerId: mint.buyerPk,
      proof: await createClaimOwnerProof({
        network: "regtest",
        ownerId: mint.buyerPk,
        claimPayloadHash,
        spendSecret: mint.keys.buyerSpendSecret,
      }),
    });
    const claimBytes = encodeClaimPayload(payload);
    const registrationPayload = {
      type: "CLAIM",
      version: 3,
      records: [],
      ticket: { ownerPk: "42", buyerKeyIndex: "7" },
      fees: { feeSats: 1000, feeOutputIndex: 0 },
      referrerPayoutScriptHex: `0014${"EF".repeat(20)}`,
      payoutSeq: "0",
      proofs: [],
    };
    const registrationHash = computeClaimPayloadHash(registrationPayload);
    registrationPayload.proofs.push({
      ownerId: mint.buyerPk,
      proof: await createClaimOwnerProof({
        network: "regtest",
        ownerId: mint.buyerPk,
        claimPayloadHash: registrationHash,
        spendSecret: mint.keys.buyerSpendSecret,
      }),
    });
    const registrationBytes = encodeClaimPayload(registrationPayload);
    const blocks = [
      {
        height: 1,
        blockHash: "a".repeat(64),
        transactions: [
          {
            txid: mintTxid,
            tx_index: 0,
            outputs,
            zsat_payload_hex: mint.payloadHex,
          },
        ],
      },
      {
        height: mintCloseHeight,
        blockHash: "b".repeat(64),
        transactions: [
          {
            txid: claimTxid,
            tx_index: 0,
            inputs: [{ txid: mintTxid, vout: 2 }],
            outputs: [output(24000, "0014" + "cd".repeat(20))],
            zsat_payload_hex: claimBytes.toString("hex"),
          },
          {
            txid: "41".repeat(32),
            tx_index: 1,
            inputs: [
              {
                txid: "42".repeat(32),
                vout: 0,
                prevout: { sats: 10000, scriptHex: "0014" + "cd".repeat(20) },
              },
            ],
            outputs: [output(9000, "0014" + "cd".repeat(20))],
            zsat_payload_hex: registrationBytes.toString("hex"),
          },
        ],
      },
    ];
    const first = await replayMarketBlocks({
      blocks: blocks.slice(0, 1),
      config,
      claimAware: true,
      verifyMint: async () => ({
        ok: true,
        shares: 1,
        publicBurnAtomic: "0",
        notes: {
          buyer: {
            commitment: "not-issued-at-mint",
            ownerPk: mint.buyerPk,
            value: "100000000000",
            credits: 5,
          },
          referral: null,
        },
      }),
    });
    const statusEndpoints = [0, 1, 2].map((index) => ({ apiUrl: `https://node-${index}.example` }));
    const readReplayPayoutSeq = async (replayResult, height) => {
      const rawView = createStatusViewRaw({
        ledger: replayResult.ledger,
        nodeLedger: replayResult.nodeLedger,
        height,
        stateRoot: replayResult.stateRoot,
        network: "regtest",
      });
      return readAgreedReferrerPayoutSeq({
        endpoints: statusEndpoints,
        ownerId: mint.buyerPk,
        cryptoApi: { getRandomValues: (target) => ((target[0] = 0), target) },
        fetchImpl: async () => ({ ok: true, json: async () => rawView }),
      });
    };
    assert.equal((await readReplayPayoutSeq(first, 1)).payoutSeq, "0");
    const proofCheckOptions = [];
    const replay = await replayMarketBlocks({
      blocks: blocks.slice(1),
      config,
      claimAware: true,
      verifyClaimOwnerProof: async (options) => {
        proofCheckOptions.push(Object.keys(options).sort().join(","));
        return verifyClaimOwnerProof({ ...options, network: "regtest" });
      },
      initialLedger: first.ledger,
      initialNodeLedger: first.nodeLedger,
      verifyMint: async () => {
        throw new Error("checkpointed MINT must not be replayed again");
      },
    });
    const claims = replay.events.filter((event) => event.type === "CLAIM");
    assert.equal(claims.length, 2);
    // The verifier gets only the formal proof inputs; no replay mode or history option reaches it.
    assert.deepEqual(proofCheckOptions, ["claimPayloadHash,ownerId,proof", "claimPayloadHash,ownerId,proof"]);
    assert.equal(
      claims.every((claim) => claim.accepted),
      true,
      JSON.stringify(claims),
    );
    assert.equal(replay.ledger.noteCommitments.length, 1);
    const walletDerivedNote = await deriveClaimNote({
      txid: claimTxid,
      sequence: 0,
      row: {
        valueAtomic: "100000000000",
        credits: 5,
        oneTimeOwnerPk: row.oneTimeOwnerPk,
      },
      config,
    });
    assert.equal(replay.ledger.noteCommitments[0], String(walletDerivedNote.commitment));
    assert.equal(replay.ledger.pendingClaimAtomic, 0n);
    assert.equal(replay.ledger.circulatingAtomic, 100000000000n);
    assert.equal(replay.ledger.shieldedPoolAtomic, 100000000000n);
    assert.equal(
      replay.ledger.referrers.get(mint.buyerPk).payoutScriptHex,
      registrationPayload.referrerPayoutScriptHex.toLowerCase(),
    );
    assert.equal(replay.ledger.referrers.get(mint.buyerPk).registrationHeight, mintCloseHeight);
    assert.equal((await readReplayPayoutSeq(replay, mintCloseHeight)).payoutSeq, "1");
    const replacementPayload = {
      ...registrationPayload,
      referrerPayoutScriptHex: `0014${"DF".repeat(20)}`,
      payoutSeq: "1",
      proofs: [],
    };
    replacementPayload.proofs.push({
      ownerId: mint.buyerPk,
      proof: await createClaimOwnerProof({
        network: "regtest",
        ownerId: mint.buyerPk,
        claimPayloadHash: computeClaimPayloadHash(replacementPayload),
        spendSecret: mint.keys.buyerSpendSecret,
      }),
    });
    const replacementHeight = mintCloseHeight + 144;
    const replacementReplay = await replayMarketBlocks({
      blocks: [
        ...Array.from({ length: 143 }, (_, index) => ({
          height: mintCloseHeight + index + 1,
          blockHash: (mintCloseHeight + index + 1).toString(16).padStart(64, "0"),
          transactions: [],
        })),
        {
          height: replacementHeight,
          blockHash: replacementHeight.toString(16).padStart(64, "0"),
          transactions: [
            {
              txid: "51".repeat(32),
              tx_index: 0,
              inputs: [
                { txid: "52".repeat(32), vout: 0, prevout: { sats: 10000, scriptHex: "0014" + "cd".repeat(20) } },
              ],
              outputs: [output(9000, "0014" + "cd".repeat(20))],
              zsat_payload_hex: encodeClaimPayload(replacementPayload).toString("hex"),
            },
          ],
        },
      ],
      config,
      claimAware: true,
      initialLedger: replay.ledger,
      initialNodeLedger: replay.nodeLedger,
    });
    assert.equal(replacementReplay.events.find((event) => event.type === "CLAIM").accepted, true);
    assert.equal((await readReplayPayoutSeq(replacementReplay, replacementHeight)).payoutSeq, "2");
    for (const inclusionHeight of [mintCloseHeight, mintCloseHeight + 1, mintCloseHeight + 143]) {
      assert.deepEqual(
        validateReferralPayment({
          payload: { buyerPk: mint.buyerPk, referrerPk: "0" },
          tx: { outputs: [] },
          referralContext: {
            boundReferrerPk: mint.buyerPk,
            referrers: replay.ledger.referrers,
            inclusionHeight,
          },
          expectedReferralSats: 0n,
        }),
        { hasReferrer: false, bindReferrerPk: null },
      );
    }
    assert.deepEqual(
      validateReferralPayment({
        payload: { buyerPk: mint.buyerPk, referrerPk: "0" },
        tx: { outputs: [] },
        referralContext: {
          boundReferrerPk: mint.buyerPk,
          referrers: replay.ledger.referrers,
          inclusionHeight: mintCloseHeight + 144,
        },
        expectedReferralSats: 0n,
      }),
      { hasReferrer: false, bindReferrerPk: null },
    );

    // buyerPk defaults to the bound referrer's own key (SELF); pass another key for an ordinary bound buyer.
    async function replayRegistrationAndBuy(buyHeight, entryPoint = "formal", buyerPk = mint.buyerPk) {
      const initialLedger = structuredClone(first.ledger);
      // Fund the already circulating seller lot so this test's BUY does not create new supply.
      initialLedger.mintedAtomic += 100000000000n;
      initialLedger.circulatingAtomic += 100000000000n;
      const anchorScriptHex = `5120${"91".repeat(32)}`;
      const nodeScriptHex = `5120${"92".repeat(32)}`;
      const payerScriptHex = `0014${"93".repeat(20)}`;
      const noReferrerScriptHex = config.market.no_referrer_payout_script;
      const listingTxid = "51".repeat(32);
      const payerBindingKey = createHash("sha256").update(Buffer.from(payerScriptHex, "hex")).digest("hex");
      initialLedger.referralBindings.set(payerBindingKey, mint.buyerPk);
      registerMarketListing(initialLedger, {
        listingTxid,
        lots: [
          {
            valueAtomic: "100000000000",
            unitPriceSats: 100,
            priceSats: 100000,
            anchorOutpoint: { txid: listingTxid, vout: 0 },
            anchorScriptHex,
          },
        ],
        sellerRefundPk: "456",
        sellerRefundViewPkHex: "44".repeat(32),
        sellerRecognitionCiphertextHex: "55".repeat(176),
        rulesVersion: 1,
        nodePayoutScriptHex: nodeScriptHex,
      });
      const buyOutputs = [
        output(92000, anchorScriptHex),
        output(5500, nodeScriptHex),
        output(330, anchorScriptHex),
        output(5000, noReferrerScriptHex),
      ];
      const buy = createBuyPayload({
        anchors: [
          {
            listingTxid,
            lotIndex: 0,
            sellerOutputIndex: 0,
            nodeFeeOutputIndex: 1,
            anchorRefundOutputIndex: 2,
          },
        ],
        outputs: buyOutputs,
        buyerPk,
        buyerKeyIndex: "7",
        buyerPaidOutputIndexes: [0, 3, 1],
        noReferrerOutputIndex: 3,
        nodeFeeOutputIndexes: [1],
        fixedNodeFeeOutputIndex: 1,
        rulesVersion: 1,
      });
      const buyTx = {
        txid: "52".repeat(32),
        inputs: [
          { txid: listingTxid, vout: 0, prevout: { sats: 330, scriptHex: anchorScriptHex } },
          {
            txid: "53".repeat(32),
            vout: 0,
            prevout: { sats: 200000, scriptHex: payerScriptHex },
          },
        ],
        outputs: buyOutputs,
        marketPayloadHex: buy.payloadHex,
      };
      const claimTransactions = structuredClone(blocks[1].transactions);
      const blockRows = [
        {
          height: mintCloseHeight,
          transactions: buyHeight === mintCloseHeight ? [...claimTransactions, buyTx] : claimTransactions,
        },
      ];
      if (buyHeight > mintCloseHeight) blockRows.push({ height: buyHeight, transactions: [buyTx] });
      const replayOptions = {
        blocks: withSyntheticPayloadCarriers(blockRows),
        config,
        claimAware: true,
        initialLedger,
        initialNodeLedger: first.nodeLedger,
        verifyClaimOwnerProof: claimOwnerProofVerifierFor("regtest"),
        verifyMultiBuy: (context) =>
          validateMultiListingBuyPayment({
            payload: context.payload,
            tx: context.tx,
            listings: context.listings,
            config,
            referralContext: context.referralContext,
            grossSats: context.grossSats,
          }),
      };
      if (entryPoint === "test-config") {
        return replayMarketBlocksWithTestConfiguration(replayOptions, createValidatedTestConfiguration(config));
      }
      if (entryPoint === "chunked") {
        return replayMarketBlocksInChunks(replayOptions, createValidatedTestConfiguration(config));
      }
      if (entryPoint === "apply-block") {
        let ledger = initialLedger;
        let nodeLedger = first.nodeLedger;
        const events = [];
        const stateRoots = [];
        let replay;
        for (const block of replayOptions.blocks) {
          replay = await applyMarketBlock({
            ...replayOptions,
            block,
            initialLedger: ledger,
            initialNodeLedger: nodeLedger,
          });
          ledger = replay.ledger;
          nodeLedger = replay.nodeLedger;
          events.push(...replay.events);
          stateRoots.push({ height: block.height, stateRoot: replay.stateRoot });
        }
        return { ...replay, events, stateRoots };
      }
      return replayMarketBlocks(replayOptions);
    }
    const sameBlockBuy = await replayRegistrationAndBuy(mintCloseHeight);
    assert.equal(
      sameBlockBuy.events.find((event) => event.type === "BUY").accepted,
      true,
      JSON.stringify(sameBlockBuy.events.find((event) => event.type === "BUY")),
    );
    const rootBaseline = await replayRegistrationAndBuy(mintCloseHeight + 1);
    const expectedRoots = rootBaseline.stateRoots.map((row) => row.stateRoot);
    assert.equal(
      rootBaseline.events.some((event) => event.type === "CLAIM" && event.accepted),
      true,
    );
    assert.equal(
      rootBaseline.events.some((event) => event.type === "BUY" && event.accepted),
      true,
    );
    for (const entryPoint of ["test-config", "chunked", "apply-block"]) {
      const replayed = await replayRegistrationAndBuy(mintCloseHeight + 1, entryPoint);
      assert.deepEqual(replayed.state, rootBaseline.state, `${entryPoint} state projection`);
      assert.deepEqual(
        replayed.stateRoots.map((row) => row.stateRoot),
        expectedRoots,
        entryPoint,
      );
      assert.equal(replayed.events.find((event) => event.type === "BUY").accepted, true, entryPoint);
    }
    const nextBlockBuy = await replayRegistrationAndBuy(mintCloseHeight + 1);
    assert.equal(nextBlockBuy.events.find((event) => event.type === "BUY").accepted, true);
    // SELF bound referrer: it counts as unavailable, so the no-referrer form stays valid after the grace period.
    const expiredGraceBuy = await replayRegistrationAndBuy(mintCloseHeight + 144);
    const expiredBuyEvent = expiredGraceBuy.events.find((event) => event.type === "BUY");
    assert.equal(expiredBuyEvent.accepted, true);
    // An ordinary bound buyer: the no-referrer form is valid through block R+143 and rejected from R+144.
    const otherBuyerPk = "987654321";
    const lastGraceBuy = await replayRegistrationAndBuy(mintCloseHeight + 143, "formal", otherBuyerPk);
    assert.equal(lastGraceBuy.events.find((event) => event.type === "BUY").accepted, true);
    const afterGraceBuy = await replayRegistrationAndBuy(mintCloseHeight + 144, "formal", otherBuyerPk);
    const afterGraceEvent = afterGraceBuy.events.find((event) => event.type === "BUY");
    assert.equal(afterGraceEvent.accepted, false);
    assert.equal(
      afterGraceEvent.reason,
      "BUY omits the payer address bound referrer after the 144-block registration grace period",
    );
  },
);

test("formal CLAIM rejects v2 and verifies only the v3 proof", async () => {
  const config = JSON.parse(await readFile(new URL("../config.json", import.meta.url), "utf8"));
  const closeHeight = 20;
  const recordId = "44".repeat(32);
  const ownerId = "42";
  const txid = "45".repeat(32);
  const entitlement = {
    id: recordId,
    recordId,
    ownerId,
    claimed: false,
    valueAtomic: "123",
    credits: 2,
  };
  const proofModes = [];
  const events = [];
  const note = await deriveClaimNote({
    txid,
    sequence: 0,
    row: { valueAtomic: entitlement.valueAtomic, credits: entitlement.credits, oneTimeOwnerPk: ownerId },
    config,
  });

  for (const version of [2, 3]) {
    const payload = {
      type: "CLAIM",
      version,
      records: [{ recordId }],
      ticket: {
        ownerPk: ownerId,
        buyerKeyIndex: "7",
        ...(version === 2 ? { commitment: String(note.commitment) } : {}),
      },
      fees: { feeSats: 0, feeOutputIndex: 0 },
      proofs: [{ ownerId, proof: new Uint8Array([version]) }],
    };
    const proofCalls = [];
    const eventList = [];

    await processClaimTransaction({
      tx: { txid, outputs: [{ sats: 0, scriptHex: "51" }] },
      payload,
      block: { height: closeHeight },
      txIndex: version,
      config,
      ledger: {
        mintCloseHeight: closeHeight,
        pendingEntitlements: new Map([[recordId, entitlement]]),
        pendingClaimAtomic: 123n,
        referrers: new Map(),
      },
      verifyClaimOwnerProof: async () => {
        proofCalls.push(true);
        return false;
      },
      claimAware: true,
      actualFeeSats: 0n,
      events: eventList,
    });

    proofModes.push(...proofCalls);
    events.push(...eventList);
  }

  assert.deepEqual(proofModes, [true]);
  assert.deepEqual(
    events.map((event) => event.reason),
    ["unsupported CLAIM version", `CLAIM owner proof is invalid for ${ownerId}`],
  );
});

test("MINT referral binding becomes SELF after the referrer registers the payer script", async () => {
  const config = JSON.parse(await readFile(new URL("../config.json", import.meta.url), "utf8"));
  const payerScriptHex = `0014${"a1".repeat(20)}`;
  const payerBindingKey = createHash("sha256").update(Buffer.from(payerScriptHex, "hex")).digest("hex");
  const outputs = [
    { sats: config.mint.p2a_marker_sats, scriptHex: config.mint.p2a_marker_script },
    { sats: 125000, scriptHex: config.mint.treasury_script },
    { sats: 25000, scriptHex: config.mint.voucher_pool_script },
  ];
  const mint = await createMintPayloadV4({
    requestedShares: 1,
    outputs,
    config,
    buyerSpendSecret: "123456789",
    referrerSpendSecret: "456",
    referrerViewSecret: "44".repeat(32),
  });
  const referrerPk = String(mint.referrerPk);
  const ledger = createMarketLedger();
  ledger.referrers.set(referrerPk, {
    eligible: true,
    payoutScriptHex: null,
    qualification: { type: "MINT", txid: "11".repeat(32), payerBindingKey: null },
  });
  const makeMintTx = (txid, prevTxid) => ({
    txid,
    inputs: [{ txid: prevTxid, vout: 0, prevout: { sats: 200000, scriptHex: payerScriptHex } }],
    outputs,
    zsat_payload_hex: mint.payloadHex,
  });
  const verifyMint = async (context) => {
    assert.equal(context.referralRewardOwnerPk, referrerPk);
    return {
      ok: true,
      shares: 1,
      allocatedAtomic: "100000000000",
      notes: {
        buyer: {
          commitment: `1`,
          ownerPk: mint.buyerPk,
          value: "100000000000",
          credits: 5,
        },
        referral: null,
      },
    };
  };
  const first = await replayMarketBlocks({
    blocks: [{ height: 1, transactions: [makeMintTx("21".repeat(32), "31".repeat(32))] }],
    config,
    claimAware: true,
    initialLedger: ledger,
    verifyMint,
  });
  assert.equal(first.ledger.referralBindings.get(payerBindingKey), referrerPk);

  const registrationPayload = {
    type: "CLAIM",
    version: 3,
    records: [],
    ticket: { ownerPk: "42", buyerKeyIndex: "7" },
    fees: { feeSats: 1000, feeOutputIndex: 0 },
    referrerPayoutScriptHex: payerScriptHex.toUpperCase(),
    payoutSeq: "0",
    proofs: [],
  };
  const registrationHash = computeClaimPayloadHash(registrationPayload);
  registrationPayload.proofs.push({
    ownerId: referrerPk,
    proof: await createClaimOwnerProof({
      network: "regtest",
      ownerId: referrerPk,
      claimPayloadHash: registrationHash,
      spendSecret: "456",
    }),
  });
  const registrationBytes = encodeClaimPayload(registrationPayload);
  let nextRewardOwner;
  const selfMint = await replayMarketBlocks({
    blocks: [
      {
        height: first.ledger.mintCloseHeight,
        transactions: [
          {
            txid: "23".repeat(32),
            inputs: [{ txid: "33".repeat(32), vout: 0, prevout: { sats: 10000, scriptHex: payerScriptHex } }],
            outputs: [{ sats: 9000, scriptHex: payerScriptHex }],
            zsat_payload_hex: registrationBytes.toString("hex"),
          },
          makeMintTx("22".repeat(32), "32".repeat(32)),
        ],
      },
    ],
    config,
    claimAware: true,
    initialLedger: first.ledger,
    initialNodeLedger: first.nodeLedger,
    verifyClaimOwnerProof: claimOwnerProofVerifierFor("regtest"),
    verifyMint: async (context) => {
      nextRewardOwner = context.referralRewardOwnerPk;
      return {
        ok: true,
        shares: 1,
        allocatedAtomic: "100000000000",
        notes: {
          buyer: {
            commitment: `2`,
            ownerPk: mint.buyerPk,
            value: "100000000000",
            credits: 5,
          },
          referral: null,
        },
      };
    },
  });
  assert.equal(
    selfMint.events.find((event) => event.type === "CLAIM").accepted,
    true,
    JSON.stringify(selfMint.events.find((event) => event.type === "CLAIM")),
  );
  const qualifiedReferrer = selfMint.ledger.referrers.get(referrerPk);
  assert.equal(qualifiedReferrer.payoutScriptHex, payerScriptHex);
  assert.equal(qualifiedReferrer.registrationHeight, first.ledger.mintCloseHeight);
  assert.equal(nextRewardOwner, "0");
  assert.equal(selfMint.events.find((event) => event.type === "MINT").referralIgnoredReason, "SELF");

  const referrers = selfMint.ledger.referrers;
  for (const inclusionHeight of [first.ledger.mintCloseHeight + 1, first.ledger.mintCloseHeight + 144]) {
    assert.deepEqual(
      validateReferralPayment({
        payload: { buyerPk: mint.buyerPk, referrerPk: "0" },
        tx: { outputs: [] },
        referralContext: {
          payerScriptHex,
          payerBindingKey,
          boundReferrerPk: referrerPk,
          referrers,
          inclusionHeight,
        },
        expectedReferralSats: 0n,
      }),
      { hasReferrer: false, bindReferrerPk: null },
    );
  }
  assert.throws(
    () =>
      validateReferralPayment({
        payload: { buyerPk: mint.buyerPk, referrerPk },
        tx: { outputs: [] },
        referralContext: {
          payerScriptHex,
          payerBindingKey,
          boundReferrerPk: referrerPk,
          referrers,
          inclusionHeight: first.ledger.mintCloseHeight + 144,
        },
        expectedReferralSats: 0n,
      }),
    /self-referral is not allowed/,
  );
});
