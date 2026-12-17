import { randomBytes } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { cpus } from "node:os";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { buildPoseidon } from "circomlibjs";
import { encodeGroth16Proof } from "../src/groth16-proof-binary.mjs";
import {
  createClaimOwnerProof,
  verifyClaimOwnerProof as verifyClaimOwnerProofForReplay,
} from "../src/claim-owner-proof.mjs";
import { extractMarketBlocks } from "../src/market-chain-replay.mjs";
import { replayMarketBlocksWithTestConfiguration } from "../../packages/zsat-core/src/testing/market-replay.mjs";
import { createValidatedTestConfiguration } from "../../packages/zsat-core/src/testing/test-configuration.mjs";
import {
  validateListingTerms,
  validateMultiListingBuyPayment,
  verifyTransferProof,
} from "../src/market-listing-verifier.mjs";
import { verifyMintTransactionForTesting } from "./helpers/mint-verifier-testing.mjs";
import {
  verifyFixtureListingProof,
  verifyFixtureStakeProof,
  verifyFixtureTransferProof,
} from "./helpers/fixture-proof-verifiers.mjs";
import { createTransferProofSample } from "./bench-proof-fixtures.mjs";
import { BN254_SCALAR_MODULUS } from "../../packages/zsat-core/src/params/consensus.mjs";
import { M3_V21_STATE_ROOTS } from "./replay-root-vectors.mjs";

const e2eRoot = resolve(import.meta.dirname, "..");
const fixtureDir = resolve(e2eRoot, "fixtures/m3-strict-mini-final-v21");
const verificationKeyPath = resolve(e2eRoot, "build/transfer2x2-referral/verification_key.json");
const expectedStateRoot = M3_V21_STATE_ROOTS.v2;
const replayCount = 3;
const proofRepeatCount = 9;

const config = JSON.parse(await readFile(resolve(fixtureDir, "config-mini.json"), "utf8"));
const testConfiguration = createValidatedTestConfiguration(config);
const blockFiles = (await readdir(fixtureDir))
  .filter((name) => /^chain-\d{6}\.bin$/.test(name))
  .sort()
  .map((name) => ({
    height: Number(name.match(/\d+/)[0]),
    path: resolve(fixtureDir, name),
  }));
const blocks = extractMarketBlocks(blockFiles, config.protocol.bitcoin_regtest_genesis_hash);
const blocksByHeight = new Map(blocks.map((block) => [block.height, block]));
const proofSamples = new Map();
const proofSampleSources = new Map();
const replayDurationsMs = [];
const replayBlockSamples = [];

function median(values) {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

function percentile(values, numerator, denominator) {
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.max(0, Math.ceil((sorted.length * numerator) / denominator) - 1);
  return sorted[index];
}

function proofTimer(type, context, verify, blockProofTimes) {
  return async () => {
    const start = performance.now();
    const result = await verify();
    const durationMs = performance.now() - start;
    const current = blockProofTimes.get(context.block.height) ?? [];
    current.push({ type, durationMs });
    blockProofTimes.set(context.block.height, current);
    if (result.valid === true && !proofSamples.has(type)) {
      proofSamples.set(type, {
        payload: context.payload,
      });
      proofSampleSources.set(type, `M3 v21 height ${context.block.height}`);
    }
    return result;
  };
}

function createReplayCallbacks(blockProofTimes, getActiveHeight) {
  return {
    verifyMint: async (context) =>
      verifyMintTransactionForTesting(
        {
          payload: Buffer.from(context.tx.zsat_payload_hex ?? context.tx.marketPayloadHex, "hex"),
          decodedPayload: context.payload,
          outputs: context.tx.outputs,
          config,
          mintedShares: context.mintedShares,
          mintSoldAtomic: context.mintSoldAtomic,
          txid: context.tx.txid,
          referralRewardOwnerPk: context.referralRewardOwnerPk,
          mintReferral: context.mintReferral,
        },
        testConfiguration,
      ),
    verifyStake: async (context) =>
      proofTimer("STAKE", context, () => verifyFixtureStakeProof({ payload: context.payload }), blockProofTimes)(),
    verifyTransfer: async (context) =>
      proofTimer(
        "TRANSFER",
        context,
        () => verifyFixtureTransferProof({ payload: context.payload }),
        blockProofTimes,
      )(),
    verifyClaimOwnerProof: async (context) => {
      const startedAt = performance.now();
      const valid = await verifyClaimOwnerProofForReplay({ ...context, network: "regtest" });
      const durationMs = performance.now() - startedAt;
      const height = getActiveHeight();
      if (Number.isSafeInteger(height)) {
        const current = blockProofTimes.get(height) ?? [];
        current.push({ type: "CLAIM", durationMs });
        blockProofTimes.set(height, current);
      }
      return valid;
    },
    verifyListing: async (context) => {
      const terms = validateListingTerms({
        payload: context.payload,
        outputs: context.tx.outputs,
        config,
        listingHeight: context.block.height,
        allowedRefHeights: context.allowedRefHeights,
        priceAtRefHeight: context.priceAtRefHeight,
        ruleVersion: context.ruleVersion,
      });
      if (!terms.valid) return terms;
      return proofTimer(
        "LIST",
        context,
        () => verifyFixtureListingProof({ payload: context.payload, config }),
        blockProofTimes,
      )();
    },
    verifyMultiBuy: async (context) =>
      validateMultiListingBuyPayment({
        payload: context.payload,
        tx: context.tx,
        listings: context.listings,
        config,
        referralContext: context.referralContext,
        grossSats: context.grossSats,
      }),
  };
}

async function loadSharedCircuitFixtureSamples() {
  const fixture = JSON.parse(await readFile(resolve(e2eRoot, "fixtures/stage-f1-regtest/stake-proof.json"), "utf8"));
  const signals = fixture.stakeProof.publicSignals.map(String);
  const proofPackage = {
    proof: encodeGroth16Proof(fixture.stakeProof.proof),
    nullifiers: signals.slice(0, 2),
    outputCommitments: signals.slice(2, 4),
  };
  if (!proofSamples.has("STAKE")) {
    proofSamples.set("STAKE", {
      payload: {
        stakeProof: proofPackage,
        hbody: fixture.hbody,
        noteRoot: fixture.noteRoot,
        stakeAtomic: fixture.stakeAtomic,
        changeCiphertextHex: fixture.changeCiphertextHex,
      },
    });
    proofSampleSources.set("STAKE", "stage-f1-regtest/stake-proof.json");
  }
  if (!proofSamples.has("LIST")) {
    proofSamples.set("LIST", {
      payload: {
        listingProof: proofPackage,
        hbody: fixture.hbody,
        noteRoot: fixture.noteRoot,
        vPubOutAtomic: fixture.vPubOutAtomic,
        changeCiphertextHex: fixture.changeCiphertextHex,
      },
    });
    proofSampleSources.set("LIST", "stage-f1-regtest/stake-proof.json (same circuit and LIST statement mode)");
  }
}

for (let run = 0; run < replayCount; run += 1) {
  const blockStarts = new Map();
  const blockProofTimes = new Map();
  const blockRows = new Map();
  let activeBlockHeight = null;
  const startedAt = performance.now();
  const replay = await replayMarketBlocksWithTestConfiguration(
    {
      blocks,
      config,
      claimAware: true,
      ...createReplayCallbacks(blockProofTimes, () => activeBlockHeight),
      onBlockBoundary: ({ phase, height }) => {
        if (phase === "start") {
          activeBlockHeight = height;
          blockStarts.set(height, performance.now());
        } else {
          blockRows.set(height, {
            height,
            durationMs: performance.now() - blockStarts.get(height),
            transactionCount: blocksByHeight.get(height)?.transactions.length ?? 0,
            proofs: blockProofTimes.get(height) ?? [],
          });
          activeBlockHeight = null;
        }
      },
    },
    testConfiguration,
  );
  replayDurationsMs.push(performance.now() - startedAt);
  const eventTypesByHeight = new Map();
  const eventSummariesByHeight = new Map();
  for (const event of replay.events) {
    if (!Number.isSafeInteger(event.height)) continue;
    const types = eventTypesByHeight.get(event.height) ?? {};
    types[event.type] = (types[event.type] ?? 0) + 1;
    eventTypesByHeight.set(event.height, types);
    const summaries = eventSummariesByHeight.get(event.height) ?? [];
    summaries.push({
      type: event.type,
      accepted: event.accepted,
      mintedShares: event.mintedShares,
    });
    eventSummariesByHeight.set(event.height, summaries);
  }
  for (const [height, row] of blockRows) {
    row.eventTypes = eventTypesByHeight.get(height) ?? {};
    row.eventSummaries = eventSummariesByHeight.get(height) ?? [];
  }
  replayBlockSamples.push(blockRows);
  if (replay.stateRoot !== expectedStateRoot)
    throw new Error(`M3 v21 replay ${run + 1} state root mismatch: ${replay.stateRoot}`);
  process.stdout.write(`M3 v21 replay ${run + 1}/${replayCount}: ${replayDurationsMs.at(-1).toFixed(2)} ms\n`);
}

async function repeatProofVerification(type, verify) {
  const samples = [];
  const warmup = await verify();
  if (warmup.valid !== true) {
    throw new Error(`${type} warm-up proof was not accepted: ${warmup.reason ?? "unknown reason"}`);
  }
  for (let index = 0; index < proofRepeatCount; index += 1) {
    const startedAt = performance.now();
    const result = await verify();
    samples.push(performance.now() - startedAt);
    if (result.valid !== true) throw new Error(`${type} proof verification failed during benchmark`);
  }
  return { samples, medianMs: median(samples), repetitions: samples.length };
}

const proofResults = {};
await loadSharedCircuitFixtureSamples();
proofSamples.set("TRANSFER", await createTransferProofSample(e2eRoot));
proofSampleSources.set("TRANSFER", "locally generated valid transfer2x2-referral proof");

for (const type of ["LIST", "STAKE", "TRANSFER"]) {
  const sample = proofSamples.get(type);
  if (!sample) throw new Error(`M3 v21 replay contained no valid ${type} Groth16 proof to benchmark`);
  const verify = () => {
    if (type === "LIST") return verifyFixtureListingProof({ payload: sample.payload, config });
    if (type === "STAKE") return verifyFixtureStakeProof({ payload: sample.payload });
    return verifyTransferProof({ network: "regtest", payload: sample.payload, verificationKeyPath });
  };
  proofResults[type] = await repeatProofVerification(type, verify);
}

const poseidon = await buildPoseidon();
const spendSecret = ((BigInt(`0x${randomBytes(32).toString("hex")}`) % (BN254_SCALAR_MODULUS - 1n)) + 1n).toString();
const ownerId = poseidon.F.toObject(poseidon([BigInt(spendSecret)])).toString();
const claimPayloadHash = "12345678901234567890";
const claimProof = await createClaimOwnerProof({ network: "regtest", ownerId, claimPayloadHash, spendSecret });
proofResults.CLAIM = await repeatProofVerification("CLAIM", async () => ({
  valid: await verifyClaimOwnerProofForReplay({
    network: "regtest",
    ownerId,
    claimPayloadHash,
    proof: claimProof.proof,
  }),
}));
proofSampleSources.set("CLAIM", "locally generated valid claim_owner proof");

const allBlockDurations = replayBlockSamples.flatMap((sample) => [...sample.values()].map((row) => row.durationMs));
const perHeight = new Map();
for (const sample of replayBlockSamples) {
  for (const row of sample.values()) {
    const prior = perHeight.get(row.height) ?? [];
    prior.push(row);
    perHeight.set(row.height, prior);
  }
}
const slowestBlocks = [...perHeight]
  .map(([height, rows]) => {
    const proofTypes = [...new Set(rows.flatMap((row) => row.proofs.map((proof) => proof.type)))].sort();
    const proofTimes = Object.fromEntries(
      proofTypes.map((type) => [
        type,
        median(
          rows.map((row) =>
            row.proofs.filter((proof) => proof.type === type).reduce((sum, proof) => sum + proof.durationMs, 0),
          ),
        ),
      ]),
    );
    return {
      height,
      medianMs: median(rows.map((row) => row.durationMs)),
      transactionCount: rows[0].transactionCount,
      eventTypes: rows[0].eventTypes,
      proofCounts: Object.fromEntries(
        proofTypes.map((type) => [
          type,
          median(rows.map((row) => row.proofs.filter((proof) => proof.type === type).length)),
        ]),
      ),
      proofTimesMs: proofTimes,
    };
  })
  .sort((left, right) => right.medianMs - left.medianMs || left.height - right.height)
  .slice(0, 8);
const maximumBlockSample = replayBlockSamples
  .flatMap((sample) => [...sample.values()])
  .sort((left, right) => right.durationMs - left.durationMs)[0];

const result = {
  environment: {
    node: process.version,
    platform: process.platform,
    architecture: process.arch,
    cpuCount: cpus().length,
    cpuModel: cpus()[0]?.model ?? "unknown",
  },
  m3V14: {
    blockCount: blocks.length,
    finalHeight: blocks.at(-1).height,
    stateRoot: expectedStateRoot,
    fullReplayMs: {
      repetitions: replayCount,
      samples: replayDurationsMs,
      median: median(replayDurationsMs),
    },
    perBlockMs: {
      sampleCount: allBlockDurations.length,
      median: median(allBlockDurations),
      p95: percentile(allBlockDurations, 95, 100),
      maximum: Math.max(...allBlockDurations),
      maximumSample: {
        height: maximumBlockSample.height,
        durationMs: maximumBlockSample.durationMs,
        transactionCount: maximumBlockSample.transactionCount,
        eventTypes: maximumBlockSample.eventTypes,
        eventSummaries: maximumBlockSample.eventSummaries,
        proofTypes: maximumBlockSample.proofs.map((proof) => proof.type),
      },
    },
    slowestBlocks,
  },
  groth16Verification: Object.fromEntries(
    Object.entries(proofResults).map(([type, value]) => [
      type,
      {
        repetitions: value.repetitions,
        medianMs: value.medianMs,
        sample: proofSampleSources.get(type),
      },
    ]),
  ),
};
await new Promise((resolveWrite) => process.stdout.write(`${JSON.stringify(result, null, 2)}\n`, resolveWrite));
process.exit(0);
