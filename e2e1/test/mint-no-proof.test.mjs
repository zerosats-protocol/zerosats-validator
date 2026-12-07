import test from "node:test";
import assert from "node:assert/strict";
import { encodeMintPayloadV4, decodeMintPayloadV4, computeMintV4Hbody } from "../src/mint-payload-v3.mjs";
import {
  encodeMintPayloadV4Browser,
  decodeMintPayloadV4Browser,
  createMintPayloadV4Browser,
} from "../src/mint-payload-browser.mjs";
import { deriveMintNotes } from "../src/mint-notes.mjs";
import { createMintPayloadV4 } from "../src/mint-builder.mjs";
import { verifyMintTransaction } from "../src/mint-verifier.mjs";
import { encodeEnvelope, ENVELOPE_TYPES } from "../src/exp2/envelope.mjs";
import { encodePayloadHeader } from "../src/exp2/payload-envelope.mjs";
import { processMintTransaction } from "../../packages/zsat-core/src/state/market-replay-mint.mjs";
import { createHash } from "node:crypto";
import {
  ATOMIC_PER_SHARE,
  MINT_BASE_SATS_PER_SHARE,
  REFERRAL_REWARD_ATOMIC_PER_SHARE,
  MINT_TOTAL_SHARES,
  ZSAT_PER_SHARE,
  NETWORK_MINT_PARAMETERS,
} from "../../packages/zsat-core/src/params/consensus.mjs";
import fullConfig from "../config.json" with { type: "json" };

const record = {
  requestedShares: 4,
  paymentSats: "425000",
  voucherSats: "25000",
  buyerPk: "123456",
  buyerViewPk: Buffer.alloc(32, 1),
  buyerCiphertext: Buffer.alloc(176, 2),
  referral: {
    referrerPk: "789",
    referrerViewPk: Buffer.alloc(32, 3),
    referrerCiphertext: Buffer.alloc(176, 4),
  },
  hbody: "321",
  envelope: encodeEnvelope({ type: ENVELOPE_TYPES.MINT, assetId: 0 }),
};
const config = {
  protocol: { asset_id: 0, network: "regtest" },
  mint: {
    sats_per_share: Number(MINT_BASE_SATS_PER_SHARE),
    stage_shares: NETWORK_MINT_PARAMETERS.regtest.stageShares,
    max_shares: NETWORK_MINT_PARAMETERS.regtest.totalShares,
    zsat_atomic_per_share: Number(ATOMIC_PER_SHARE),
    voucher_count_per_mint: 5,
    voucher_price_sats: 5000,
    rho_domain: "6508617716810206804",
  },
  referral: {
    reward_atomic_zsat_per_share: Number(REFERRAL_REWARD_ATOMIC_PER_SHARE),
    no_referrer_reward_owner_id: "999",
    unreferred_pk: "999",
  },
};

function legacyMintV3Payload(value) {
  const le = (number, size) => {
    let n = BigInt(number);
    const out = Buffer.alloc(size);
    for (let i = 0; i < size; i++) {
      out[i] = Number(n & 255n);
      n >>= 8n;
    }
    return out;
  };
  const field = (number) => le(number, 32);
  return Buffer.concat([
    encodePayloadHeader("MINT"),
    Buffer.from([3]),
    le(value.assetId ?? 0, 4),
    le(value.requestedShares, 4),
    le(value.paymentSats, 8),
    le(value.voucherSats, 8),
    field(value.buyerPk),
    value.buyerViewPk,
    le(value.buyerCiphertext.length, 2),
    value.buyerCiphertext,
    field(value.referral.referrerPk),
    value.referral.referrerViewPk,
    le(value.referral.referrerCiphertext.length, 2),
    value.referral.referrerCiphertext,
    field(value.hbody),
    value.envelope,
  ]);
}

test("formal MINT decoding rejects the legacy v3 body", async () => {
  const legacy = legacyMintV3Payload(record);
  const message = "MINT body v3 is not accepted by the formal decoder";
  assert.throws(() => decodeMintPayloadV4(legacy), {
    name: "TypeError",
    message,
  });
  const verified = await verifyMintTransaction({
    payload: legacy,
    outputs: [],
    config: fullConfig,
    mintedShares: 0,
    mintSoldAtomic: BigInt(0) * ATOMIC_PER_SHARE,
    txid: "ab".repeat(32),
  });
  assert.equal(verified.ok, false);
  assert.equal(verified.reason, `invalid mint payload: ${message}`);
});

test("MINT v4 round-trips without a proof or a claimed commitment", () => {
  const encoded = encodeMintPayloadV4(record),
    decoded = decodeMintPayloadV4(encoded);
  assert.equal(decoded.version, 3);
  assert.equal(decoded.requestedShares, 4);
  assert.equal(decoded.buyerPk, "123456");
  assert.equal("proof" in decoded, false);
  assert.equal("commitment" in decoded, false);
  assert.deepEqual(encodeMintPayloadV4(decoded), encoded);
  assert.throws(() => decodeMintPayloadV4(Buffer.concat([encoded, Buffer.from([0])])), /length|trailing/i);
});

test("MINT v4 exports share the formal core codec and wallet constructor", () => {
  const encoded = encodeMintPayloadV4(record);
  assert.deepEqual(Array.from(encodeMintPayloadV4Browser(record)), Array.from(encoded));
  assert.equal(decodeMintPayloadV4(encoded).encodingVersion, 4);
  assert.equal(decodeMintPayloadV4Browser(encoded).encodingVersion, 4);
  assert.equal(typeof createMintPayloadV4, "function");
  assert.equal(typeof createMintPayloadV4Browser, "function");
});

test("browser MINT v4 encoder is byte-for-byte identical to consensus encoder", () => {
  const sample = {
    ...record,
    assetId: 0,
    requestedShares: 7,
    paymentSats: "840",
    voucherSats: "2500",
    hbody: "987654321",
    buyerViewPk: Buffer.alloc(32, 0x11),
    buyerCiphertext: Buffer.alloc(176, 0x22),
    referral: {
      referrerPk: "0",
      referrerViewPk: Buffer.alloc(32, 0x33),
      referrerCiphertext: Buffer.alloc(176, 0x44),
    },
    envelope: encodeEnvelope({
      type: ENVELOPE_TYPES.MINT,
      version: 1,
      assetId: 0,
      memoHash: Buffer.alloc(32, 0x55),
    }),
  };
  assert.deepEqual(Array.from(encodeMintPayloadV4Browser(sample)), Array.from(encodeMintPayloadV4(sample)));
});

test("mint note rhos ignore supplied rho and derive uniquely from txid halves and output index", async () => {
  const txid = "12".repeat(32),
    allocatedShares = 2;
  const notes = await deriveMintNotes({
    record: {
      ...record,
      buyerRho: "1",
      referral: { ...record.referral, rewardRho: "2" },
    },
    txid,
    allocatedShares,
    mintSoldAtomic: 0n,
    config,
  });
  const other = await deriveMintNotes({
    record,
    txid: "34".repeat(32),
    allocatedShares,
    mintSoldAtomic: 0n,
    config,
  });
  assert.equal(notes.buyer.value, (2n * ATOMIC_PER_SHARE).toString());
  assert.equal(notes.buyer.credits, 5);
  assert.equal(notes.referral.value, (2n * REFERRAL_REWARD_ATOMIC_PER_SHARE).toString());
  assert.notEqual(notes.buyer.rho, other.buyer.rho);
  assert.notEqual(notes.buyer.commitment, other.buyer.commitment);
  assert.notEqual(notes.buyer.rho, notes.referral.rho);
});

test("fractional MINT rewards telescope to the exact sold-out supply", async () => {
  const first = await deriveMintNotes({
    record,
    txid: "a1".repeat(32),
    allocatedAtomic: 8n,
    mintSoldAtomic: 0n,
    config,
  });
  const second = await deriveMintNotes({
    record,
    txid: "a2".repeat(32),
    allocatedAtomic: 1n,
    mintSoldAtomic: 8n,
    config,
  });
  const soldOut = await deriveMintNotes({
    record,
    txid: "a3".repeat(32),
    allocatedAtomic: 1n,
    mintSoldAtomic: BigInt(MINT_TOTAL_SHARES) * ATOMIC_PER_SHARE - 1n,
    config,
  });
  assert.equal(first.referral.value, "0");
  assert.equal(second.referral.value, "1");
  assert.equal(soldOut.referral.value, "1");
});

test("fractional MINT rewards use the exact prior sold amount", async () => {
  const allocations = [5n, 7n, 15n];
  let soldBeforeAtomic = 0n;
  let rewardTotalAtomic = 0n;
  for (const [index, allocatedAtomic] of allocations.entries()) {
    const notes = await deriveMintNotes({
      record,
      txid: (index + 1).toString(16).padStart(2, "0").repeat(32),
      allocatedAtomic,
      mintSoldAtomic: soldBeforeAtomic,
      config,
    });
    rewardTotalAtomic += BigInt(notes.referral.value);
    soldBeforeAtomic += allocatedAtomic;
  }
  assert.equal(soldBeforeAtomic, 27n);
  assert.equal(rewardTotalAtomic, 3n);
  const partial = await deriveMintNotes({
    record,
    txid: "a4".repeat(32),
    allocatedAtomic: 7n,
    mintSoldAtomic: 5n,
    config,
  });
  assert.equal(partial.referral.value, "1");
  await assert.rejects(deriveMintNotes({ record, txid: "a5".repeat(32), allocatedAtomic: 1n, config }), {
    name: "TypeError",
    message: "mintSoldAtomic before this MINT is required",
  });
});

test("proofless MINT derives notes from the confirmed txid", async () => {
  const full = JSON.parse(
    await (await import("node:fs/promises")).readFile(new URL("../config.json", import.meta.url), "utf8"),
  );
  const outputs = [
    { sats: full.mint.p2a_marker_sats, scriptHex: full.mint.p2a_marker_script },
    { sats: 500000, scriptHex: full.mint.treasury_script },
    { sats: 25000, scriptHex: full.mint.voucher_pool_script },
  ];
  const created = await createMintPayloadV4({
    requestedShares: 4,
    buyerSpendSecret: "12345",
    outputs,
    config: full,
    referrerSpendSecret: "987654321",
    referrerViewSecret: "44".repeat(32),
  });
  const verified = await verifyMintTransaction({
    payload: created.payload,
    outputs,
    config: full,
    mintedShares: 8,
    mintSoldAtomic: BigInt(8) * ATOMIC_PER_SHARE,
    txid: "ab".repeat(32),
    allocatedShares: 2,
  });
  assert.equal(verified.ok, true);
  assert.equal(verified.shares, 2);
  assert.equal(verified.credits, 5);
  assert.equal(verified.noteValueAtomic, (2n * ATOMIC_PER_SHARE).toString());
  assert.equal(verified.rewardValueAtomic, (2n * REFERRAL_REWARD_ATOMIC_PER_SHARE).toString());
  assert.equal(verified.overpaymentSats, 320000);
  assert.ok(verified.commitment);
  assert.ok(verified.rewardCommitment);
});

test("wallet caps requests while validator allocates at most 20 shares", async () => {
  const full = JSON.parse(
    await (await import("node:fs/promises")).readFile(new URL("../config.json", import.meta.url), "utf8"),
  );
  const outputs = [
    { sats: full.mint.p2a_marker_sats, scriptHex: full.mint.p2a_marker_script },
    {
      sats: 21 * full.mint.sats_per_share,
      scriptHex: full.mint.treasury_script,
    },
    { sats: 25_000, scriptHex: full.mint.voucher_pool_script },
  ];
  await assert.rejects(createMintPayloadV4({ requestedShares: 21, outputs, config: full }), /20-share/);
  const forged = {
    ...record,
    requestedShares: 21,
    paymentSats: String(21 * full.mint.sats_per_share),
    voucherSats: "25000",
    hbody: "0",
  };
  forged.hbody = computeMintV4Hbody({ record: forged, outputs }).toString();
  const validation = await verifyMintTransaction({
    payload: encodeMintPayloadV4(forged),
    outputs,
    config: full,
    mintedShares: 0,
    mintSoldAtomic: BigInt(0) * ATOMIC_PER_SHARE,
    txid: "89".repeat(32),
  });
  assert.equal(validation.ok, true);
  assert.equal(validation.shares, 20);
  assert.equal(validation.overpaymentSats, full.mint.sats_per_share);
  assert.equal(validation.noteValueAtomic, (20n * ATOMIC_PER_SHARE).toString());
});

test("MINT with u32-max shares and u64-max payment is rejected without an unbounded affordability loop", async () => {
  const full = JSON.parse(
    await (await import("node:fs/promises")).readFile(new URL("../config.json", import.meta.url), "utf8"),
  );
  const requestedShares = 0xffff_ffff;
  const paymentSats = 0xffff_ffff_ffff_ffffn;
  const outputs = [
    { sats: full.mint.p2a_marker_sats, scriptHex: full.mint.p2a_marker_script },
    { sats: paymentSats, scriptHex: full.mint.treasury_script },
    { sats: 25_000, scriptHex: full.mint.voucher_pool_script },
  ];
  const forged = {
    ...record,
    requestedShares,
    paymentSats: paymentSats.toString(),
    voucherSats: "25000",
    hbody: "0",
  };
  forged.hbody = computeMintV4Hbody({ record: forged, outputs }).toString();
  await verifyMintTransaction({
    payload: encodeMintPayloadV4(forged),
    outputs,
    config: full,
    mintedShares: 0,
    mintSoldAtomic: BigInt(0) * ATOMIC_PER_SHARE,
    txid: "78".repeat(32),
  });
  const start = performance.now();
  const validation = await verifyMintTransaction({
    payload: encodeMintPayloadV4(forged),
    outputs,
    config: full,
    mintedShares: 0,
    mintSoldAtomic: BigInt(0) * ATOMIC_PER_SHARE,
    txid: "78".repeat(32),
  });
  const elapsedMs = performance.now() - start;

  assert.equal(validation.ok, false);
  assert.equal(validation.reason, "share count must be an integer within the configured mint cap");
  // Keep ample room for parallel test scheduling while still catching work proportional to the u32 share request.
  assert.ok(elapsedMs < 100, `verification took ${elapsedMs.toFixed(2)}ms`);
});

test("MINT without a referrer issues the reward to the configured private owner id", async () => {
  const unrefRecord = {
    ...record,
    referral: { ...record.referral, referrerPk: "0" },
  };
  const notes = await deriveMintNotes({
    record: unrefRecord,
    txid: "56".repeat(32),
    allocatedShares: 2,
    mintSoldAtomic: 0n,
    config,
  });
  assert.equal(notes.referral.ownerPk, NETWORK_MINT_PARAMETERS.regtest.noReferrerRewardOwnerId);
  assert.equal(notes.referral.value, (2n * REFERRAL_REWARD_ATOMIC_PER_SHARE).toString());
  assert.equal(notes.rewardRole, "no_referrer");
  assert.equal(notes.publicBurnAtomic, "0");
});

test("MINT verifier reports no-referral reward as a claimable private entitlement", async () => {
  const full = JSON.parse(
    await (await import("node:fs/promises")).readFile(new URL("../config.json", import.meta.url), "utf8"),
  );
  const outputs = [
    { sats: full.mint.p2a_marker_sats, scriptHex: full.mint.p2a_marker_script },
    { sats: 500_000, scriptHex: full.mint.treasury_script },
    { sats: 25_000, scriptHex: full.mint.voucher_pool_script },
  ];
  const unref = {
    ...record,
    paymentSats: "500000",
    referral: { ...record.referral, referrerPk: "0" },
    hbody: "0",
  };
  unref.hbody = computeMintV4Hbody({ record: unref, outputs }).toString();
  const validation = await verifyMintTransaction({
    payload: encodeMintPayloadV4(unref),
    outputs,
    config: full,
    mintedShares: 0,
    mintSoldAtomic: BigInt(0) * ATOMIC_PER_SHARE,
    txid: "67".repeat(32),
    allocatedShares: 2,
  });
  assert.equal(validation.ok, true);
  assert.ok(validation.rewardCommitment);
  assert.equal(validation.rewardOwnerPk, full.referral.no_referrer_reward_owner_id);
  assert.equal(validation.publicBurnAtomic, "0");
});

test("bound MINT referral reward always goes to the lifetime-bound referrer", async () => {
  const full = JSON.parse(
    await (await import("node:fs/promises")).readFile(new URL("../config.json", import.meta.url), "utf8"),
  );
  const outputs = [
    { sats: full.mint.p2a_marker_sats, scriptHex: full.mint.p2a_marker_script },
    { sats: 500_000, scriptHex: full.mint.treasury_script },
    { sats: 25_000, scriptHex: full.mint.voucher_pool_script },
  ];
  const boundReferrerPk = "789";
  const cases = [
    { name: "omitted", referralPk: "0" },
    { name: "different", referralPk: "456" },
    { name: "same", referralPk: boundReferrerPk },
  ];
  for (const [index, item] of cases.entries()) {
    const inputRecord = {
      ...record,
      paymentSats: "500000",
      referral: { ...record.referral, referrerPk: item.referralPk },
      hbody: "0",
    };
    inputRecord.hbody = computeMintV4Hbody({
      record: inputRecord,
      outputs,
    }).toString();
    const result = await verifyMintTransaction({
      payload: encodeMintPayloadV4(inputRecord),
      outputs,
      config: full,
      mintedShares: 0,
      mintSoldAtomic: BigInt(0) * ATOMIC_PER_SHARE,
      txid: `${(0x80 + index).toString(16).padStart(2, "0")}`.repeat(32),
      allocatedShares: 2,
      referralRewardOwnerPk: boundReferrerPk,
    });
    assert.equal(result.ok, true, item.name);
    assert.equal(result.rewardOwnerPk, boundReferrerPk, item.name);
    assert.equal(result.rewardValueAtomic, (2n * REFERRAL_REWARD_ATOMIC_PER_SHARE).toString(), item.name);
  }
});

test("MINT honors existing referral bindings and records the buyer as eligible without a payout script", async () => {
  const payerScript = `0014${"aa".repeat(20)}`;
  const paymentScript = `5120${"bb".repeat(32)}`;
  const carrierPayload = Buffer.from("ZSAT protocol payload");
  const carrierScript = Buffer.concat([
    Buffer.from([0x20]),
    Buffer.alloc(32, 0x22),
    Buffer.from([0xac, 0x00, 0x63, carrierPayload.length]),
    carrierPayload,
    Buffer.from([0x68]),
  ]);
  const paymentInput = {
    txid: "01".repeat(32),
    vout: 0,
    witness: ["11".repeat(64)],
  };
  const carrierInput = {
    txid: "02".repeat(32),
    vout: 0,
    witness: ["33".repeat(64), carrierScript.toString("hex"), `c0${"44".repeat(32)}`],
  };
  const mintInputs = [paymentInput, carrierInput];
  const bindingKey = createHash("sha256").update(Buffer.from(payerScript, "hex")).digest("hex");
  for (const suppliedReferrerPk of ["0", "456", "789"]) {
    const ledger = {
      referralBindings: new Map([[bindingKey, "789"]]),
      referrers: new Map(),
      mintedShares: 0,
      mintedAtomic: 0n,
      burnedAtomic: 0n,
      circulatingAtomic: 0n,
      noteCommitments: [],
      knownNoteRootHistory: [],
    };
    const events = [];
    let rewardOwnerFromBinding;
    await processMintTransaction({
      tx: { txid: "ab".repeat(32), inputs: mintInputs },
      payload: {
        type: "MINT",
        referral: { referrerPk: suppliedReferrerPk },
        requestedShares: 2,
        carrierInputIndex: 1,
      },
      block: { height: 5 },
      txIndex: 0,
      config,
      ledger,
      claimAware: false,
      resolved: [
        { coinbase: false, input: paymentInput, prevout: { scriptHex: paymentScript } },
        {
          coinbase: false,
          input: carrierInput,
          prevout: { scriptHex: `5120${"cc".repeat(32)}`, originScriptHex: payerScript },
        },
      ],
      events,
      verifyMint: async ({ referralRewardOwnerPk }) => {
        rewardOwnerFromBinding = referralRewardOwnerPk;
        const buyer = {
          commitment: "11",
          ownerPk: "123",
          value: "200000000000",
          credits: 10,
        };
        const referral = {
          commitment: "22",
          ownerPk: referralRewardOwnerPk,
          value: (2n * REFERRAL_REWARD_ATOMIC_PER_SHARE).toString(),
          credits: 1,
        };
        return {
          ok: true,
          shares: 2,
          noteValueAtomic: buyer.value,
          rewardValueAtomic: referral.value,
          notes: { buyer, referral, rewardRole: "referral" },
        };
      },
    });
    assert.equal(events[0].accepted, true, suppliedReferrerPk);
    assert.equal(rewardOwnerFromBinding, "789", suppliedReferrerPk);
    assert.equal(events[0].rewardOwnerPk, "789", suppliedReferrerPk);
    assert.equal(events[0].rewardValueAtomic, (2n * REFERRAL_REWARD_ATOMIC_PER_SHARE).toString(), suppliedReferrerPk);
    assert.equal(ledger.referralBindings.get(bindingKey), "789", suppliedReferrerPk);
    assert.deepEqual(
      ledger.referrers.get("123"),
      {
        payoutScriptHex: null,
        eligible: true,
        qualification: { type: "MINT", txid: "ab".repeat(32), shares: 2, payerBindingKey: bindingKey },
      },
      suppliedReferrerPk,
    );
  }
});

test("MINT binds only to eligible minters and ignores invalid referral choices", async () => {
  const payerScript = `0014${"ab".repeat(20)}`;
  const payerBindingKey = createHash("sha256").update(Buffer.from(payerScript, "hex")).digest("hex");
  const cases = [
    {
      reason: "SELF",
      referrerPk: "501",
      referrer: {
        payoutScriptHex: "0014" + "fe".repeat(20),
        eligible: true,
        qualification: { type: "BUY", payerBindingKey },
      },
    },
    { reason: "UNKNOWN", referrerPk: "502", referrer: null },
    {
      reason: "INELIGIBLE",
      referrerPk: "503",
      referrer: { payoutScriptHex: "0014" + "cd".repeat(20), eligible: false },
    },
    {
      reason: "PAYER_UNRESOLVED",
      referrerPk: "504",
      referrer: { payoutScriptHex: "0014" + "ef".repeat(20), eligible: true },
      unresolved: true,
    },
  ];
  for (const item of cases) {
    const ledger = {
      referralBindings: new Map(),
      referrers: new Map(item.referrer ? [[item.referrerPk, item.referrer]] : []),
      mintedShares: 0,
      mintedAtomic: 0n,
      burnedAtomic: 0n,
      circulatingAtomic: 0n,
      noteCommitments: [],
      knownNoteRootHistory: [],
    };
    const events = [];
    let verifierRewardOwnerPk;
    const resolved = item.unresolved ? [] : [{ coinbase: false, prevout: { scriptHex: payerScript } }];
    await processMintTransaction({
      tx: { txid: "ac".repeat(32), inputs: [] },
      payload: {
        type: "MINT",
        referral: { referrerPk: item.referrerPk },
        requestedShares: 2,
      },
      block: { height: 5 },
      txIndex: 0,
      config,
      ledger,
      claimAware: false,
      resolved,
      events,
      verifyMint: async ({ referralRewardOwnerPk }) => {
        verifierRewardOwnerPk = referralRewardOwnerPk;
        const notes = await deriveMintNotes({
          record: {
            ...record,
            requestedShares: 2,
            referral: { ...record.referral, referrerPk: referralRewardOwnerPk },
          },
          txid: "ac".repeat(32),
          allocatedShares: 2,
          mintSoldAtomic: 0n,
          config,
        });
        return {
          ok: true,
          shares: 2,
          noteValueAtomic: notes.buyer.value,
          rewardValueAtomic: notes.referral.value,
          rewardOwnerPk: notes.referral.ownerPk,
          notes,
        };
      },
    });
    assert.equal(events[0].accepted, true, item.reason);
    assert.equal(verifierRewardOwnerPk, "0", item.reason);
    assert.equal(events[0].rewardOwnerPk, NETWORK_MINT_PARAMETERS.regtest.noReferrerRewardOwnerId, item.reason);
    assert.equal(events[0].rewardValueAtomic, (2n * REFERRAL_REWARD_ATOMIC_PER_SHARE).toString(), item.reason);
    assert.equal(events[0].rewardRole, "no_referrer", item.reason);
    assert.equal(events[0].referralIgnoredReason, item.reason);
    assert.equal(ledger.referrers.has("123"), false, item.reason);
    assert.equal(ledger.referralBindings.has(payerBindingKey), false, item.reason);
    const ignoredRewardNote = await deriveMintNotes({
      record: {
        ...record,
        requestedShares: 2,
        referral: { ...record.referral, referrerPk: "0" },
      },
      txid: "ac".repeat(32),
      allocatedShares: 2,
      mintSoldAtomic: 0n,
      config,
    });
    assert.equal(events[0].referralNoteCommitment, ignoredRewardNote.referral.commitment, item.reason);

    {
      const qualifiedLedger = {
        ...ledger,
        referralBindings: new Map(),
        referrers: new Map([["789", { payoutScriptHex: "0014" + "fe".repeat(20), eligible: true }]]),
        mintedShares: 0,
        mintedAtomic: 0n,
        burnedAtomic: 0n,
        circulatingAtomic: 0n,
        noteCommitments: [],
        knownNoteRootHistory: [],
        noteTreeRoot: undefined,
        noteTreeFrontier: undefined,
        noteTreeLeafCount: undefined,
      };
      const qualifiedEvents = [];
      await processMintTransaction({
        tx: { txid: "ad".repeat(32), inputs: [] },
        payload: {
          type: "MINT",
          referral: { referrerPk: "789" },
          requestedShares: 2,
        },
        block: { height: 6 },
        txIndex: 0,
        config,
        ledger: qualifiedLedger,
        claimAware: false,
        resolved: [{ coinbase: false, prevout: { scriptHex: payerScript } }],
        events: qualifiedEvents,
        verifyMint: async ({ referralRewardOwnerPk }) => ({
          ok: true,
          shares: 2,
          notes: {
            buyer: {
              commitment: "33",
              ownerPk: "123",
              value: "200000000000",
              credits: 10,
            },
            referral: {
              commitment: "44",
              ownerPk: referralRewardOwnerPk,
              value: (2n * REFERRAL_REWARD_ATOMIC_PER_SHARE).toString(),
              credits: 1,
            },
          },
        }),
      });
      assert.equal(qualifiedEvents[0].accepted, true, item.reason);
      assert.equal(qualifiedEvents[0].referralIgnoredReason, null, item.reason);
      assert.equal(qualifiedLedger.referralBindings.get(payerBindingKey), "789", item.reason);
      // The buyer becomes referral-eligible from this MINT, with no payout script until it registers one at CLAIM.
      assert.equal(qualifiedLedger.referrers.get("123").payoutScriptHex, null, item.reason);
      assert.equal(qualifiedLedger.referrers.get("123").eligible, true, item.reason);
    }
  }
});

test("unreferrered MINT does not depend on a configured UNREFERRED public key", async () => {
  const full = JSON.parse(
    await (await import("node:fs/promises")).readFile(new URL("../config.json", import.meta.url), "utf8"),
  );
  delete full.referral.unreferred_pk;
  delete full.referral.unreferred_view_public_key;
  const outputs = [
    { sats: full.mint.p2a_marker_sats, scriptHex: full.mint.p2a_marker_script },
    { sats: 125_000, scriptHex: full.mint.treasury_script },
    { sats: 25_000, scriptHex: full.mint.voucher_pool_script },
  ];
  const created = await createMintPayloadV4({
    requestedShares: 1,
    buyerSpendSecret: "12345",
    outputs,
    config: full,
  });
  const verified = await verifyMintTransaction({
    payload: created.payload,
    outputs,
    config: full,
    mintedShares: 0,
    mintSoldAtomic: BigInt(0) * ATOMIC_PER_SHARE,
    txid: "78".repeat(32),
  });
  assert.equal(created.hasReferrer, false);
  assert.equal(verified.ok, true);
  assert.ok(verified.rewardCommitment);
  assert.equal(verified.rewardOwnerPk, full.referral.no_referrer_reward_owner_id);
  assert.equal(verified.publicBurnAtomic, "0");
});

test("staircase MINT allocates fractional units and records exact overpayment", async () => {
  const full = JSON.parse(
    await (await import("node:fs/promises")).readFile(new URL("../config.json", import.meta.url), "utf8"),
  );
  const outputs = [
    { sats: full.mint.p2a_marker_sats, scriptHex: full.mint.p2a_marker_script },
    { sats: 205000, scriptHex: full.mint.treasury_script },
    { sats: 25000, scriptHex: full.mint.voucher_payout_script },
  ];
  const created = await createMintPayloadV4({
    requestedShares: 20,
    buyerSpendSecret: "12345",
    outputs,
    config: full,
  });
  const result = await verifyMintTransaction({
    payload: created.payload,
    outputs,
    config: full,
    mintedShares: 99,
    mintSoldAtomic: BigInt(99) * ATOMIC_PER_SHARE,
    txid: "91".repeat(32),
  });
  assert.equal(result.ok, true);
  assert.equal(result.shares, 2);
  assert.equal(result.allocatedAtomic, "1945454545454");
  assert.equal(result.noteValueAtomic, "1945454545454");
  assert.equal(result.rewardValueAtomic, "216161616161");
  assert.equal(result.overpaymentSats, 0);
  assert.equal(result.mintSoldAtomic, "91045454545454");
});

test("same-block MINTs use the preceding transaction's fractional stage position", async () => {
  const full = JSON.parse(
    await (await import("node:fs/promises")).readFile(new URL("../config.json", import.meta.url), "utf8"),
  );
  const makeMint = async ({ paymentSats, mintedShares, mintSoldAtomic, txid }) => {
    const outputs = [
      { sats: full.mint.p2a_marker_sats, scriptHex: full.mint.p2a_marker_script },
      { sats: paymentSats, scriptHex: full.mint.treasury_script },
      { sats: 25_000, scriptHex: full.mint.voucher_payout_script },
    ];
    const created = await createMintPayloadV4({
      requestedShares: 20,
      buyerSpendSecret: "12345",
      outputs,
      config: full,
    });
    return verifyMintTransaction({
      payload: created.payload,
      outputs,
      config: full,
      mintedShares,
      mintSoldAtomic,
      txid,
    });
  };
  const first = await makeMint({
    paymentSats: 205_000,
    mintedShares: 99,
    mintSoldAtomic: 99n * ATOMIC_PER_SHARE,
    txid: "94".repeat(32),
  });
  assert.equal(first.allocatedAtomic, "1945454545454");
  assert.equal(first.noteValueAtomic, "1945454545454");
  assert.equal(first.overpaymentSats, 0);
  assert.equal(first.rewardValueAtomic, "216161616161");
  assert.equal(first.mintSoldAtomic, "91045454545454");
  assert.equal(first.shares, 2);

  const second = await makeMint({
    paymentSats: 1,
    mintedShares: 100,
    mintSoldAtomic: BigInt(first.mintSoldAtomic),
    txid: "95".repeat(32),
  });
  assert.equal(second.allocatedAtomic, "9090909");
  assert.equal(second.noteValueAtomic, "9090909");
  assert.equal(second.overpaymentSats, 0);
  assert.equal(second.rewardValueAtomic, "1010101");
  assert.equal(second.mintSoldAtomic, "91045463636363");
  assert.equal(second.shares, 0);
  assert.equal(
    BigInt(first.allocatedAtomic) + BigInt(second.allocatedAtomic),
    BigInt(second.mintSoldAtomic) - 99n * ATOMIC_PER_SHARE,
  );
  assert.equal(Number(BigInt(second.mintSoldAtomic) / ATOMIC_PER_SHARE), 101);
  assert.ok(BigInt(second.mintSoldAtomic) <= BigInt(MINT_TOTAL_SHARES) * ATOMIC_PER_SHARE);
});

test("MINT at the final share boundary allocates exactly the remaining share", async () => {
  const full = JSON.parse(
    await (await import("node:fs/promises")).readFile(new URL("../config.json", import.meta.url), "utf8"),
  );
  const outputs = [
    { sats: full.mint.p2a_marker_sats, scriptHex: full.mint.p2a_marker_script },
    { sats: 40 * Number(ZSAT_PER_SHARE), scriptHex: full.mint.treasury_script },
    { sats: 25_000, scriptHex: full.mint.voucher_payout_script },
  ];
  const created = await createMintPayloadV4({ requestedShares: 20, buyerSpendSecret: "12345", outputs, config: full });
  const result = await verifyMintTransaction({
    payload: created.payload,
    outputs,
    config: full,
    mintedShares: full.mint.max_shares - 1,
    mintSoldAtomic: BigInt(full.mint.max_shares - 1) * ATOMIC_PER_SHARE,
    txid: "93".repeat(32),
  });
  assert.equal(result.ok, true);
  assert.equal(result.shares, 1);
  assert.equal(result.noteValueAtomic, ATOMIC_PER_SHARE.toString());
  assert.equal(result.overpaymentSats, 0);
});

test("zero-share MINT does not credit vouchers and counts the voucher payment as overpayment", async () => {
  const full = JSON.parse(
    await (await import("node:fs/promises")).readFile(new URL("../config.json", import.meta.url), "utf8"),
  );
  const outputs = [
    { sats: full.mint.p2a_marker_sats, scriptHex: full.mint.p2a_marker_script },
    { sats: 0, scriptHex: full.mint.treasury_script },
    { sats: 25000, scriptHex: full.mint.voucher_payout_script },
  ];
  const created = await createMintPayloadV4({
    requestedShares: 1,
    buyerSpendSecret: "12345",
    outputs,
    config: full,
  });
  const result = await verifyMintTransaction({
    payload: created.payload,
    outputs,
    config: full,
    mintedShares: full.mint.max_shares,
    mintSoldAtomic: BigInt(full.mint.max_shares) * ATOMIC_PER_SHARE,
    txid: "92".repeat(32),
  });
  assert.equal(result.ok, false);
  assert.equal(result.credits, undefined);
  assert.equal(result.overpaymentSats, 25000);
});

test("MINT v4 omits absent referral fields and fixed ciphertext length markers canonically", () => {
  const unref = { ...record, referral: { referrerPk: "0" } };
  const bytes = encodeMintPayloadV4(unref);
  assert.equal(bytes[8], 4);
  assert.equal(bytes.length, 344);
  assert.equal(decodeMintPayloadV4(bytes).referral.referrerPk, "0");
  const malformed = Buffer.from(bytes);
  malformed[273] = 2;
  assert.throws(() => decodeMintPayloadV4(malformed), /presence flag/);
});

test("MINT v4 referred payload has no fixed-ciphertext length prefixes", () => {
  const bytes = encodeMintPayloadV4(record);
  assert.equal(bytes[8], 4);
  assert.equal(bytes.length, 584);
  const decoded = decodeMintPayloadV4(bytes);
  assert.equal(decoded.referral.referrerPk, record.referral.referrerPk);
  assert.deepEqual(encodeMintPayloadV4(decoded), bytes);
});

test("formal MINT verification rejects test-scale parameters", () => {
  assert.throws(() => verifyMintTransaction({ testScaleParameters: {} }), /does not accept test scale parameters/);
});

test("MINT verification requires the exact sold position before the MINT", async () => {
  const outputs = [
    { sats: fullConfig.mint.p2a_marker_sats, scriptHex: fullConfig.mint.p2a_marker_script },
    { sats: 500_000, scriptHex: fullConfig.mint.treasury_script },
    { sats: 25_000, scriptHex: fullConfig.mint.voucher_pool_script },
  ];
  const unref = { ...record, paymentSats: "500000", referral: { ...record.referral, referrerPk: "0" }, hbody: "0" };
  unref.hbody = computeMintV4Hbody({ record: unref, outputs }).toString();
  for (const mintSoldAtomic of [undefined, null]) {
    await assert.rejects(
      verifyMintTransaction({
        payload: encodeMintPayloadV4(unref),
        outputs,
        config: fullConfig,
        mintedShares: 0,
        mintSoldAtomic,
        txid: "67".repeat(32),
      }),
      { name: "TypeError", message: "mintSoldAtomic before this MINT is required" },
    );
  }
});
