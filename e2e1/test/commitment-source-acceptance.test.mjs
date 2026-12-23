// A note's source in a block record (txid, type, ciphertext, sourceData) comes only from the transaction whose accepted
// event created it. A rejected transaction in the same block that repeats its commitments with other payload bytes must
// change nothing a wallet scan reads. Real follower, real replay of the m4-one-fifth-v28 chain, real wallet scan.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { buildCommitmentSources, createChainFollower } from "../node-api/chain-follower.mjs";
import { notesScanView } from "../node-api/views.mjs";
import { scanNotesForViewKeys } from "../src/market-settlement-browser.mjs";
import { decodeZsatPayloadBrowser } from "../src/market-payload-browser.mjs";
import { createMarketChainStateForTesting } from "../../packages/zsat-core/src/testing/market-chain-state.mjs";
import { createValidatedTestConfiguration } from "../../packages/zsat-core/src/testing/test-configuration.mjs";
import { poseidonHash } from "../../packages/zsat-core/src/rules/note-primitives.mjs";
import { m4ReplayCallbacks, readM4Fixture } from "./helpers/m4-note-scan-fixture.mjs";
import { ruleVersionsFor } from "../../packages/zsat-core/src/params/rule-versions.mjs";

const fixture = await readM4Fixture(resolve(import.meta.dirname, "../fixtures/m4-one-fifth-v28"));
// The chain's first TRANSFER (scripts/h2_one_fifth_regtest.mjs, transfer 0): its first output goes to spend secret
// "51" with view secret 01..01, both fixed test values of the script that built the fixture.
const TRANSFER_HEIGHT = 510;
const TRANSFER_TXID = "e0cb227a247fb4d11f13718a5f3f9fdb014f32a84e3f24d88764e29376370c3e";
const RECIPIENT_VIEW_KEY = {
  index: 0,
  secretHex: "01".repeat(32),
  ownerPk: String(await poseidonHash(["51"])),
  spendSecret: "51",
};
const REFUND_HEIGHT = 712;
const VOUCHER_BUY_HEIGHT = 976;

const plain = (value) =>
  JSON.parse(JSON.stringify(value, (key, item) => (typeof item === "bigint" ? String(item) : item)));
const fakeTxid = (label) => createHash("sha256").update(`rejected copy ${label}`).digest("hex");
const commitmentLe = (commitment) => Buffer.from(BigInt(commitment).toString(16).padStart(64, "0"), "hex").reverse();
const realTransfer = fixture.blocks[TRANSFER_HEIGHT].transactions.find((tx) => tx.txid === TRANSFER_TXID);
const realPayload = decodeZsatPayloadBrowser(realTransfer.zsat_payload_hex);

// The real TRANSFER's payload under another txid, with `edit` applied to its hex, in a transaction that spends the
// coinbase output of the block it is put in (the real one's coins are spent once). Replay rejects it: its payload no
// longer matches its proof or the hbody its outputs commit to, or its nullifiers are spent.
function rejectedCopy(label, edit, height) {
  const payloadHex = edit(realTransfer.zsat_payload_hex);
  assert.notEqual(payloadHex, realTransfer.zsat_payload_hex);
  const coinbase = fixture.blocks[height].transactions[0];
  return {
    ...realTransfer,
    txid: fakeTxid(label),
    inputs: [{ ...realTransfer.inputs[1], txid: coinbase.txid, vout: 0 }],
    carrier_input_index: 0,
    zsat_payload_hex: payloadHex,
  };
}
const withOtherCiphertext = (hex) =>
  hex.replace(realPayload.ciphertextsHex[0], "ab".repeat(realPayload.ciphertextsHex[0].length / 2));
// Its two output commitments replaced by others' (little-endian field elements, as the payload carries them).
const withCommitments = (commitments) => (hex) =>
  realPayload.outputCommitments.reduce(
    (edited, own, index) =>
      edited.replace(
        commitmentLe(own).toString("hex"),
        commitmentLe(commitments[index % commitments.length]).toString("hex"),
      ),
    hex,
  );

// Follows the chain to `tipHeight` with `extra` inserted into block `height` at `position` (or nothing inserted).
async function follow(tipHeight, { height, position, extra } = {}) {
  const chain = fixture.blocks.slice(0, tipHeight + 1).map((block) => {
    const transactions = [...block.transactions];
    if (block.height === height) transactions.splice(position, 0, extra);
    return {
      ...block,
      hash: block.block_hash,
      transactions: transactions.map((tx, txIndex) => ({ ...tx, tx_index: txIndex })),
    };
  });
  const testConfiguration = createValidatedTestConfiguration(fixture.config);
  const chainState = await createMarketChainStateForTesting(
    { config: fixture.config, ...m4ReplayCallbacks(fixture.config, testConfiguration) },
    testConfiguration,
  );
  const events = new Map();
  const apply = chainState.apply;
  chainState.apply = async (block) => {
    const root = await apply(block);
    for (const event of chainState.lastBlockEvents ?? []) {
      if (event.txid) events.set(String(event.txid).toLowerCase(), [...(events.get(event.txid) ?? []), event]);
    }
    return root;
  };
  const follower = createChainFollower({
    chainState,
    network: "regtest",
    blockSource: {
      getTipHeight: async () => chain.length - 1,
      getBlockHash: async (blockHeight) => chain[blockHeight].hash,
      getMarketBlock: async (blockHeight) => chain[blockHeight],
    },
  });
  const previousWarn = console.warn;
  console.warn = () => {};
  try {
    assert.equal(await follower.sync(), tipHeight);
  } finally {
    console.warn = previousWarn;
  }
  // The pages a wallet reads, each within the node's byte budget.
  const blocks = [];
  while (blocks.length === 0 || blocks.at(-1).height < tipHeight) {
    const fromHeight = blocks.length === 0 ? 0 : blocks.at(-1).height + 1;
    const page = plain(await follower.read((snapshot) => notesScanView(snapshot, { fromHeight, limit: 10_000 })));
    assert.ok(page.blocks.length > 0);
    blocks.push(...page.blocks);
  }
  return { blocks, events };
}

const recordAt = (run, height) => run.blocks.find((block) => block.height === height);
const sourceOf = (run, height, commitment) =>
  recordAt(run, height).newCommitments.find((entry) => entry.commitment === String(commitment));
const scanFor = (run, viewKeys) =>
  scanNotesForViewKeys({
    requireCommittedRoots: false,
    blocks: run.blocks.map((block) => ({ ...block, hash: undefined, stateRoot: undefined, noteRoot: undefined })),
    viewKeys,
  });
const assertRejected = (run, txid) =>
  assert.deepEqual(
    run.events.get(txid).map((event) => event.accepted),
    run.events.get(txid).map(() => false),
  );

let reference = null;
test.before(async () => {
  reference = await follow(VOUCHER_BUY_HEIGHT);
});

test("without a copy, the recipient's wallet scan finds the first TRANSFER output", async () => {
  const source = sourceOf(reference, TRANSFER_HEIGHT, realPayload.outputCommitments[0]);
  assert.equal(source.txid, TRANSFER_TXID);
  assert.equal(source.type, "TRANSFER");
  assert.equal(source.ciphertextHex, realPayload.ciphertextsHex[0]);
  const scan = await scanFor(reference, [RECIPIENT_VIEW_KEY]);
  const note = scan.notes.find((found) => found.commitment === String(realPayload.outputCommitments[0]));
  assert.ok(note, "the recipient sees the note");
  assert.equal(note.txid, TRANSFER_TXID);
});

for (const [order, position] of [
  // Index 0 is the coinbase; the real TRANSFER is at 1.
  ["before", 1],
  ["after", 2],
]) {
  test(`a rejected TRANSFER ${order} the real one with its outputs, other ciphertext`, async () => {
    const copy = rejectedCopy(order, withOtherCiphertext, TRANSFER_HEIGHT);
    const run = await follow(TRANSFER_HEIGHT, { height: TRANSFER_HEIGHT, position, extra: copy });
    assertRejected(run, copy.txid);
    assert.equal(run.events.get(TRANSFER_TXID).at(-1).accepted, true);
    const record = recordAt(run, TRANSFER_HEIGHT);
    // The note entries are the reference's: same txid, type, ciphertext. Only the real one's position moves when the
    // copy is put before it.
    assert.deepEqual(
      record.newCommitments,
      recordAt(reference, TRANSFER_HEIGHT).newCommitments.map((entry) => ({
        ...entry,
        txIndex: position === 1 ? 2 : 1,
      })),
    );
    assert.equal(
      sourceOf(run, TRANSFER_HEIGHT, realPayload.outputCommitments[0]).ciphertextHex,
      realPayload.ciphertextsHex[0],
    );
    const scan = await scanFor(run, [RECIPIENT_VIEW_KEY]);
    const note = scan.notes.find((found) => found.commitment === String(realPayload.outputCommitments[0]));
    assert.ok(note, "the recipient still sees the note");
    assert.equal(note.txid, TRANSFER_TXID);
    assert.equal(String(note.value), String((await scanFor(reference, [RECIPIENT_VIEW_KEY])).notes[0].value));
  });
}

// Every other kind of note in the chain, each from its first block: a rejected TRANSFER at the end of that block names
// the note's commitment as its outputs. (A node follows with CLAIM-aware replay, so a MINT makes entitlements and the
// buyer's note comes from its CLAIM; a MINT note commitment is never a leaf there.)
for (const [type, height] of [
  ["CLAIM", 427],
  ["STAKE", 457],
  ["BUY", 703],
  ["REFUND", REFUND_HEIGHT],
  ["VOUCHER_BUY", VOUCHER_BUY_HEIGHT],
]) {
  test(`a rejected TRANSFER repeating a ${type} note's commitment leaves its source`, async () => {
    const expected = recordAt(reference, height);
    const entries = expected.newCommitments.filter((entry) => entry.type === type);
    assert.ok(entries.length > 0, `block ${height} has a ${type} note`);
    const copy = rejectedCopy(type, withCommitments(entries.map((entry) => entry.commitment)), height);
    const block = fixture.blocks[height];
    const run = await follow(height, { height, position: block.transactions.length, extra: copy });
    assertRejected(run, copy.txid);
    const record = recordAt(run, height);
    assert.deepEqual(record.newCommitments, expected.newCommitments);
    for (const field of ["mints", "claims", "refunds", "nullifiers"]) assert.deepEqual(record[field], expected[field]);
  });
}

// A transaction's payload counts only with an accepted event of its own type. In replay each transaction reaches only
// the processor of its payload's type, plus market anchor settlement, whose only accepted kinds (BUY sold, CANCEL
// refunded) need a BUY or CANCEL payload, so no chain gives a TRANSFER payload another accepted event: this checks
// the rule as such, with the real TRANSFER's payload and an accepted STAKE event made up for its txid.
test("a payload is read only for an accepted event of its own type", () => {
  const decoding = { maxRuleVersion: ruleVersionsFor("regtest").maxSupportedVersion };
  const sourcesFor = (events) => buildCommitmentSources(events, [], [realTransfer], null, null, decoding);
  const at = { txid: TRANSFER_TXID, txIndex: 1 };
  const own = sourcesFor([{ ...at, type: "TRANSFER", accepted: true }]);
  for (const commitment of realPayload.outputCommitments) {
    assert.equal(own.get(String(commitment)).txid, TRANSFER_TXID);
    assert.equal(typeof own.get(String(commitment)).ciphertextHex, "string");
  }
  const other = sourcesFor([
    { ...at, type: "STAKE", accepted: true },
    { ...at, type: "TRANSFER", accepted: false },
  ]);
  for (const commitment of realPayload.outputCommitments) assert.equal(other.get(String(commitment)), undefined);
  const rejected = sourcesFor([{ ...at, type: "TRANSFER", accepted: false }]);
  assert.equal(rejected.size, 0);
});
