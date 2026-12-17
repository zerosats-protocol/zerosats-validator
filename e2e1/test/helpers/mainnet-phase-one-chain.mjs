// Two mainnet chains of phase one under the parameters filled-mainnet-loader.mjs fills in: the same first blocks, then
// one chain sells out and the other reaches the last block of the mint. Run with that loader
// (mainnet-formal-replay.test.mjs).
//   node --import <register the loader> test/helpers/mainnet-phase-one-chain.mjs                 replays the fixture
//   node --import <register the loader> test/helpers/mainnet-phase-one-chain.mjs --write <file>  writes a new one
// The fixture is fixed: the release that opens phase two must replay it to the same root in every block. A new one has
// other roots, because its proofs and transaction ids are new. The roots also depend on the launch parameters. Those
// are the loader's own whatever the source has, so filling in mainnet's real ones does not change the roots: never
// write a new fixture for that.
import { readFile, writeFile } from "node:fs/promises";
import { setPayloadRuleVersion } from "../../../packages/zsat-core/src/encoding/payload-envelope.mjs";
import { poseidonHash } from "../../../packages/zsat-core/src/rules/note-primitives.mjs";
import { createFormalReplayCallbacks } from "../../src/formal-replay-callbacks.mjs";
import { validateNodeStartupConfiguration } from "../../node-api/network-safety.mjs";
import { filledMainnetConfig } from "./filled-mainnet-config.mjs";
import { claimPayloadHex, keyHash, mintPayload, sha } from "./mainnet-chain-payloads.mjs";
import { replayMarketBlocks } from "./market-replay-testing.mjs";

const FIXTURE = new URL("../fixtures/mainnet-phase-one-chain.json", import.meta.url);
const config = await filledMainnetConfig();
validateNodeStartupConfiguration(config);

// The fixture leaves out the empty blocks; they are replayed too, because some (the end of a voucher period) change the
// root. `stateRoots` has the first height of every new root, which fixes the root of every block.
function withEmptyBlocks(blocks) {
  const byHeight = new Map(blocks.map((block) => [block.height, block]));
  const lastHeight = blocks.at(-1).height;
  return Array.from({ length: lastHeight }, (_, index) => {
    const height = index + 1;
    return byHeight.get(height) ?? { height, transactions: [] };
  });
}

async function replay(blocks) {
  const { events, ledger, nodeLedger, stateRoots } = await replayMarketBlocks({
    blocks: withEmptyBlocks(blocks),
    config,
    claimAware: true,
    ...createFormalReplayCallbacks(config),
  });
  return {
    events: events.map(({ txid, type, accepted, reason, referralPaidSats }) => ({
      txid,
      type,
      accepted,
      ...(accepted ? {} : { reason }),
      ...(referralPaidSats === undefined ? {} : { referralPaidSats }),
    })),
    blockCount: stateRoots.length,
    stateRoots: stateRoots
      .filter(({ stateRoot }, index) => stateRoot !== stateRoots[index - 1]?.stateRoot)
      .map(({ height, stateRoot }) => [height, stateRoot]),
    mintCloseHeight: ledger.mintCloseHeight,
    noteCommitments: ledger.noteCommitments.length,
    referrerScripts: [...ledger.referrers.values()].map(({ payoutScriptHex }) => payoutScriptHex ?? null),
    stakes: nodeLedger.stakes.size,
  };
}

const REFERRER_SECRET = "123456789";
const OTHER_SECRET = "987654321";
const LATE_SECRET = "555555555";
const UNQUALIFIED_SECRET = "777777777";
const SCRIPTS = { first: keyHash("a0"), second: keyHash("a1"), other: keyHash("b1"), late: keyHash("c1") };
let sequence = 0;
const nextTxid = () => sha(`mainnet-phase-one-${++sequence}`);

function transaction(payloadHex, outputs, payer, sats) {
  return {
    txid: nextTxid(),
    inputs: [{ txid: nextTxid(), vout: 0, prevout: { sats, scriptHex: payer } }],
    outputs,
    zsat_payload_hex: payloadHex,
  };
}

let sharesSold = 0;
function mint({ ownerPk, payer, shares = 1, referral = null, counted = true }) {
  const { payloadHex, outputs } = mintPayload({ config, ownerPk, shares, sharesSold, referral });
  if (counted) sharesSold += shares;
  return transaction(payloadHex, outputs, payer, 500_000_000_000);
}

async function claim(fields) {
  const change = keyHash("cd");
  return transaction(await claimPayloadHex(fields), [{ sats: 9_000, scriptHex: change }], change, 10_000);
}

const register = (secret, script, payoutSeq = "0") => claim({ secret, referrerPayoutScriptHex: script, payoutSeq });
// Header bytes 5-6 are the rule version; the header is outside every statement a payload proves.
const headerWith = (payloadHex, version) => {
  const payload = Buffer.from(payloadHex, "hex");
  payload.writeUInt16LE(version, 5);
  return payload.toString("hex");
};
const withRuleVersion = (tx, version) => ({ ...tx, zsat_payload_hex: headerWith(tx.zsat_payload_hex, version) });

async function phaseTwoTransactions(mintTxid) {
  const { payloads } = JSON.parse(await readFile(new URL("../fixtures/phase-two-payloads.json", import.meta.url)));
  const change = keyHash("cd");
  const outputs = [{ sats: 9_000, scriptHex: change }];
  return [
    ...Object.values(payloads).map(({ payloadHex }) => transaction(headerWith(payloadHex, 4), outputs, change, 10_000)),
    await claim({ secret: REFERRER_SECRET, records: [{ recordId: sha(`${mintTxid}:buyer`) }] }),
  ];
}

// A sequence number used before and one too high, an owner without a MINT, a protocol script, and a change too soon
// after the last one.
const refusedRegistrations = async () => [
  await register(REFERRER_SECRET, SCRIPTS.second, "0"),
  await register(REFERRER_SECRET, SCRIPTS.second, "2"),
  await register(UNQUALIFIED_SECRET, keyHash("d1")),
  await register(OTHER_SECRET, config.mint.treasury_script),
  await register(REFERRER_SECRET, SCRIPTS.second, "1"),
];

async function buildChains() {
  setPayloadRuleVersion(4);
  const referrerPk = await poseidonHash([REFERRER_SECRET]);
  const otherPk = await poseidonHash([OTHER_SECRET]);
  const latePk = await poseidonHash([LATE_SECRET]);
  const buyer = (index) => ({ ownerPk: String(1_000 + index), payer: keyHash("aa") });
  const referred = (script) => mint({ ...buyer(1), payer: keyHash("ab"), referral: { ownerPk: referrerPk, script } });

  const qualify = mint({ ownerPk: referrerPk, payer: keyHash("a9") });
  const shared = [
    {
      height: 1,
      transactions: [
        qualify,
        mint({ ownerPk: otherPk, payer: keyHash("b9") }),
        mint({ ownerPk: latePk, payer: keyHash("c9") }),
      ],
    },
    { height: 2, transactions: [await register(REFERRER_SECRET, SCRIPTS.first)] },
    {
      height: 3,
      transactions: [
        referred(SCRIPTS.first),
        withRuleVersion(mint({ ...buyer(2), counted: false }), 3),
        withRuleVersion(await register(OTHER_SECRET, SCRIPTS.other), 3),
      ],
    },
    { height: 4, transactions: await phaseTwoTransactions(qualify.txid) },
    { height: 5, transactions: await refusedRegistrations() },
    { height: 150, transactions: [await register(REFERRER_SECRET, SCRIPTS.second, "1")] },
    { height: 151, transactions: [referred(SCRIPTS.second)] },
  ];
  const afterClose = async (height) => ({
    height,
    transactions: [
      mint({ ...buyer(3), counted: false }),
      await register(LATE_SECRET, SCRIPTS.late),
      ...(await phaseTwoTransactions(qualify.txid)),
    ],
  });

  const lastMintHeight = config.mint.mint_start_height + config.mint.lock_duration_blocks;
  const timedOut = [
    ...shared,
    { height: lastMintHeight, transactions: [mint({ ...buyer(4), counted: false })] },
    await afterClose(lastMintHeight + 1),
  ];

  const fills = [];
  while (sharesSold < config.mint.max_shares) {
    fills.push(mint({ ...buyer(5), shares: Math.min(20, config.mint.max_shares - sharesSold) }));
  }
  const overfull = { ...fills.at(-1), txid: nextTxid(), inputs: [{ ...fills.at(-1).inputs[0], txid: nextTxid() }] };
  const soldOut = [
    ...shared,
    { height: 152, transactions: fills.slice(0, -1) },
    { height: 153, transactions: [fills.at(-1), overfull, await register(OTHER_SECRET, SCRIPTS.other)] },
    await afterClose(154),
  ];
  return { timedOut, soldOut };
}

const [flag, target] = process.argv.slice(2);
if (flag === "--write") {
  const chains = {};
  for (const [name, blocks] of Object.entries(await buildChains())) {
    chains[name] = { blocks, expected: await replay(blocks) };
  }
  await writeFile(target, `${JSON.stringify({ chains }, null, 1)}\n`);
} else {
  const { chains } = JSON.parse(await readFile(FIXTURE, "utf8"));
  const results = {};
  for (const [name, { blocks }] of Object.entries(chains)) results[name] = await replay(blocks);
  await new Promise((resolve) => process.stdout.write(JSON.stringify(results), resolve));
}
// snarkjs keeps its curve workers running.
process.exit();
