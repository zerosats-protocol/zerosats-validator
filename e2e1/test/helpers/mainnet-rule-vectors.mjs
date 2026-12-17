// A mainnet chain with one transaction for each condition of rule version 4 that the other two fixed chains
// (mainnet-phase-one-chain.mjs, mainnet-payer-chain.mjs) do not pin. Each differs in one condition from a transaction
// that is judged the other way, so an implementation that leaves the condition out gets another root. Run with
// filled-mainnet-loader.mjs (mainnet-rule-vectors.test.mjs):
//   node --import <register the loader> test/helpers/mainnet-rule-vectors.mjs                 replays the fixture
//   node --import <register the loader> test/helpers/mainnet-rule-vectors.mjs --write <file>  writes a new one
import { readFile, writeFile } from "node:fs/promises";
import { setPayloadRuleVersion } from "../../../packages/zsat-core/src/encoding/payload-envelope.mjs";
import {
  ATOMIC_PER_ZSAT,
  BN254_SCALAR_MODULUS,
  mintReferralSats,
} from "../../../packages/zsat-core/src/params/consensus.mjs";
import { poseidonHash } from "../../../packages/zsat-core/src/rules/note-primitives.mjs";
import { createMarketChainState } from "../../../packages/zsat-core/src/state/market-chain-state.mjs";
import { encodeEnvelope, ENVELOPE_TYPES } from "../../src/exp2/envelope.mjs";
import { createClaimOwnerProof } from "../../src/claim-owner-proof.mjs";
import { createFormalReplayCallbacks } from "../../src/formal-replay-callbacks.mjs";
import { validateNodeStartupConfiguration } from "../../node-api/network-safety.mjs";
import { filledMainnetConfig } from "./filled-mainnet-config.mjs";
import { claimPayloadHex, keyHash, mintPayload, sha } from "./mainnet-chain-payloads.mjs";
import { syntheticBlockHash } from "./payload-carrier-fixture.mjs";

const FIXTURE = new URL("../fixtures/mainnet-rule-vectors.json", import.meta.url);
const config = await filledMainnetConfig();
validateNodeStartupConfiguration(config);

// The fixture leaves out the empty blocks, and `stateRoots` has the first height of every new root.
async function startChain() {
  const chainState = await createMarketChainState({
    config,
    claimAware: true,
    startHeight: 1,
    prevoutSource: "block",
    ...createFormalReplayCallbacks(config),
  });
  let height = 0;
  let lastRoot = null;
  const stateRoots = [];
  const events = [];
  return {
    ledger: chainState.ledger,
    async apply(block) {
      while (height < block.height) {
        height += 1;
        const transactions = height === block.height ? block.transactions : [];
        await chainState.apply({ height, transactions, blockHash: syntheticBlockHash(height) });
        events.push(...chainState.lastBlockEvents);
        if (chainState.stateRoot !== lastRoot) stateRoots.push([height, chainState.stateRoot]);
        lastRoot = chainState.stateRoot;
      }
    },
    expected: () => ({
      events: events.map((event) => ({
        txid: event.txid,
        type: event.type,
        accepted: event.accepted,
        ...(event.accepted ? {} : { reason: event.reason }),
        ...(event.type !== "MINT"
          ? {}
          : {
              payerScriptHex: event.payerScriptHex,
              referralIgnoredReason: event.referralIgnoredReason,
              ...(event.accepted
                ? { allocatedAtomic: event.allocatedAtomic, referralPaidSats: event.referralPaidSats }
                : {}),
            }),
      })),
      blockCount: height,
      stateRoots,
      mintCloseHeight: chainState.ledger.mintCloseHeight,
      referralBindings: Object.fromEntries(chainState.ledger.referralBindings),
    }),
  };
}

const CARRIER = `5120${"11".repeat(32)}`;
const CHANGE = keyHash("cd");
const SCRIPTS = {
  first: keyHash("a0"),
  second: keyHash("a1"),
  third: keyHash("a2"),
  other: keyHash("b0"),
  spiteful: keyHash("c0"),
};
const PRICE = 100_000; // one share in stage 1; its referral part is 10,000 sats
const ATOMIC_PER_SHARE = BigInt(config.mint.zsat_atomic_per_share);
let sequence = 0;
const nextTxid = () => sha(`mainnet-rule-vectors-${++sequence}`);
const freshScript = () => `0014${nextTxid().slice(0, 40)}`;
const inputOf = (scriptHex, sats) => ({ txid: nextTxid(), vout: 0, prevout: { sats, scriptHex } });

/** The commit transaction that `payer` funds and the MINT its output carries. `patch` writes over payload bytes. */
let buyers = 1_000;
function mint({ payer = freshScript(), ownerPk = String(++buyers), paymentSats = PRICE, shares = 1, patch, ...rest }) {
  const commit = {
    txid: nextTxid(),
    inputs: [inputOf(payer, 100_000)],
    outputs: [{ sats: 1_000, scriptHex: CARRIER }],
  };
  const { payloadHex, outputs } = mintPayload({ config, ownerPk, shares, paymentSats: BigInt(paymentSats), ...rest });
  const payload = Buffer.from(payloadHex, "hex");
  patch?.(payload);
  const inputs = [inputOf(CHANGE, 500_000_000), { txid: commit.txid, vout: 0, prevout: commit.outputs[0] }];
  const tx = { txid: nextTxid(), inputs, outputs, carrier_input_index: 1, zsat_payload_hex: payload.toString("hex") };
  return [commit, tx];
}

/** A MINT that names no referrer and leaves the referrer's part out of what the treasury gets. */
function short({ paymentSats = PRICE, ...rest } = {}) {
  const treasurySats = BigInt(paymentSats) - mintReferralSats(paymentSats).effectiveReferralSats;
  return mint({ paymentSats, ...rest, change: ({ outputs }) => (outputs[1].sats = Number(treasurySats)) });
}

function claimTransaction(payloadHex) {
  return {
    txid: nextTxid(),
    inputs: [inputOf(CARRIER, 10_000)],
    outputs: [{ sats: 9_000, scriptHex: CHANGE }],
    carrier_input_index: 0,
    zsat_payload_hex: payloadHex,
  };
}
const register = async (secret, script, payoutSeq, fields = {}) => [
  claimTransaction(await claimPayloadHex({ secret, referrerPayoutScriptHex: script, payoutSeq, ...fields })),
];
const PROOF_BYTES = [36, 292];
async function withProofOf(tx, other) {
  const payload = Buffer.from(tx.zsat_payload_hex, "hex");
  Buffer.from(other.zsat_payload_hex, "hex").copy(payload, PROOF_BYTES[0], ...PROOF_BYTES);
  return [claimTransaction(payload.toString("hex"))];
}

/**
 * A first registration of a script the encoder refuses: the statement is written from the text of section 6 of the
 * encoding document, and the script and its proof take the place of those of a payload with an allowed script.
 */
async function registerByHand(secret, script) {
  const allowed = `${script.length === 44 ? "0014" : "5120"}${"d2".repeat(script.length / 2 - 2)}`;
  const payload = Buffer.from(
    await claimPayloadHex({ secret, referrerPayoutScriptHex: allowed, payoutSeq: "0" }),
    "hex",
  );
  const statement =
    '{"domain":"ZSAT-CLAIM-v3:mainnet","fees":{"feeOutputIndex":0,"feeSats":1000},"payoutSeq":"0","records":[],' +
    `"referrerPayoutScriptHex":"${script}","ticket":{"buyerKeyIndex":"7","ownerPk":"42"}}`;
  const { proof } = await createClaimOwnerProof({
    network: "regtest",
    ownerId: await poseidonHash([secret]),
    claimPayloadHash: (BigInt(`0x${sha(statement)}`) % BN254_SCALAR_MODULUS).toString(),
    spendSecret: secret,
  });
  Buffer.from(proof).copy(payload, PROOF_BYTES[0]);
  payload.write(script, payload.indexOf(allowed, 0, "hex"), "hex");
  return [claimTransaction(payload.toString("hex"))];
}

/** A new chain. Every case is [name, transactions]; the last transaction is the one that is named. */
async function chainOfCases(names) {
  const chain = await startChain();
  const blocks = [];
  const addBlock = async (height, ...cases) => {
    const transactions = [];
    for (const [name, group] of cases) {
      transactions.push(...group);
      names[name] = group.at(-1).txid;
    }
    blocks.push({ height, transactions });
    await chain.apply(blocks.at(-1));
  };
  const leftTo = (stage) =>
    BigInt(stage) * ATOMIC_PER_SHARE * BigInt(config.mint.stage_shares) - chain.ledger.mintSoldAtomic;
  // What the rest of a stage costs at the price of that stage, rounded up.
  const costTo = (stage, price) => (leftTo(stage) * price + ATOMIC_PER_ZSAT - 1n) / ATOMIC_PER_ZSAT;
  return { chain, blocks, addBlock, leftTo, costTo };
}

/**
 * MINTs with an established referral that are more than one share at a round price: each buys with the whole payment,
 * and would buy less with what the treasury gets.
 */
async function buildReferredChain(names) {
  const REFERRER = "246813579";
  const referrerPk = await poseidonHash([REFERRER]);
  const { chain, blocks, addBlock, leftTo, costTo } = await chainOfCases(names);
  const referred = (fields) => mint({ referral: { ownerPk: referrerPk, script: SCRIPTS.first }, ...fields });
  await addBlock(1, ["qualifySecondChain", mint({ ownerPk: referrerPk })]);
  await addBlock(
    2,
    ["registerSecondChain", await register(REFERRER, SCRIPTS.first, "0")],
    // No multiple of 10: the referrer's part is 15,000 sats, rounded down.
    ["referredOddPayment", referred({ shares: 2, paymentSats: 150_009 })],
    ["referredShares", referred({ shares: 3, paymentSats: 3 * PRICE })],
    ["referredOverLimit", referred({ shares: 21, paymentSats: 2_050_000 })],
  );
  let height = 2;
  let fills = 0;
  const fill = (paymentSats) => [`referredFill${++fills}`, mint({ shares: 20, paymentSats })];
  while (leftTo(1) > 20n * ATOMIC_PER_SHARE) await addBlock(++height, fill(2_000_000));
  // What the treasury gets does not reach the end of the stage, the payment does.
  await addBlock(++height, ["referredOverStageEnd", referred({ shares: 20, paymentSats: costTo(1, 10n) + 50_000n })]);
  while (leftTo(21) > 30n * ATOMIC_PER_SHARE) {
    const size = Math.min(10, Number((leftTo(21) / ATOMIC_PER_SHARE - 10n) / 20n));
    await addBlock(++height, ...Array.from({ length: size }, () => fill(8_000_000)));
  }
  while (leftTo(21) > 20n * ATOMIC_PER_SHARE) {
    await addBlock(++height, [`referredFill${++fills}`, mint({ shares: 10, paymentSats: 4_000_000 })]);
  }
  // The exact price of the rest of the supply.
  await addBlock(++height, ["referredSellsOut", referred({ shares: 20, paymentSats: costTo(21, 40n) })]);
  await addBlock(++height, ["afterReferredSellout", mint({ paymentSats: 400_000 })]);
  return { blocks, expected: chain.expected() };
}

async function buildChain() {
  setPayloadRuleVersion(4);
  const [REFERRER, OTHER, SILENT, SMALL, SPITEFUL] = ["123456789", "987654321", "555555555", "777777777", "444444444"];
  const [referrerPk, otherPk, silentPk, smallPk, spitefulPk] = await Promise.all(
    [REFERRER, OTHER, SILENT, SMALL, SPITEFUL].map((secret) => poseidonHash([secret])),
  );
  const referrerPayer = freshScript();
  const names = {};
  const { chain, blocks, addBlock, leftTo, costTo } = await chainOfCases(names);
  const { treasury_script: treasury, voucher_pool_script: voucher, p2a_marker_script: marker } = config.mint;
  const toReferrer = (script = SCRIPTS.first) => ({ ownerPk: referrerPk, script });
  const changeOutputs = (change) => ({ change: ({ outputs }) => change(outputs) });

  await addBlock(
    1,
    ["qualifyReferrer", mint({ payer: referrerPayer, ownerPk: referrerPk })],
    ["qualifyOther", mint({ ownerPk: otherPk })],
    ["qualifySilent", mint({ ownerPk: silentPk })],
    // Two MINTs of 0.6 share each: neither is a whole share, and they are not added up.
    ["partOfShare", mint({ ownerPk: smallPk, paymentSats: 60_000 })],
    ["partOfShareAgain", mint({ ownerPk: smallPk, paymentSats: 60_000 })],
    // The price of one share without the referrer's part buys 0.9 share, which does not qualify; a payment that still
    // covers the share without it does.
    ["shortOfShare", short({ ownerPk: smallPk })],
    ["shortButWholeShare", short({ ownerPk: spitefulPk, paymentSats: 120_000 })],
  );
  const referredTo = (ownerPk, script) => mint({ referral: { ownerPk, script } });
  await addBlock(
    2,
    ["registerReferrer", await register(REFERRER, SCRIPTS.first, "0")],
    ["referredRightAfterRegistration", referredTo(referrerPk, SCRIPTS.first)],
    ["referredBeforeRegistration", referredTo(otherPk, SCRIPTS.other)],
    ["registerOther", await register(OTHER, SCRIPTS.other, "0")],
    ["registerWithoutWholeShare", await register(SMALL, SCRIPTS.third, "0")],
    ["registerAfterShort", await register(SPITEFUL, SCRIPTS.spiteful, "0")],
  );

  // The referrer confirms its own script: nothing but the named condition can refuse it. The accepted one comes first,
  // so a refused one that is accepted leaves a higher sequence.
  const confirm = (payoutSeq, feeSats = 1_000, feeOutputIndex = 0) =>
    register(REFERRER, SCRIPTS.first, payoutSeq, { fees: { feeSats, feeOutputIndex } });
  const [otherStatement] = await confirm("2", 1_001);
  const [goodStatement] = await confirm("2");
  await addBlock(
    3,
    ["claimConfirms", await confirm("1")],
    ["claimSequenceUsed", await confirm("1")],
    ["claimSequenceAhead", await confirm("3")],
    ["claimFeeTooLow", await confirm("2", 999)],
    ["claimFeeTooHigh", await confirm("2", 1_001)],
    ["claimFeeOutputMissing", await confirm("2", 1_000, 1)],
    ["claimProofOfOtherStatement", await withProofOf(goodStatement, otherStatement)],
    // A qualified owner without a script. The scripts have a length that decodes and none of the three forms.
    ["registerWitnessVersion2", await registerByHand(SILENT, `5220${"d0".repeat(32)}`)],
    ["registerShortVersion1", await registerByHand(SILENT, `5114${"d1".repeat(20)}`)],
  );

  const treasuryPays = (sats) => changeOutputs((outputs) => (outputs[1].sats = sats));
  const declaredVoucher = (payload) => payload.writeBigUInt64LE(24_999n, 25);
  const requested = (count) => ({ patch: (payload) => payload.writeUInt32LE(count, 13) });
  await addBlock(
    4,
    ["hbodyMismatch", mint({ patch: (payload) => (payload[274] ^= 1) })],
    ["markerValue", mint(changeOutputs((outputs) => (outputs[0].sats = 241)))],
    ["markerTwice", mint(changeOutputs((outputs) => outputs.push({ sats: 240, scriptHex: marker })))],
    ["markerMissing", mint(changeOutputs((outputs) => (outputs[0].scriptHex = CHANGE)))],
    ["markerNotFirst", mint(changeOutputs((outputs) => outputs.push(outputs.shift())))],
    ["voucherOutputLow", mint(changeOutputs((outputs) => (outputs[2].sats = 24_999)))],
    ["voucherOutputHigh", mint(changeOutputs((outputs) => (outputs[2].sats = 25_001)))],
    ["voucherDeclaredLow", mint({ patch: declaredVoucher })],
    ["voucherBothLow", mint({ patch: declaredVoucher, ...changeOutputs((outputs) => (outputs[2].sats = 24_999)) })],
    ["voucherTwice", mint(changeOutputs((outputs) => outputs.push({ sats: 25_000, scriptHex: voucher })))],
    // One output of the right amount and one of another: two outputs have the script.
    ["voucherPlusOtherAmount", mint(changeOutputs((outputs) => outputs.push({ sats: 600, scriptHex: voucher })))],
    ["voucherMissing", mint(changeOutputs((outputs) => (outputs[2].scriptHex = CHANGE)))],
    ["requestsNone", mint(requested(0))],
    ["requestsTooMany", mint(requested(2_101))],
    ["requestsAll", mint(requested(2_100))],
    ["requestsOverLimit", mint({ shares: 21, paymentSats: 21 * PRICE })],
    [
      "otherAsset",
      mint({
        change: ({ record }) => {
          Object.assign(record, { assetId: 1, envelope: encodeEnvelope({ type: ENVELOPE_TYPES.MINT, assetId: 1 }) });
        },
      }),
    ],
    ["treasuryShort", mint(treasuryPays(PRICE - 1))],
    ["treasuryOver", mint(treasuryPays(PRICE + 1))],
    ["treasuryShortOfPart", mint(treasuryPays(PRICE - 10_001))],
    ["treasuryOverPart", mint(treasuryPays(PRICE - 9_999))],
    ["treasuryTwice", mint(changeOutputs((outputs) => outputs.push({ sats: PRICE, scriptHex: treasury })))],
    ["treasuryPlusOtherAmount", mint(changeOutputs((outputs) => outputs.push({ sats: 600, scriptHex: treasury })))],
    ["treasuryMissing", mint(changeOutputs((outputs) => (outputs[1].scriptHex = CHANGE)))],
    ["partBelowMinimum", mint({ paymentSats: 5_459, ...treasuryPays(5_459 - 545) })],
    ["partAtMinimum", mint({ paymentSats: 5_460, ...treasuryPays(5_460 - 546) })],
    // Too small for a referrer's part: valid with all of it for the treasury.
    ["belowMinimum", mint({ paymentSats: 5_459 })],
    ["belowMinimumNamed", mint({ paymentSats: 5_459, referral: toReferrer(), ...treasuryPays(5_459) })],
  );

  // A MINT that pays the referrer correctly, except for what its name says. None of the first group binds its payer.
  const boundPayer = freshScript();
  const referred = (fields = {}) => mint({ referral: toReferrer(), ...fields });
  const part = { sats: 10_000, scriptHex: SCRIPTS.first };
  await addBlock(
    5,
    ["partShort", referred(changeOutputs((outputs) => (outputs[3].sats = 9_999)))],
    ["partOver", referred(changeOutputs((outputs) => (outputs[3].sats = 10_001)))],
    ["partTwice", referred(changeOutputs((outputs) => outputs.push(part)))],
    [
      "partSplit",
      referred(changeOutputs((outputs) => outputs.splice(3, 1, { ...part, sats: 5_000 }, { ...part, sats: 5_000 }))),
    ],
    // Exactly one output has the referrer's script and the right amount, but two have the script.
    ["partPlusOtherAmount", referred(changeOutputs((outputs) => outputs.push({ ...part, sats: 600 })))],
    ["partAfterOtherAmount", referred(changeOutputs((outputs) => outputs.splice(3, 0, { ...part, sats: 600 })))],
    ["partMissing", referred(changeOutputs((outputs) => outputs.splice(3, 1)))],
    ["shortWithoutReferrer", short()],
    ["partToOtherScript", referred(changeOutputs((outputs) => (outputs[3].scriptHex = CHANGE)))],
    ["partWithFullTreasury", referred(treasuryPays(PRICE))],
    ["unknownReferrer", referred({ referral: { ownerPk: "42", script: SCRIPTS.first } })],
    ["referrerWithoutScript", referred({ referral: { ownerPk: silentPk, script: SCRIPTS.first } })],
    ["selfOwnerKey", referred({ ownerPk: referrerPk })],
    ["selfQualifyingPayer", referred({ payer: referrerPayer })],
    ["selfPayoutScript", referred({ payer: SCRIPTS.first })],
    ["referred", referred({ payer: boundPayer })],
    // The payer is bound to the referrer, whose owner key buys: the other referrer the payload names does not count.
    [
      "boundSelf",
      referred({ payer: boundPayer, ownerPk: referrerPk, referral: { ownerPk: otherPk, script: SCRIPTS.other } }),
    ],
    // Here the part is paid to the referrer itself, and nothing but the owner key makes it a self-referral.
    ["boundSelfPaid", referred({ payer: boundPayer, ownerPk: referrerPk })],
    ["boundPaysNamed", referred({ payer: boundPayer, referral: { ownerPk: otherPk, script: SCRIPTS.other } })],
    ["boundPaysNobody", short({ payer: boundPayer })],
  );

  // 144 blocks from the first registration (block 2) to a change, and from a change to the next one.
  await addBlock(
    145,
    ["changeTooSoon", await register(REFERRER, SCRIPTS.second, "2")],
    // Made like registerWitnessVersion2, with an allowed script.
    ["registerWitnessVersion1", await registerByHand(SILENT, `5120${"d0".repeat(32)}`)],
  );
  // A referrer can change its script to the payer's own before the MINT confirms. That makes it a self-referral, so the
  // buyer loses the referrer's part; the script the MINT pays is still an accepted one.
  const victim = freshScript();
  await addBlock(
    146,
    ["change", await register(REFERRER, SCRIPTS.second, "2")],
    ["changeToPayerScript", await register(SPITEFUL, victim, "1")],
    ["payerScriptTaken", mint({ payer: victim, referral: { ownerPk: spitefulPk, script: SCRIPTS.spiteful } })],
  );
  await addBlock(
    289,
    ["previousScriptLastBlock", referred()],
    [
      "partToBothScripts",
      referred(changeOutputs((outputs) => outputs.push({ sats: 10_000, scriptHex: SCRIPTS.second }))),
    ],
    [
      "partPlusOtherToPrevious",
      referred({
        referral: toReferrer(SCRIPTS.second),
        ...changeOutputs((outputs) => outputs.push({ sats: 600, scriptHex: SCRIPTS.first })),
      }),
    ],
    ["selfPreviousScript", referred({ payer: SCRIPTS.first, referral: toReferrer(SCRIPTS.second) })],
    ["changeAgainTooSoon", await register(REFERRER, SCRIPTS.third, "3")],
  );
  await addBlock(
    290,
    ["previousScriptTooLate", referred()],
    ["formerScriptIsFree", referred({ payer: SCRIPTS.first, referral: toReferrer(SCRIPTS.second) })],
    ["changeAgain", await register(REFERRER, SCRIPTS.third, "3")],
    ["previousScriptSameBlock", referred({ referral: toReferrer(SCRIPTS.second) })],
    ["scriptBeforePrevious", referred()],
  );

  // Into stage 2, whose price of 11 sats leaves a position that is no whole number of sats, and over its end: the cost
  // of the last part of the stage is rounded up before the rest of the payment buys in stage 3.
  const left = () => leftTo(2);
  let fills = 0;
  while (left() > 19n * ATOMIC_PER_SHARE) {
    await addBlock(291 + fills, [`fill${++fills}`, mint({ shares: 20, paymentSats: 2_050_001 })]);
  }
  const floorCost = (left() * 11n) / ATOMIC_PER_ZSAT;
  if (floorCost * ATOMIC_PER_ZSAT === left() * 11n) throw new Error("the end of stage 2 costs a whole number of sats");
  let height = 291 + fills;
  await addBlock(height, ["overStageEnd", mint({ shares: 20, paymentSats: floorCost + 50_000n })]);

  // In stage 3 a share costs 120,000 sats. Without the referrer's part the limit of 20 shares is reached, then not.
  await addBlock(
    ++height,
    ["shortOverLimit", short({ shares: 21, paymentSats: 2_700_000 })],
    ["shortUnderLimit", short({ shares: 20, paymentSats: 2_400_000 })],
  );
  while (leftTo(3) > 19n * ATOMIC_PER_SHARE) {
    await addBlock(++height, [`fill${++fills}`, mint({ shares: 20, paymentSats: 2_400_000 })]);
  }
  // The payment reaches stage 4, what the treasury gets does not. The next MINT starts where that one ended.
  await addBlock(
    ++height,
    ["shortOfStageEnd", short({ shares: 20, paymentSats: (costTo(3, 12n) * 21n) / 20n })],
    // Buys the end of stage 3 and goes on in stage 4; had the MINT before it counted in full, all of it at stage 4.
    ["afterShort", mint({ shares: 2, paymentSats: 125_000 })],
  );
  while (leftTo(4) > 10n * ATOMIC_PER_SHARE) {
    await addBlock(++height, [`fill${++fills}`, mint({ shares: 10, paymentSats: 1_300_000 })]);
  }
  await addBlock(++height, [
    "shortOverStageEnd",
    short({ shares: 20, paymentSats: (costTo(4, 13n) * 10n) / 9n + 100_000n }),
  ]);

  // To the end of the supply, where a share costs 400,000 sats.
  while (leftTo(21) > 30n * ATOMIC_PER_SHARE) {
    const group = [];
    const groupSize = Math.min(10, Number((leftTo(21) / ATOMIC_PER_SHARE - 10n) / 20n));
    while (group.length < groupSize) group.push([`fill${++fills}`, mint({ shares: 20, paymentSats: 8_000_000 })]);
    await addBlock(++height, ...group);
  }
  const rest = leftTo(21);
  if (rest > 20n * ATOMIC_PER_SHARE) throw new Error("one MINT cannot buy the rest of the supply");
  await addBlock(++height, ["shortOfSellout", short({ shares: 20, paymentSats: costTo(21, 40n) })]);
  await addBlock(
    ++height,
    ["shortSellsOut", short({ shares: 20, paymentSats: (costTo(21, 40n) * 10n) / 9n + 1_000n })],
    ["afterSelloutSameBlock", mint({ paymentSats: 400_000 })],
  );
  await addBlock(++height, ["afterSellout", mint({ paymentSats: 400_000 })]);
  return {
    names,
    chains: { rules: { blocks, expected: chain.expected() }, referred: await buildReferredChain(names) },
  };
}

const [flag, target] = process.argv.slice(2);
if (flag === "--write") {
  await writeFile(target, `${JSON.stringify(await buildChain(), null, 1)}\n`);
} else {
  const { chains } = JSON.parse(await readFile(FIXTURE, "utf8"));
  const results = {};
  for (const [name, { blocks }] of Object.entries(chains)) {
    const chain = await startChain();
    for (const block of blocks) await chain.apply(block);
    results[name] = chain.expected();
  }
  await new Promise((resolve) => process.stdout.write(JSON.stringify(results), resolve));
}
// snarkjs keeps its curve workers running.
process.exit();
