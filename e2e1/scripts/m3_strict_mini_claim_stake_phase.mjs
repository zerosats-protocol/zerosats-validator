import { carrierWitnessBytes as estimateCarrierWitnessBytes } from "../wallet-api/proof-carrier.mjs";
import { regtestRuleState } from "./lib/regtest-rule-state.mjs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { pubSchnorr } from "@scure/btc-signer/utils.js";
import {
  buildClaim,
  prepareClaim,
  buildStake,
  prepareStake,
  buildDigest,
  planFunding,
  setWalletNetwork,
} from "../wallet-api/index.mjs";
import { payloadCarrier } from "../wallet-api/shared.mjs";
import { bytesHex, createDigestPayloadBrowser } from "../src/market-payload-browser.mjs";
import { signNodeDigest } from "../src/node-signatures.mjs";
import { createValidatedTestConfiguration } from "../../packages/zsat-core/src/testing/test-configuration.mjs";
import { planClaimGroups, runClaims } from "./m3_strict_mini_claim_stake_claims.mjs";
import { checkDownTestBurn } from "./helpers/m3-price-test-reserve.mjs";
import {
  MAX_PRICE_DOWN_TICKS_PER_WINDOW,
  PRICE_DOWN_WINDOW_BLOCKS,
} from "../../packages/zsat-core/src/params/consensus.mjs";
import { writeStep2aEvidence } from "./m3_strict_mini_claim_stake_report.mjs";
import { MIN_VALID_NODES_TO_OPEN, OPEN_WARMUP_BLOCKS } from "../../packages/zsat-core/src/params/consensus.mjs";
import { M3_STRICT_MINI_TEST_PARAMETERS as TEST } from "./m3-strict-mini-test-parameters.mjs";
import { readJsonFixture, writeJsonFixture } from "./lib/fixture-json.mjs";
import { deriveMintOneTimeKeyFromSeed } from "../src/market-settlement-browser.mjs";
import { loadVerificationKey } from "../src/verification-keys.mjs";
import { buildAndBroadcastStake } from "./m3_strict_mini_stake_builder.mjs";
import { countValidMarketNodes } from "../../packages/zsat-core/src/state/node-ledger.mjs";
import {
  root,
  fixtureDir,
  datadir,
  rpcPort,
  configPath,
  checkpointPath,
  keyFixture,
  InfrastructureError,
  secret,
  rpc,
  mine,
  walletScript,
  fundingCoins,
  broadcast,
  snapshot,
  replay,
  restartCore,
  acceptedEvent,
  rpcReady,
  debugTail,
  setMinerAddress,
  shutdown,
} from "./m3_strict_mini_claim_stake_support.mjs";
import { finishScript, reportScriptError } from "./lib/script-exit.mjs";

// M3_PRICE_RESERVE_PLAN_ONLY=1: a read-only rehearsal. It replays the MINT checkpoint, prints the entitlements and the
// planned CLAIM split with the step-2c price-test reservation and checks, and exits without invalidating or mining
// blocks and without writing fixtures (it only starts the node and loads the wallet).
const planOnly = process.env.M3_PRICE_RESERVE_PLAN_ONLY === "1";
function printPriceReservePlan({ config, mintState, ownerSecrets }) {
  const noReferrerOwnerId = config.referral.no_referrer_reward_owner_id;
  const owners = new Map();
  for (const row of mintState.pendingEntitlements) {
    if (row.claimed) continue;
    const entry = owners.get(row.ownerId) ?? { rows: 0, atomic: 0n, recoverable: ownerSecrets.has(row.ownerId) };
    entry.rows += 1;
    entry.atomic += BigInt(row.valueAtomic);
    owners.set(row.ownerId, entry);
  }
  const plan = planClaimGroups({ config, mintState, noReferrerOwnerId, ownerSecrets });
  // The down test lists one tick below the price the up test leaves: one tick down, within E1's limit per window.
  const burn = checkDownTestBurn({
    marketPrice: plan.reserve.upPrice,
    lowPriceListingShareBps: TEST.lowPriceListingShareBps,
  });
  const summary = {
    unclaimedEntitlementsByOwner: [...owners].map(([ownerId, entry]) => ({
      ownerId: ownerId === String(noReferrerOwnerId) ? `${ownerId} (no-referrer owner)` : ownerId,
      rows: entry.rows,
      atomic: entry.atomic.toString(),
      recoverable: entry.recoverable,
    })),
    openingPrice: plan.openingPrice,
    priceTests: {
      upPrice: plan.reserve.upPrice,
      downPrice: plan.reserve.downPrice,
      upAtomic: plan.reserve.upAtomic.toString(),
      downAtomic: plan.reserve.downAtomic.toString(),
      totalAtomic: plan.reserve.totalAtomic.toString(),
      reservedRows: plan.reservedRows.length,
      reservedAtomic: plan.reservedAtomic.toString(),
      downBurnBps: burn.burnBps.toString(),
      // The down test moves the price one tick, against E1's limit (consensus enforces it on the chain).
      e1: `the down test moves 1 tick; E1 allows ${MAX_PRICE_DOWN_TICKS_PER_WINDOW} per ${PRICE_DOWN_WINDOW_BLOCKS}`,
    },
    claimGroups: plan.claimGroups.map((group) => ({
      records: group.length,
      atomic: group.reduce((sum, row) => sum + BigInt(row.valueAtomic), 0n).toString(),
    })),
  };
  console.log(JSON.stringify(summary, null, 2));
}

let infrastructureFailure = false;
let exitCode = 0;
try {
  await mkdir(fixtureDir, { recursive: true });
  await rpcReady();
  const checkpoint = await readJsonFixture(checkpointPath);
  const stepOneReport = await readJsonFixture(join(fixtureDir, "step-1-report.json"));
  const chainTip = await rpc("getblockcount");
  if (!planOnly && chainTip > checkpoint.height) {
    const firstDiscardedBlock = await rpc("getblockhash", [checkpoint.height + 1]);
    await rpc("invalidateblock", [firstDiscardedBlock]);
    await restartCore();
  }
  const activeHash = await rpc("getblockhash", [checkpoint.height]);
  if (activeHash !== checkpoint.blockHash) throw new Error("MINT checkpoint does not match the active regtest chain");
  const loadedWallets = await rpc("listwallets");
  if (!loadedWallets.includes("z1-mini")) await rpc("loadwallet", ["z1-mini"]);
  let walletInfo = await rpc("getwalletinfo", [], "z1-mini");
  for (let attempt = 0; walletInfo.scanning && attempt < 300; attempt++) {
    await new Promise((resolveWait) => setTimeout(resolveWait, 500));
    walletInfo = await rpc("getwalletinfo", [], "z1-mini");
  }
  if (walletInfo.scanning) throw new Error("z1-mini wallet scan did not complete within 150 seconds");

  const config = await readJsonFixture(configPath);
  setWalletNetwork(config.protocol.network);
  config.mint.lock_duration_blocks = TEST.lockDurationBlocks;
  config.market.min_valid_nodes_to_open = MIN_VALID_NODES_TO_OPEN;
  config.market.open_warmup_blocks = OPEN_WARMUP_BLOCKS;
  if (!planOnly) await writeJsonFixture(configPath, config);
  config.market.min_valid_nodes_to_open = TEST.marketMinimumNodes;
  config.market.open_warmup_blocks = TEST.marketWarmupBlocks;
  if (!planOnly) await writeJsonFixture(configPath, config);
  const testConfiguration = createValidatedTestConfiguration(config);
  const mintReplay = await replay(checkpoint.blocks, config, testConfiguration);
  const acceptedMints = mintReplay.events.filter((event) => event.type === "MINT" && event.accepted);
  const expectedMintTxids = new Set(checkpoint.mintTxids);
  const replayedMintTxids = new Set(acceptedMints.map((event) => event.txid));
  if (
    acceptedMints.length !== expectedMintTxids.size ||
    [...expectedMintTxids].some((txid) => !replayedMintTxids.has(txid))
  ) {
    const diagnostics = {
      eventCount: mintReplay.events.length,
      acceptedMintCount: acceptedMints.length,
      expectedMintCount: expectedMintTxids.size,
      rejected: mintReplay.events.filter((event) => event.type === "MINT" && !event.accepted).slice(0, 3),
    };
    throw new Error(`step-1 replay did not accept all checkpoint MINT transactions: ${JSON.stringify(diagnostics)}`);
  }
  checkpoint.stateRoot = mintReplay.stateRoot;
  if (!planOnly) await writeJsonFixture(checkpointPath, checkpoint);
  const step1ReportPath = join(fixtureDir, "step-1-report.json");
  const step1Report = await readJsonFixture(step1ReportPath);
  step1Report.stateRoot = mintReplay.stateRoot;
  step1Report.testParameters = {
    ...(step1Report.testParameters ?? {}),
    lockDurationBlocks: TEST.lockDurationBlocks,
  };
  step1Report.checkpointRootUpdateReason =
    "铸造期测试规模改为 520 块，经 createValidatedTestConfiguration 校验；mintCloseHeight 变化使状态根更新。第 1 步 123 笔 MINT 仍全部接受。";
  if (!planOnly) await writeJsonFixture(step1ReportPath, step1Report);
  const mintState = {
    ...mintReplay.state,
    pendingEntitlements: [...mintReplay.ledger.pendingEntitlements.values()],
    closeHeight: mintReplay.state.mintCloseHeight,
  };
  const mintReplayForClaims = { ...mintReplay, state: mintState };
  const closeHeight = mintState.closeHeight;
  const claimVk = await loadVerificationKey(
    "claim-owner",
    join(root, "build/claim-owner/verification_key.json"),
    "regtest",
  );
  const stakeVk = await loadVerificationKey(
    "transfer2x2-referral",
    join(root, "build/transfer2x2-referral/verification_key.json"),
    "regtest",
  );
  const tip = await rpc("getblockcount");
  const ownerWallet = await walletScript(19);
  const carrierPubkey = Buffer.from(pubSchnorr(secret(37))).toString("hex");
  setMinerAddress(ownerWallet.address);
  if (!planOnly && tip < closeHeight) await mine(closeHeight - tip);

  const seedKeys = keyFixture.testOnlyPrivateKeysHex;
  const ownerSecrets = new Map();
  ownerSecrets.set(String(config.referral.no_referrer_reward_owner_id), "56");
  for (const mintRow of stepOneReport.mintTxids) {
    if (mintRow.buyerPk === undefined || mintRow.mintKeyIndex === undefined) continue;
    const walletSeedHex = Buffer.from(seedKeys[String(mintRow.walletSeedKeyId)], "hex").toString("hex");
    const derivedKey = await deriveMintOneTimeKeyFromSeed({
      seedHex: walletSeedHex,
      keyIndex: mintRow.mintKeyIndex,
    });
    if (derivedKey.buyerPk !== mintRow.buyerPk) throw new Error("MINT recovery key does not match checkpoint owner");
    ownerSecrets.set(mintRow.buyerPk, derivedKey.buyerSpendSecret.toString());
  }
  if (planOnly) {
    printPriceReservePlan({ config, mintState, ownerSecrets });
    await shutdown();
    process.exit(0);
  }
  let { claimRows, current, replayed } = await runClaims({
    config,
    mintReplay: mintReplayForClaims,
    closeHeight,
    testConfiguration,
    ownerSecrets,
    noReferrerOwnerId: config.referral.no_referrer_reward_owner_id,
    ownerWallet,
    claimVk,
    carrierPubkey,
  });
  const marker = {
    sats: String(config.market.p2a_marker_sats ?? config.mint.p2a_marker_sats),
    scriptHex: String(config.market.p2a_marker_script ?? config.mint.p2a_marker_script),
  };
  const stakeRows = [];
  const noteCommitments = replayed.state.noteCommitments.slice();
  for (let index = 0; index < TEST.marketStakeNodeCount; index++) {
    const nodeSecretId = 51 + index;
    const nodeSecretHex = Buffer.from(secret(nodeSecretId)).toString("hex");
    const payoutScriptHex = `5120${Buffer.from(pubSchnorr(secret(nodeSecretId))).toString("hex")}`;
    const existingStake = [...replayed.nodeLedger.stakes.values()].find(
      (stake) => stake.nodePayoutScriptHex === payoutScriptHex,
    );
    if (existingStake) {
      const event = acceptedEvent(replayed, existingStake.stakeTxid, "STAKE");
      stakeRows.push({
        txid: existingStake.stakeTxid,
        commitTxid: null,
        height: event.height,
        stakeAtomic: existingStake.stakeAtomic,
        payoutScriptHex,
        stakeTxid: existingStake.stakeTxid,
        nodeSignSecretHex: nodeSecretHex,
        event,
      });
      continue;
    }
    const claim = claimRows.find((row) => BigInt(row.valueAtomic) >= BigInt(config.nodes.stake_atomic_zsat));
    if (!claim) {
      const availableValues = claimRows.map((row) => row.valueAtomic);
      throw new Error(`no recoverable CLAIM note can fund the required STAKE: ${JSON.stringify(availableValues)}`);
    }
    const note = claim.note;
    const stakeAtomic = BigInt(config.nodes.stake_atomic_zsat);
    const statusView = { ...regtestRuleState(), config, proofKeys: { stake: stakeVk } };
    const {
      mined,
      stakeAtomic: actualStakeAtomic,
      outputCommitments,
    } = await buildAndBroadcastStake({
      note,
      spendSecret: claim.spendSecret,
      leafCommitments: noteCommitments,
      stakeAtomic,
      nodePayoutScriptHex: payoutScriptHex,
      nodeSecretHex,
      config,
      configPath,
      wasmPath: join(root, "build/transfer2x2-referral/transfer2x2-referral_js/transfer2x2-referral.wasm"),
      zkeyPath: join(root, "build/transfer2x2-referral/transfer2x2-referral-local-test.zkey"),
      verificationKeyPath: join(root, "build/transfer2x2-referral/verification_key.json"),
      statusView,
      wallet: ownerWallet,
      fundingCoins,
      buildStake,
      prepareStake,
      pubSchnorr,
      secret,
      broadcast,
      label: `STAKE node ${index + 1}`,
    });
    noteCommitments.push(...outputCommitments);
    stakeRows.push({
      ...mined,
      stakeAtomic: actualStakeAtomic,
      payoutScriptHex,
      stakeTxid: mined.txid,
      nodeSignSecretHex: nodeSecretHex,
    });
  }

  current = await snapshot();
  replayed = await replay(current.files, config, testConfiguration);
  for (const row of stakeRows) row.event = acceptedEvent(replayed, row.txid, "STAKE");
  const digestRows = [];
  let digestBaseHeight = current.height;
  let digestRoot = replayed.stateRoots.find((row) => row.height === digestBaseHeight)?.stateRoot;
  if (!digestRoot) throw new Error(`replay omitted state root at digest height ${digestBaseHeight}`);
  const submitDigests = async (baseHeight, stateRoot, label) => {
    for (const stake of stakeRows) {
      const [fundingUtxo, carrierFundingUtxo] = await fundingCoins(ownerWallet.scriptHex, 2);
      const fields = {
        stakeTxid: stake.stakeTxid,
        height: baseHeight,
        blockHash: await rpc("getblockhash", [baseHeight]),
        stateRoot,
        running_version: 1,
        signal: { V: 0, H: 0, rule_hash: "00".repeat(32) },
      };
      const carrierValue = BigInt(config.market.carrier_commit_sats ?? 50_000);
      const sig = signNodeDigest(fields, stake.nodeSignSecretHex);
      const payload = createDigestPayloadBrowser({
        ...fields,
        sig,
        digestVersion: 4,
        apiUrl: "",
        outputs: [marker],
      });
      const carrier = payloadCarrier(payload.payloadHex, carrierPubkey);
      const carrierWitnessBytes = estimateCarrierWitnessBytes(carrier, payload.payloadHex);
      const fundingPlan = planFunding({
        fundingUtxos: [],
        requiredInputs: [
          {
            txid: fundingUtxo.txid,
            index: fundingUtxo.index,
            witnessUtxo: { scriptHex: fundingUtxo.scriptHex, amountSats: fundingUtxo.amountSats },
            estimatedWitnessBytes: 109,
          },
          {
            txid: "00".repeat(32),
            index: 0,
            witnessUtxo: { scriptHex: bytesHex(carrier.script), amountSats: carrierValue.toString() },
            estimatedWitnessBytes: carrierWitnessBytes,
          },
        ],
        outputs: [marker],
        changeScriptHex: fundingUtxo.scriptHex,
        feeRateSatVb: 1,
        network: config.protocol.network,
      });
      const outputs = fundingPlan.outputs.map((output) => ({ sats: output.amountSats, scriptHex: output.scriptHex }));
      const draft = buildDigest({
        ...fields,
        sig,
        outputs,
        fundingUtxos: [fundingUtxo],
        carrierFundingUtxo,
        carrierSigningPubKeyHex: carrierPubkey,
        feeRateSatVb: 1,
        statusView: { config },
      });
      const mined = await broadcast(draft, `DIGEST ${label}`);
      digestRows.push({
        ...mined,
        stakeTxid: stake.stakeTxid,
        digestHeight: baseHeight,
        stateRoot,
        amountAtomic: null,
        phase: label,
      });
    }
  };
  await submitDigests(digestBaseHeight, digestRoot, "opening");
  const fallbackCandidateHeight = closeHeight + replayed.nodeLedger.params.openFallbackDelayBlocks;
  const heightBeforeFallbackDigest = await rpc("getblockcount");
  // Each test DIGEST is included two blocks after the root height it reports (commit, then reveal).
  const refreshDigestHeight = fallbackCandidateHeight - 2;
  const blocksUntilFallbackDigest = refreshDigestHeight - heightBeforeFallbackDigest;
  if (blocksUntilFallbackDigest > 0) await mine(blocksUntilFallbackDigest);
  if ((await rpc("getblockcount")) !== refreshDigestHeight) {
    throw new Error(`refresh DIGEST expected root height ${refreshDigestHeight}`);
  }
  current = await snapshot();
  replayed = await replay(current.files, config, testConfiguration);
  digestBaseHeight = current.height;
  digestRoot = replayed.stateRoots.find((row) => row.height === digestBaseHeight)?.stateRoot;
  if (!digestRoot) throw new Error(`replay omitted refresh root at height ${digestBaseHeight}`);
  await submitDigests(digestBaseHeight, digestRoot, "refresh");
  if ((await rpc("getblockcount")) !== fallbackCandidateHeight) {
    throw new Error(`refresh DIGEST expected inclusion height ${fallbackCandidateHeight}`);
  }
  const warmupRefreshHeight =
    fallbackCandidateHeight + Math.floor((replayed.nodeLedger.params.marketWarmupBlocks * 2) / 3);
  const blocksUntilWarmupRefresh = warmupRefreshHeight - (await rpc("getblockcount"));
  if (blocksUntilWarmupRefresh > 0) await mine(blocksUntilWarmupRefresh);
  if ((await rpc("getblockcount")) !== warmupRefreshHeight) {
    throw new Error(`warmup DIGEST expected root height ${warmupRefreshHeight}`);
  }
  current = await snapshot();
  replayed = await replay(current.files, config, testConfiguration);
  digestBaseHeight = current.height;
  digestRoot = replayed.stateRoots.find((row) => row.height === digestBaseHeight)?.stateRoot;
  if (!digestRoot) throw new Error(`replay omitted warmup refresh root at height ${digestBaseHeight}`);
  await submitDigests(digestBaseHeight, digestRoot, "warmup-refresh");
  if ((await rpc("getblockcount")) !== warmupRefreshHeight + 2) {
    throw new Error(`warmup DIGEST expected inclusion height ${warmupRefreshHeight + 2}`);
  }
  const fallbackOpenHeight = fallbackCandidateHeight + replayed.nodeLedger.params.marketWarmupBlocks;
  const currentHeight = await rpc("getblockcount");
  if (currentHeight < fallbackOpenHeight) await mine(fallbackOpenHeight - currentHeight);

  current = await snapshot();
  replayed = await replay(current.files, config, testConfiguration);
  for (const row of digestRows) row.event = acceptedEvent(replayed, row.txid, "DIGEST");
  const openedAt = replayed.nodeLedger.marketOpenedAtHeight;
  if (openedAt === null || openedAt === undefined) {
    throw new Error("market did not open after fallback delay and the configured warmup");
  }
  if (openedAt !== fallbackOpenHeight) {
    throw new Error(`market opened at ${openedAt}; expected fallback height ${fallbackOpenHeight}`);
  }
  const validNodeCountAtOpen = countValidMarketNodes(replayed.nodeLedger, openedAt);
  if (validNodeCountAtOpen !== 1) {
    throw new Error(`expected one valid node at fallback opening, found ${validNodeCountAtOpen}`);
  }
  await writeStep2aEvidence({
    claimRows,
    stakeRows,
    digestRows,
    current,
    replayed,
    openedAt,
    validNodeCountAtOpen,
    fallbackOpenHeight,
    checkpoint,
    closeHeight,
    totalMintedAtomic: mintState.mintedAtomic,
  });
} catch (error) {
  if (error instanceof InfrastructureError) {
    infrastructureFailure = true;
    process.stderr.write(`${error.message}\n${await debugTail()}\n`);
  }
  exitCode = reportScriptError(error);
} finally {
  await shutdown(infrastructureFailure);
}
await finishScript(exitCode);
