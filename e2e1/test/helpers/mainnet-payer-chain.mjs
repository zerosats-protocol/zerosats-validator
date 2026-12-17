// A mainnet chain whose MINTs take their payer from the origin index, as a running node's do: each transaction names
// its carrier input, and the prevouts come from the block (prevoutSource "block"). The payer is the script spent by
// the first input of the transaction that created the carrier output. Run with filled-mainnet-loader.mjs
// (mainnet-payer-chain.test.mjs), like mainnet-phase-one-chain.mjs:
//   node --import <register the loader> test/helpers/mainnet-payer-chain.mjs                 replays the fixture
//   node --import <register the loader> test/helpers/mainnet-payer-chain.mjs --write <file>  writes a new one
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setPayloadRuleVersion } from "../../../packages/zsat-core/src/encoding/payload-envelope.mjs";
import { poseidonHash } from "../../../packages/zsat-core/src/rules/note-primitives.mjs";
import { createMarketChainState } from "../../../packages/zsat-core/src/state/market-chain-state.mjs";
import { createFormalReplayCallbacks } from "../../src/formal-replay-callbacks.mjs";
import { createOriginIndexStore } from "../../node-api/origin-index-store.mjs";
import { validateNodeStartupConfiguration } from "../../node-api/network-safety.mjs";
import { filledMainnetConfig } from "./filled-mainnet-config.mjs";
import { claimPayloadHex, keyHash, mintPayload, sha } from "./mainnet-chain-payloads.mjs";
import { syntheticBlockHash } from "./payload-carrier-fixture.mjs";

const FIXTURE = new URL("../fixtures/mainnet-payer-chain.json", import.meta.url);
const config = await filledMainnetConfig();
validateNodeStartupConfiguration(config);

// As main.mjs follows the chain, with the index in memory or, given a store, on disk.
async function replay(blocks, originIndexStore) {
  const chainState = await createMarketChainState({
    config,
    claimAware: true,
    startHeight: 1,
    prevoutSource: "block",
    ...(originIndexStore ? { originIndexStore } : {}),
    ...createFormalReplayCallbacks(config),
  });
  const stateRoots = [];
  const events = [];
  const apply = async ({ height, transactions }) => {
    await chainState.apply({ height, transactions, blockHash: syntheticBlockHash(height) });
    return { stateRoot: chainState.stateRoot, events: chainState.lastBlockEvents };
  };
  for (const block of blocks) {
    const applied = await apply(block);
    stateRoots.push(applied.stateRoot);
    events.push(...applied.events);
  }
  // A reorg puts the spent carrier outputs back in the index: the same blocks give the same roots again.
  await chainState.rollbackTo(2);
  const again = [];
  for (const block of blocks.slice(2)) again.push((await apply(block)).stateRoot);
  if (JSON.stringify(again) !== JSON.stringify(stateRoots.slice(2))) throw new Error("the roots changed after a reorg");
  return {
    events: events.map((event) => ({
      txid: event.txid,
      type: event.type,
      accepted: event.accepted,
      ...(event.reason === undefined ? {} : { reason: event.reason }),
      ...(event.type !== "MINT"
        ? {}
        : {
            payerScriptHex: event.payerScriptHex,
            referralIgnoredReason: event.referralIgnoredReason,
            referralPaidSats: event.referralPaidSats,
            allocatedAtomic: event.allocatedAtomic,
          }),
    })),
    stateRoots,
    referralBindings: Object.fromEntries(chainState.ledger.referralBindings),
  };
}

async function replayOnDisk(blocks) {
  const directory = await mkdtemp(join(tmpdir(), "zsat-payer-chain-"));
  const store = await createOriginIndexStore({ path: join(directory, "origin.sqlite"), fresh: true, baseHeight: 0 });
  try {
    return await replay(blocks, store);
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
}

const REFERRER_SECRET = "123456789";
const OTHER_SECRET = "987654321";
const TAPROOT = (byte) => `5120${byte.repeat(32)}`;
const CARRIER = TAPROOT("11");
const CHANGE = keyHash("cd");
const FEE_INPUT = keyHash("ee"); // pays for the MINT itself, in input 0; it is never the payer
let sequence = 0;
const nextTxid = () => sha(`mainnet-payer-chain-${++sequence}`);
const inputOf = (scriptHex, sats = 100_000) => ({ txid: nextTxid(), vout: 0, prevout: { sats, scriptHex } });
const spend = (tx, vout) => ({ txid: tx.txid, vout, prevout: { ...tx.outputs[vout] } });

const commit = (inputs, outputs = [{ sats: 1_000, scriptHex: CARRIER }]) => ({ txid: nextTxid(), inputs, outputs });
const commitBy = (...scripts) => commit(scripts.map((script) => inputOf(script)));

let sharesSold = 0;
let buyers = 1_000;
function mint({ carrier, ownerPk = String(++buyers), referral = null, funding = FEE_INPUT }) {
  const { payloadHex, outputs } = mintPayload({ config, ownerPk, sharesSold, referral });
  sharesSold += 1;
  return {
    txid: nextTxid(),
    inputs: [inputOf(funding, 500_000_000), carrier],
    outputs,
    carrier_input_index: 1,
    zsat_payload_hex: payloadHex,
  };
}

async function register(secret, script) {
  const payloadHex = await claimPayloadHex({ secret, referrerPayoutScriptHex: script, payoutSeq: "0" });
  return {
    txid: nextTxid(),
    inputs: [inputOf(CARRIER, 10_000)],
    outputs: [{ sats: 9_000, scriptHex: CHANGE }],
    carrier_input_index: 0,
    zsat_payload_hex: payloadHex,
  };
}

async function buildChain() {
  setPayloadRuleVersion(4);
  const referrer = { ownerPk: await poseidonHash([REFERRER_SECRET]), script: keyHash("a0") };
  const other = { ownerPk: await poseidonHash([OTHER_SECRET]), script: keyHash("b0") };
  const blocks = [];
  const names = {};
  const named = (name, tx) => {
    names[name] = tx.txid;
    return tx;
  };
  const addBlock = (...transactions) => blocks.push({ height: blocks.length + 1, transactions });

  const referrerCommit = commitBy(keyHash("a9"));
  const otherCommit = commitBy(keyHash("b9"));
  addBlock(
    referrerCommit,
    named("qualifyReferrer", mint({ carrier: spend(referrerCommit, 0), ownerPk: referrer.ownerPk })),
    otherCommit,
    named("qualifyOther", mint({ carrier: spend(otherCommit, 0), ownerPk: other.ownerPk })),
  );
  addBlock(await register(REFERRER_SECRET, referrer.script), await register(OTHER_SECRET, other.script));

  // Two inputs and two carriers: both MINTs have the first input's script as payer.
  const shared = commit(
    [inputOf(keyHash("aa")), inputOf(keyHash("ab"))],
    [
      { sats: 1_000, scriptHex: CARRIER },
      { sats: 5_000, scriptHex: CHANGE },
      { sats: 1_000, scriptHex: CARRIER },
    ],
  );
  addBlock(shared, named("firstOfTwoInputs", mint({ carrier: spend(shared, 0), referral: referrer })));

  const secondInputAlone = commitBy(keyHash("ab"));
  const likeReferrer = commitBy(keyHash("a9"));
  const thirdPayer = commitBy(keyHash("ac"));
  const coinbase = commit([{ coinbase: true, txid: "00".repeat(32), vout: 0xffffffff }]);
  addBlock(
    // A later block; the payload names the other referrer, and the payer is bound to the first.
    named("boundPayer", mint({ carrier: spend(shared, 2), referral: { ...referrer, ownerPk: other.ownerPk } })),
    secondInputAlone,
    named("secondInputIsFree", mint({ carrier: spend(secondInputAlone, 0), referral: other })),
    likeReferrer,
    named("sameAsReferrer", mint({ carrier: spend(likeReferrer, 0), referral: referrer })),
    thirdPayer,
    // Input 0 of the MINT spends the bound script: it does not matter who pays for the MINT itself.
    named("ownInputIsNotPayer", mint({ carrier: spend(thirdPayer, 0), referral: other, funding: keyHash("aa") })),
    // Created before the mint start height, where the replay starts.
    named("carrierBeforeStart", mint({ carrier: inputOf(CARRIER, 1_000), referral: referrer })),
    coinbase,
    named("carrierFromCoinbase", mint({ carrier: spend(coinbase, 0), referral: referrer })),
  );

  // The first input of this commit spends a taproot output of the bound payer: the payer is that output's own script.
  const toTaproot = commit([inputOf(keyHash("aa"))], [{ sats: 50_000, scriptHex: TAPROOT("f0") }]);
  const fromTaproot = commit([spend(toTaproot, 0)]);
  addBlock(toTaproot, fromTaproot, named("taprootPayer", mint({ carrier: spend(fromTaproot, 0), referral: other })));
  return { names, referrers: { referrer, other }, blocks };
}

const [flag, target] = process.argv.slice(2);
if (flag === "--write") {
  const chain = await buildChain();
  await writeFile(target, `${JSON.stringify({ ...chain, expected: await replay(chain.blocks) }, null, 1)}\n`);
} else {
  const { blocks } = JSON.parse(await readFile(FIXTURE, "utf8"));
  const results = { memory: await replay(blocks), disk: await replayOnDisk(blocks) };
  await new Promise((resolve) => process.stdout.write(JSON.stringify(results), resolve));
}
// snarkjs keeps its curve workers running.
process.exit();
