// Mainnet launches in two phases: until phase two opens, only MINT and the registration-only CLAIM are accepted. The
// replays run the regtest network with staged launch phases, because a mainnet replay needs the launch parameters.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { encodeMintPayloadV5, computeMintV4Hbody } from "../src/mint-payload-v3.mjs";
import { encodeEnvelope, ENVELOPE_TYPES } from "../src/exp2/envelope.mjs";
import { verifyMarketReplayMint } from "../src/market-chain-replay.mjs";
import { computeClaimPayloadHash, encodeClaimPayload } from "../src/claim-payload.mjs";
import { createClaimOwnerProof, claimOwnerProofVerifierFor } from "../src/claim-owner-proof.mjs";
import { poseidonHash } from "../../packages/zsat-core/src/rules/note-primitives.mjs";
import {
  PHASE_TWO_BLOCKERS,
  assertMainnetLaunchPhase,
  isPhaseTwoOpen,
  isPhaseTwoOpenForWallet,
  launchPhaseFor,
  launchPhaseStatusField,
} from "../../packages/zsat-core/src/params/launch-phase.mjs";
import {
  NETWORK_MARKET_PARAMETERS,
  NETWORK_UPGRADE_PARAMETERS,
  upgradeGuardianEndHeight,
} from "../../packages/zsat-core/src/params/consensus.mjs";
import { PAYLOAD_TYPES, RESERVED_PAYLOAD_TYPES } from "../../packages/zsat-core/src/encoding/payload-envelope.mjs";
import { ruleVersionsFor } from "../../packages/zsat-core/src/params/rule-versions.mjs";
import { marketOpenRequirement } from "../../packages/zsat-core/src/state/market-open-status.mjs";
import { buildStatusView, createStatusViewRaw } from "../../packages/zsat-core/src/status-view-raw.mjs";
import { statusView } from "../node-api/views.mjs";
import { verifyNodeEndpointAgreement } from "../wallet-api/node-discovery.mjs";
import { payloadRuleVersionForBuild } from "../wallet-api/payload-rule-guard.mjs";
import { ruleDocumentsStatusField } from "../../packages/zsat-core/src/rules/rule-documents.mjs";
import { setWalletNetwork } from "../wallet-api/wallet-network.mjs";
import { buildClaim, buildReferrerRegistration } from "../wallet-api/index.mjs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openOpeningHeightRecord } from "../node-api/opening-height-record.mjs";
import {
  createMarketChainStateForTesting,
  replayMarketBlocksForTesting,
  rollbackMarketBlocksForTesting,
} from "./helpers/market-replay-testing.mjs";
import { REFERRER_NOW, REFERRER_OLD, btcConfig } from "./helpers/mint-referral-btc-fixture.mjs";

const { payloads: PHASE_TWO_PAYLOADS } = JSON.parse(
  await fs.readFile(new URL("./fixtures/phase-two-payloads.json", import.meta.url), "utf8"),
);
const config = await btcConfig();
const ONE_SHARE_SATS = 100_000;
const SECRET = "123456789";
const OWNER = await poseidonHash([SECRET]);
const FUNDING = `0014${"a9".repeat(20)}`;
const sha = (value) => createHash("sha256").update(value).digest("hex");
let txSequence = 0;
// Header bytes 5-6 are the rule version.
function withHeaderVersion(payloadHex, version) {
  const payload = Buffer.from(payloadHex, "hex");
  payload.writeUInt16LE(version, 5);
  return payload.toString("hex");
}
const nextTxid = () => sha(`launch-phase-${++txSequence}`);
// The replays run regtest's rule version 1, so phase two opens under it here; on mainnet it needs version 5.
const staged = (phaseTwoOpeningHeight, phaseTwoRuleVersion = 1) => ({
  staged: true,
  phaseTwoOpeningHeight,
  phaseTwoRuleVersion,
});

function mintTx() {
  const outputs = [
    { sats: config.mint.p2a_marker_sats, scriptHex: config.mint.p2a_marker_script },
    { sats: ONE_SHARE_SATS, scriptHex: config.mint.treasury_script },
    { sats: 25_000, scriptHex: config.mint.voucher_pool_script },
  ];
  const record = {
    requestedShares: 1,
    paymentSats: String(ONE_SHARE_SATS),
    voucherSats: "25000",
    buyerPk: OWNER,
    buyerViewPk: Buffer.alloc(32, 1),
    buyerCiphertext: Buffer.alloc(176, 2),
    referral: { referrerPk: "0" },
    encodingVersion: 5,
    hbody: "0",
    envelope: encodeEnvelope({ type: ENVELOPE_TYPES.MINT, assetId: 0 }),
  };
  record.hbody = computeMintV4Hbody({ record, outputs }).toString();
  return {
    txid: nextTxid(),
    inputs: [{ txid: nextTxid(), vout: 0, prevout: { sats: 50_000_000_000, scriptHex: FUNDING } }],
    outputs,
    zsat_payload_hex: encodeMintPayloadV5(record).toString("hex"),
  };
}

// A transaction with `payloadHex` and a 1,000 sat fee, which the CLAIMs below declare.
function payloadTx(payloadHex) {
  return {
    txid: nextTxid(),
    inputs: [{ txid: nextTxid(), vout: 0, prevout: { sats: 10_000, scriptHex: FUNDING } }],
    outputs: [{ sats: 9_000, scriptHex: FUNDING }],
    zsat_payload_hex: payloadHex,
  };
}

async function claimPayloadHex(fields) {
  const payload = {
    type: "CLAIM",
    version: 3,
    records: [],
    ticket: { ownerPk: "42", buyerKeyIndex: "7" },
    fees: { feeSats: 1000, feeOutputIndex: 0 },
    proofs: [],
    ...fields,
  };
  const claimPayloadHash = computeClaimPayloadHash(payload, { network: "regtest" });
  const proof = await createClaimOwnerProof({
    network: "regtest",
    ownerId: OWNER,
    claimPayloadHash,
    spendSecret: SECRET,
  });
  payload.proofs.push({ ownerId: OWNER, proof });
  return encodeClaimPayload(payload).toString("hex");
}

const registration = (script, payoutSeq = "0") => claimPayloadHex({ referrerPayoutScriptHex: script, payoutSeq });

function replayOptions({ launchPhase, shares = 10, durationBlocks = 100 }) {
  const mint = { ...config.mint, max_shares: shares, lock_duration_blocks: durationBlocks, mint_start_height: 1 };
  return {
    config: { ...config, mint },
    claimAware: true,
    // The verifier insists on the real mint size; only the replay counts down the small one.
    verifyMint: (mintContext) => verifyMarketReplayMint({ ...mintContext, config }),
    verifyClaimOwnerProof: claimOwnerProofVerifierFor("regtest"),
    ...(launchPhase === undefined ? {} : { launchPhase }),
  };
}

const replay = (blocks, options) => replayMarketBlocksForTesting({ ...replayOptions(options), ...options, blocks });
const eventFor = (result, tx) => result.events.find((event) => event.txid === tx.txid);
// A CANCEL of nothing and other payloads without effect leave no event.
const isPhaseRefusal = (event) => /: not open before phase two$/.test(event?.reason ?? "");

test("only mainnet and its rehearsal are staged, and their phase two has no opening height", () => {
  for (const network of ["mainnet", "rehearsal"]) {
    assert.deepEqual(launchPhaseFor(network), { staged: true, phaseTwoOpeningHeight: null, phaseTwoRuleVersion: 5 });
  }
  for (const network of ["regtest", "signet"]) {
    assert.deepEqual(launchPhaseFor(network), {
      staged: false,
      phaseTwoOpeningHeight: null,
      phaseTwoRuleVersion: null,
    });
  }
  assert.throws(() => launchPhaseFor(undefined), { name: "TypeError" });
});

test("before phase two every other type is refused by its type, with no state change", async () => {
  // Every active type but MINT and CLAIM has a sample, so a type added later needs one too.
  const reserved = new Set(RESERVED_PAYLOAD_TYPES);
  const phaseTwoTypes = Object.entries(PAYLOAD_TYPES).filter(
    ([name, id]) => !reserved.has(id) && name !== "MINT" && name !== "CLAIM",
  );
  assert.deepEqual(Object.keys(PHASE_TWO_PAYLOADS).sort(), phaseTwoTypes.map(([name]) => name).sort());

  for (const [type, { payloadHex }] of Object.entries(PHASE_TWO_PAYLOADS)) {
    const tx = payloadTx(payloadHex);
    const withTx = await replay([{ height: 1, transactions: [tx] }], { launchPhase: staged(null) });
    assert.equal(eventFor(withTx, tx).accepted, false);
    assert.equal(eventFor(withTx, tx).reason, `${type}: not open before phase two`);
    const plain = { ...tx, zsat_payload_hex: undefined };
    const without = await replay([{ height: 1, transactions: [plain] }], { launchPhase: staged(null) });
    assert.equal(withTx.stateRoot, without.stateRoot, type);
    const unstaged = await replay([{ height: 1, transactions: [tx] }], {});
    assert.equal(isPhaseRefusal(eventFor(unstaged, tx)), false, type);
  }
});

test("a type that is not open costs the node no proof check", async () => {
  const mint = mintTx();
  const records = [{ recordId: sha(Buffer.from(`${mint.txid}:buyer`)) }];
  const claim = payloadTx(await claimPayloadHex({ records }));
  const proofChecks = async (launchPhase) => {
    let checks = 0;
    const verifyClaimOwnerProof = async () => {
      checks += 1;
      return true;
    };
    const blocks = [
      { height: 1, transactions: [mint] },
      { height: 2, transactions: [claim] },
    ];
    await replay(blocks, { launchPhase, shares: 1, verifyClaimOwnerProof });
    return checks;
  };
  assert.equal(await proofChecks(staged(2)), 1);
  assert.equal(await proofChecks(staged(3)), 0);
});

test("phase one accepts MINT and the registration-only CLAIM, and refuses a CLAIM with records", async () => {
  const mint = mintTx();
  const register = payloadTx(await registration(REFERRER_NOW));
  const records = [{ recordId: sha(Buffer.from(`${mint.txid}:buyer`)) }];
  const claimRecords = payloadTx(await claimPayloadHex({ records }));
  const claimAndRegister = payloadTx(
    await claimPayloadHex({ records, referrerPayoutScriptHex: REFERRER_OLD, payoutSeq: "1" }),
  );
  const result = await replay(
    [
      { height: 1, transactions: [mint] },
      { height: 2, transactions: [register] },
      { height: 3, transactions: [claimRecords, claimAndRegister] },
    ],
    { launchPhase: staged(null), shares: 1 },
  );
  assert.equal(result.ledger.mintCloseHeight, 1);
  assert.equal(eventFor(result, mint).accepted, true, eventFor(result, mint).reason);
  assert.equal(eventFor(result, register).accepted, true, eventFor(result, register).reason);
  assert.equal(result.ledger.referrers.get(OWNER).payoutScriptHex, REFERRER_NOW);
  for (const tx of [claimRecords, claimAndRegister]) {
    assert.equal(eventFor(result, tx).reason, "CLAIM: not open before phase two");
  }
});

test("an undecodable payload keeps its own reason in phase one", async () => {
  const tx = payloadTx(`${PHASE_TWO_PAYLOADS.TRANSFER.payloadHex}00`);
  const result = await replay([{ height: 1, transactions: [tx] }], { launchPhase: staged(null) });
  assert.equal(eventFor(result, tx).accepted, false);
  assert.equal(isPhaseRefusal(eventFor(result, tx)), false);
});

// Whether a CANCEL in each block is judged by type alone. The block's last transaction is asked, after any MINT in it.
async function openHeights({ launchPhase, mintHeight, shares, durationBlocks, from, to }) {
  const blocks = [];
  const probes = [];
  for (let height = 1; height <= to; height += 1) {
    const transactions = height === mintHeight ? [mintTx()] : [];
    if (height >= from) {
      const before = payloadTx(PHASE_TWO_PAYLOADS.CANCEL.payloadHex);
      const after = payloadTx(PHASE_TWO_PAYLOADS.CANCEL.payloadHex);
      transactions.unshift(before);
      transactions.push(after);
      probes.push([height, before, after]);
    }
    blocks.push({ height, transactions });
  }
  const result = await replay(blocks, { launchPhase, shares, durationBlocks });
  const open = [];
  for (const [height, before, after] of probes) {
    const refused = [before, after].map((tx) => isPhaseRefusal(eventFor(result, tx)));
    assert.equal(refused[0], refused[1], `one answer for all of block ${height}`);
    if (!refused[0]) open.push(height);
  }
  return { open, mintCloseHeight: result.ledger.mintCloseHeight };
}

test("phase two opens at its opening height when the mint sold out before it", async () => {
  const result = await openHeights({
    launchPhase: staged(6),
    mintHeight: 3,
    shares: 1,
    durationBlocks: 20,
    from: 2,
    to: 8,
  });
  assert.deepEqual(result, { open: [6, 7, 8], mintCloseHeight: 3 });
});

test("an opening height reached during the mint waits for the sell-out block to pass", async () => {
  const result = await openHeights({
    launchPhase: staged(2),
    mintHeight: 5,
    shares: 1,
    durationBlocks: 20,
    from: 1,
    to: 8,
  });
  assert.deepEqual(result, { open: [6, 7, 8], mintCloseHeight: 5 });
});

test("an opening height reached during a mint that times out waits for the timeout block to pass", async () => {
  const launchPhase = staged(2);
  const result = await openHeights({ launchPhase, mintHeight: 3, shares: 2, durationBlocks: 6, from: 1, to: 10 });
  assert.deepEqual(result, { open: [8, 9, 10], mintCloseHeight: 7 });
  // Block 7 can still hold a MINT, so the two phases never share a block.
  const last = mintTx();
  const atClose = await replay([{ height: 7, transactions: [last] }], { launchPhase, shares: 2, durationBlocks: 6 });
  assert.equal(eventFor(atClose, last).accepted, true, eventFor(atClose, last).reason);
});

test("without an opening height phase two never opens, however late", () => {
  const isOpen = (launchPhase, height, mintCloseHeight) =>
    isPhaseTwoOpen(launchPhase, { height, mintCloseHeight, ruleVersion: 1 });
  assert.equal(isOpen(staged(null), Number.MAX_SAFE_INTEGER, 1), false);
  assert.equal(isOpen(staged(10), Number.MAX_SAFE_INTEGER, null), false);
  assert.equal(isOpen(staged(1), 10, 1), true);
  for (const height of ["1", 1.5, 0, -1, true, 1n, undefined, Number.NaN, Number.NEGATIVE_INFINITY]) {
    assert.equal(isOpen(staged(height), 10, 1), false, String(height));
  }
});

test("version 4 never opens phase two, whatever the opening height, and version 5 does", async () => {
  const opening = staged(2, 5);
  const isOpen = (launchPhase, ruleVersion) =>
    isPhaseTwoOpen(launchPhase, { height: 10, mintCloseHeight: 1, ruleVersion });
  for (const ruleVersion of [1, 3, 4, "5", null, undefined]) {
    assert.equal(isOpen(opening, ruleVersion), false, String(ruleVersion));
  }
  assert.equal(isOpen(opening, 5), true);
  assert.throws(() => isOpen(staged(2, null), 5), { message: "a staged network names phase two's rule version" });
  assert.equal(isOpen(launchPhaseFor("signet"), 1), true);

  const runs = { launchPhase: opening, ruleVersions: ruleVersionsFor("mainnet"), shares: 1 };
  const payloads = Object.entries(PHASE_TWO_PAYLOADS).map(([type, { payloadHex }]) => [
    type,
    payloadTx(withHeaderVersion(payloadHex, 4)),
  ]);
  const empty = [1, 2, 3].map((height) => ({ height, transactions: [] }));
  const result = await replay([...empty, { height: 200, transactions: payloads.map(([, tx]) => tx) }], {
    ...runs,
    durationBlocks: 1,
  });
  assert.equal(result.ledger.mintCloseHeight, 2);
  for (const [type, tx] of payloads) {
    assert.equal(eventFor(result, tx).reason, `${type}: not open before phase two`);
  }
});

test("a rollback across the opening height judges each block again by its own height", async () => {
  const mint = mintTx();
  const records = [{ recordId: sha(Buffer.from(`${mint.txid}:buyer`)) }];
  const claim = payloadTx(await claimPayloadHex({ records }));
  const launchPhase = staged(4);
  const options = { launchPhase, shares: 1 };
  const early = { height: 3, transactions: [claim] };
  const atOpening = { height: 4, transactions: [claim] };
  const start = [
    { height: 1, transactions: [mint] },
    { height: 2, transactions: [] },
  ];
  const blocks = [...start, { height: 3, transactions: [] }, atOpening];
  const tip = await replay(blocks, options);
  assert.equal(eventFor(tip, claim).accepted, true, eventFor(tip, claim).reason);

  const rolledBack = await rollbackMarketBlocksForTesting({
    ...replayOptions(options),
    launchPhase,
    blocks,
    rollbackToHeight: 2,
    initialLedger: tip.ledger,
    initialNodeLedger: tip.nodeLedger,
  });
  const retained = await replay(start, options);
  assert.equal(rolledBack.stateRoot, retained.stateRoot);
  const base = () => ({ initialLedger: rolledBack.ledger, initialNodeLedger: rolledBack.nodeLedger });
  // The same CLAIM one block before the opening is refused and stays available for the opening block.
  const reorged = await replay([early, atOpening], { ...options, ...base() });
  assert.deepEqual(
    reorged.events.filter((event) => event.txid === claim.txid).map(({ height, accepted }) => [height, accepted]),
    [
      [3, false],
      [4, true],
    ],
  );
  assert.equal(reorged.stateRoot, tip.stateRoot);
});

// A node runs as main.mjs runs it: it opens the record, replays from the mint start, and records each block it follows.
test("a node upgraded after the opening height has, once released, the other nodes' root in every block", async (t) => {
  const directory = await fs.mkdtemp(join(tmpdir(), "zsv-late-upgrade-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const opening = 4;
  const mint = mintTx();
  const records = [{ recordId: sha(Buffer.from(`${mint.txid}:buyer`)) }];
  const blocks = [
    { height: 1, transactions: [mint] },
    { height: 2, transactions: [payloadTx(await registration(REFERRER_NOW))] },
    { height: 3, transactions: [payloadTx(PHASE_TWO_PAYLOADS.CANCEL.payloadHex)] },
    { height: 4, transactions: [payloadTx(await claimPayloadHex({ records }))] },
    { height: 5, transactions: [] },
    { height: 6, transactions: [payloadTx(await registration(REFERRER_OLD, "1"))] },
  ];
  const run = async (name, openingHeight, replayFor = null) => {
    const record = await openOpeningHeightRecord({
      filePath: join(directory, name),
      network: "mainnet",
      openingHeight,
      replayFor,
      fs,
      log: () => {},
    });
    const options = replayOptions({ launchPhase: staged(openingHeight), shares: 1 });
    const chainState = await createMarketChainStateForTesting({ ...options, startHeight: 1 });
    const roots = [];
    for (const block of blocks) roots.push(await chainState.apply(block));
    await record.recordProcessed(chainState.height);
    return roots;
  };
  const alwaysOnline = await run("online.json", opening);
  const late = await run("late.json", null);
  // Up to the opening height nothing shows it; from the first phase two transaction on every root differs.
  assert.deepEqual(late.slice(0, opening - 1), alwaysOnline.slice(0, opening - 1));
  for (let index = opening - 1; index < blocks.length; index += 1) {
    assert.notEqual(late[index], alwaysOnline[index], `block ${index + 1}`);
  }
  await assert.rejects(run("late.json", opening), { code: "OPENING_HEIGHT_CHANGED" });
  assert.deepEqual(await run("late.json", opening, opening), alwaysOnline);
  assert.deepEqual(await run("late.json", opening), alwaysOnline);
});

test("a copied registration CLAIM registers its owner's script, once", async () => {
  const mint = mintTx();
  const payloadHex = await registration(REFERRER_NOW);
  // Another transaction, with another carrier and funding, carries the owner's payload first.
  const copy = payloadTx(payloadHex);
  const original = payloadTx(payloadHex);
  const options = { launchPhase: staged(null) };
  const mined = await replay([{ height: 1, transactions: [mint] }], options);
  const on = ({ ledger, nodeLedger }) => ({ ...options, initialLedger: ledger, initialNodeLedger: nodeLedger });
  const copied = await replay([{ height: 2, transactions: [copy, original] }], on(mined));
  assert.equal(eventFor(copied, copy).accepted, true, eventFor(copied, copy).reason);
  assert.equal(eventFor(copied, original).accepted, false);
  const entry = copied.ledger.referrers.get(OWNER);
  assert.deepEqual([entry.payoutScriptHex, entry.payoutSeq, entry.registrationHeight], [REFERRER_NOW, "1", 2]);

  // Only the recorded txid differs from what the owner's own transaction would have registered.
  const own = await replay([{ height: 2, transactions: [original] }], on(mined));
  const { payoutRegistration: copiedBy, ...copiedEntry } = entry;
  const { payoutRegistration: ownBy, ...ownEntry } = own.ledger.referrers.get(OWNER);
  assert.deepEqual(copiedEntry, ownEntry);
  assert.deepEqual([copiedBy.txid, ownBy.txid], [copy.txid, original.txid]);

  // The copy cannot be used again, and a copy with another script or another declared fee is refused.
  const again = payloadTx(payloadHex);
  assert.equal(eventFor(await replay([{ height: 200, transactions: [again] }], on(copied)), again).accepted, false);
  const changedScript = payloadTx(payloadHex.replaceAll(REFERRER_NOW, REFERRER_OLD));
  assert.notEqual(changedScript.zsat_payload_hex, payloadHex);
  const otherFee = payloadTx(payloadHex);
  otherFee.outputs[0].sats -= 1;
  for (const tx of [changedScript, otherFee]) {
    const refused = await replay([{ height: 2, transactions: [tx] }], on(mined));
    assert.equal(eventFor(refused, tx).accepted, false);
    assert.equal(refused.ledger.referrers.get(OWNER).payoutScriptHex ?? null, null);
  }
});

test("a registration its owner gave up on can still be confirmed by someone else, until another one is", async () => {
  const mint = mintTx();
  const options = { launchPhase: staged(null) };
  const mined = await replay([{ height: 1, transactions: [mint] }], options);
  const on = ({ ledger, nodeLedger }) => ({ ...options, initialLedger: ledger, initialNodeLedger: nodeLedger });
  const abandoned = payloadTx(await registration(REFERRER_OLD));
  const wanted = payloadTx(await registration(REFERRER_NOW));
  const revived = await replay([{ height: 2, transactions: [abandoned, wanted] }], on(mined));
  assert.equal(revived.ledger.referrers.get(OWNER).payoutScriptHex, REFERRER_OLD);
  assert.equal(eventFor(revived, wanted).accepted, false);
  const inTime = await replay([{ height: 2, transactions: [wanted, abandoned] }], on(mined));
  assert.equal(inTime.ledger.referrers.get(OWNER).payoutScriptHex, REFERRER_NOW);
  assert.equal(eventFor(inTime, abandoned).accepted, false);
});

test("a staged node reports its phase; the test networks' status has no such field", async () => {
  assert.deepEqual(launchPhaseStatusField(launchPhaseFor("signet"), { height: 5, mintCloseHeight: 1 }), {});
  // Version 5 from block 7 on, as a release activates it at the opening height.
  const ruleVersionAt = (height) => (height >= 7 ? 5 : 4);
  const at = (height, opening) =>
    launchPhaseStatusField(staged(opening, 5), { height, mintCloseHeight: 3, ruleVersionAt }).launchPhase;
  assert.deepEqual(at(5, null), { phase: 1, phaseTwoOpeningHeight: null, openAtNextBlock: false });
  assert.deepEqual(at(5, 7), { phase: 1, phaseTwoOpeningHeight: 7, openAtNextBlock: false });
  assert.deepEqual(at(6, 7), { phase: 1, phaseTwoOpeningHeight: 7, openAtNextBlock: true });
  assert.deepEqual(at(7, 7), { phase: 2, phaseTwoOpeningHeight: 7, openAtNextBlock: true });
  assert.deepEqual(at(5, 5), { phase: 1, phaseTwoOpeningHeight: 5, openAtNextBlock: false });

  const { ledger, nodeLedger, stateRoot } = await replay([{ height: 1, transactions: [mintTx()] }], {
    launchPhase: staged(2),
    shares: 1,
  });
  const snapshot = {
    ledger,
    nodeLedger,
    height: 1,
    stateRoot,
    blockRecords: new Map([[1, { hash: "11".repeat(32) }]]),
  };
  const expected = { phase: 1, phaseTwoOpeningHeight: 2, openAtNextBlock: true };
  const view = (options) => statusView(snapshot, { network: "regtest", proofKeySha256: {}, ...options });
  assert.deepEqual(view({ launchPhase: staged(2) }).launchPhase, expected);
  assert.equal(Object.hasOwn(view({}), "launchPhase"), false);
  const raw = (options) => createStatusViewRaw({ ...snapshot, network: "regtest", ...options });
  assert.deepEqual(raw({ launchPhase: staged(2) }).launchPhase, expected);
  assert.equal(Object.hasOwn(raw({}), "launchPhase"), false);
  const walletConfig = { protocol: { network: "regtest" } };
  const forWallet = (options) => buildStatusView(raw(options), { network: "regtest", config: walletConfig });
  assert.deepEqual(forWallet({ launchPhase: staged(2) }).launchPhase, expected);
  assert.equal(Object.hasOwn(forWallet({}), "launchPhase"), false);
  // Regtest runs version 1 here, so neither view calls a phase two open that needs version 5.
  for (const report of [view, raw]) {
    assert.equal(report({ launchPhase: staged(2, 5) }).launchPhase.openAtNextBlock, false);
  }
});

test("a wallet needs its own opening height, the node's word and a version of phase two", () => {
  const reported = { phase: 1, phaseTwoOpeningHeight: 7, openAtNextBlock: true };
  const own = (phaseTwoOpeningHeight) => staged(phaseTwoOpeningHeight, 5);
  assert.equal(isPhaseTwoOpenForWallet(own(7), reported, 5), true);
  assert.equal(isPhaseTwoOpenForWallet(own(7), reported, 4), false);
  assert.equal(isPhaseTwoOpenForWallet(own(7), reported, undefined), false);
  assert.equal(isPhaseTwoOpenForWallet(own(7), { ...reported, openAtNextBlock: false }, 5), false);
  assert.equal(isPhaseTwoOpenForWallet(own(8), reported, 5), false);
  assert.equal(isPhaseTwoOpenForWallet(own(null), { ...reported, phaseTwoOpeningHeight: null }, 5), false);
  assert.equal(isPhaseTwoOpenForWallet(own(7), undefined, 5), false);
  assert.equal(isPhaseTwoOpenForWallet(launchPhaseFor("signet"), undefined, 3), true);
});

test("a mainnet wallet builds only MINT and registrations, whatever the node reports", async (t) => {
  t.after(() => setWalletNetwork("regtest"));
  const view = {
    ruleVersion: 4,
    upgrade: { status: "CURRENT", quietPeriod: false },
    launchPhase: { phase: 2, phaseTwoOpeningHeight: 1, openAtNextBlock: true },
    ...ruleDocumentsStatusField("mainnet"),
  };
  setWalletNetwork("mainnet");
  for (const operation of ["TRANSFER", "LIST", "BUY", "CANCEL", "CLAIM", "STAKE", "UNSTAKE", "VOUCHER_BUY"]) {
    assert.throws(() => payloadRuleVersionForBuild(view, operation), { code: "PHASE_TWO_NOT_OPEN" }, operation);
  }
  assert.equal(payloadRuleVersionForBuild(view, "MINT"), 4);
  await assert.rejects(async () => buildClaim({ statusView: view, recordIds: ["1"] }), { code: "PHASE_TWO_NOT_OPEN" });
  // A registration passes the phase check and stops at its next one.
  const registrationError = await buildReferrerRegistration({
    statusView: view,
    referrerPayoutScriptHex: REFERRER_NOW,
    registrationOwnerId: OWNER,
  }).catch((error) => error);
  assert.ok(registrationError instanceof Error);
  assert.notEqual(registrationError.code, "PHASE_TWO_NOT_OPEN");
  setWalletNetwork("signet");
  assert.equal(payloadRuleVersionForBuild({ ...view, ruleVersion: 3, launchPhase: undefined }, "TRANSFER"), 3);
});

test("a mainnet wallet leaves out nodes that name another opening height or other rule documents", async (t) => {
  t.after(() => setWalletNetwork("regtest"));
  const agree = (openingHeights, changes = {}) => {
    let index = 0;
    return verifyNodeEndpointAgreement({
      endpoints: openingHeights.map((_, node) => ({
        stakeId: sha(String(node)),
        apiUrl: `https://node${node}.example`,
      })),
      cryptoApi: { getRandomValues: (target) => target.fill(0) },
      fetchImpl: async () => {
        const node = index++;
        const phaseTwoOpeningHeight = openingHeights[node];
        const launchPhase = { phase: 1, phaseTwoOpeningHeight, openAtNextBlock: false };
        const body = {
          height: 101,
          stateRoot: "ab".repeat(32),
          ruleVersion: 4,
          upgrade: { status: "CURRENT", quietPeriod: false },
          ...ruleDocumentsStatusField("mainnet"),
          ...changes[node],
          ...(phaseTwoOpeningHeight === "unreported" ? {} : { launchPhase }),
        };
        return { ok: true, json: async () => body };
      },
    });
  };
  setWalletNetwork("mainnet");
  const same = await agree([null, null, null]);
  assert.deepEqual([same.comparedNodes, same.allCurrent, same.tradeable], [3, true, true]);
  const other = await agree([null, 900_000, "unreported"]);
  assert.deepEqual([other.comparedNodes, other.allCurrent, other.tradeable], [1, false, false]);
  const { ruleDocuments } = ruleDocumentsStatusField("mainnet");
  const otherRules = await agree([null, null, null], {
    1: { ruleDocuments: { ...ruleDocuments, ruleHash: "a3".repeat(32) } },
    2: { ruleDocuments: { ...ruleDocuments, parameterHash: "a3".repeat(32) } },
  });
  assert.deepEqual([otherRules.comparedNodes, otherRules.allCurrent, otherRules.tradeable], [1, false, false]);
  setWalletNetwork("signet");
  assert.equal((await agree([null, 900_000, "unreported"])).comparedNodes, 3);
});

test("the launch guard checks mainnet's phases and refuses an opening height while a blocker is left", () => {
  const check = (launchPhase, options = {}) =>
    assertMainnetLaunchPhase(launchPhase, { mintStartHeight: 1_000, blockers: [], ...options });
  assert.equal(check(staged(null)), true);
  assert.equal(check(staged(null), { mintStartHeight: null }), true);
  assert.equal(check(staged(1_001)), true);
  assert.throws(() => check(launchPhaseFor("signet")), { message: "MAINNET_LAUNCH_PARAMETER_INVALID: staged" });
  for (const height of [1_000, 0, -1, 1_001.5, "1001", undefined, Number.NaN]) {
    assert.throws(() => check(staged(height)), {
      message: "MAINNET_LAUNCH_PARAMETER_INVALID: phaseTwoOpeningHeight",
    });
  }
  assert.throws(() => check(staged(1_001), { mintStartHeight: null }), {
    message: "MAINNET_LAUNCH_PARAMETER_INVALID: phaseTwoOpeningHeight",
  });
  const real = { mintStartHeight: 1_000 };
  assert.equal(assertMainnetLaunchPhase(staged(null), real), true);
  if (PHASE_TWO_BLOCKERS.length > 0) {
    assert.throws(() => assertMainnetLaunchPhase(staged(1_001), real), { message: /^MAINNET_PHASE_TWO_BLOCKED: / });
  }
});

// The rules are asked, not only the list: an entry removed while its rule still runs out during the wait fails here,
// and so does a fixed rule whose entry is still listed. The fix is expected to take `phaseTwoOpeningHeight` with the
// parameters below; adapt the call if it takes it elsewhere.
test("PHASE_TWO_BLOCKERS lists the periods that run out while the network waits for phase two", () => {
  const mintStartHeight = 1_000;
  const mintCloseHeight = 2_000;
  const phaseTwoOpeningHeight = 200_000; // later than both periods, counted from the mint
  const market = { ...NETWORK_MARKET_PARAMETERS.mainnet, phaseTwoOpeningHeight };
  const guardian = { mintStartHeight, mintSoldOutHeight: mintCloseHeight, phaseTwoOpeningHeight };
  const guardianBlocks = NETWORK_UPGRADE_PARAMETERS.mainnet.guardianBlocksAfterSoldOut;
  const expired = [
    ...(marketOpenRequirement(market, mintCloseHeight, phaseTwoOpeningHeight).fallbackActive ? ["market-open"] : []),
    ...(upgradeGuardianEndHeight("mainnet", guardian) < phaseTwoOpeningHeight + guardianBlocks ? ["guardian"] : []),
  ];
  const listed = ["market-open", "guardian"].filter((period) =>
    PHASE_TWO_BLOCKERS.some((blocker) => blocker.includes(period)),
  );
  assert.deepEqual(listed, expired);
});

// No rule can be asked yet, because this one is not decided: whoever removes the entry replaces this test with one of
// the decided rule.
test("PHASE_TWO_BLOCKERS still lists the undecided voting rule for a time with few staked nodes", () => {
  assert.equal(
    PHASE_TWO_BLOCKERS.filter((blocker) => /voting rule for a time with few staked/.test(blocker)).length,
    1,
  );
});
