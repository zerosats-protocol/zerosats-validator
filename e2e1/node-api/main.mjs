// Zerosats node service: follows the local Bitcoin Core from the protocol start height and serves the read-only data
// API. Settings come from the environment (see deploy/signet/node.env.example). The process writes only startup
// and sync-stop lines to its log; it never logs requests or client addresses.
import * as fsPromises from "node:fs/promises";
import { chmod, readFile } from "node:fs/promises";
import { createMarketChainState } from "../../packages/zsat-core/src/state/market-chain-state.mjs";
import {
  createFormalReplayCallbacks,
  loadFormalReplayProofKeySha256,
  preloadVerificationKeys,
} from "../src/formal-replay-callbacks.mjs";
import { BitcoindRpcError, createBitcoindRpc } from "./bitcoind-rpc.mjs";
import { feesView } from "./fee-estimates.mjs";
import { createBitcoindBlockSource } from "./bitcoind-block-source.mjs";
import { createChainFollower } from "./chain-follower.mjs";
import { RelayRejection, createNodeApiServer } from "./server.mjs";
import { createClientAddressReader } from "./client-address.mjs";
import {
  hasMainnetRules,
  mintReferralModeFor,
  resolveMintReplayStartHeight,
  STATUS_DIGEST_INTERVAL_BLOCKS,
} from "../../packages/zsat-core/src/params/consensus.mjs";
import {
  DEFAULT_DIGEST_MAX_FEE_RATE_SAT_VB,
  DEFAULT_DIGEST_EMERGENCY_BLOCKS,
  DEFAULT_DIGEST_SAFETY_MARGIN_BLOCKS,
  MAX_FEE_RATE_SAT_VB,
} from "../../packages/zsat-core/src/params/wallet.mjs";
import {
  RELAY_DEFAULT_LOSS_BUDGET_SATS,
  RELAY_DEFAULT_MAX_OUTSTANDING_SATS,
} from "../../packages/zsat-core/src/params/relay.mjs";
import { validateNodeApiUrl } from "../../packages/zsat-core/src/rules/node-api-url.mjs";
import { createRelayQuoteService, assertRelayAllowedOnNetwork } from "./relay-quotes.mjs";
import { createBitcoindRelayWallet } from "./relay-wallet.mjs";
import { createRelayDraftValidator, createRelaySpendVerifiers } from "./relay-validation.mjs";
import { createRelayCarrierKeyProvider } from "./relay-key-store.mjs";
import { createRelayQuoteJournal } from "./relay-journal.mjs";
import { createRelayCurrentStateValidator } from "./relay-state-validation.mjs";
import { createRelaySpendGuard } from "./relay-spend-guard.mjs";
import { createRelayVoucherIndex } from "./relay-voucher-index.mjs";
import { createRelayOwnPayoutCheck } from "./relay-own-payout.mjs";
import { validateNodeStartupConfiguration } from "./network-safety.mjs";
import { assertNodeRuleDocuments } from "./rule-document-files.mjs";
import { assertBitcoinChainMatchesNetwork } from "./bitcoin-chain.mjs";
import { skipWhileRunning } from "./skip-while-running.mjs";
import { createStartupSyncController } from "./startup-sync.mjs";
import {
  createDigestAutomation,
  digestFieldsForTip,
  digestPayloadRuleVersion,
  loadNodeSigningSecret,
  parseUpgradeSignalSetting,
} from "./digest-automation.mjs";
import {
  assignStakeStateFiles,
  combineDigestAutomations,
  discardDigestStateFiles,
  parseServedStakeTxids,
} from "./digest-automations.mjs";
import { currentRelayRuleState, payloadHeaderAtStart, relayRuleRefusal } from "./relay-rule-gate.mjs";
import { setPayloadRuleVersion } from "../../packages/zsat-core/src/encoding/payload-envelope.mjs";
import { validateNodePersistencePaths, validatePresignStateFilePath } from "./node-persistence-paths.mjs";
import { createPresignStore } from "./presig-store.mjs";
import { createPresignPersistence } from "./presig-persistence.mjs";
import { createPresignForwarder } from "./presign-forwarding.mjs";
import { nodeSignPublicKey, signNodeDigest } from "../../packages/zsat-core/src/state/node-signatures.mjs";
import { launchPhaseFor } from "../../packages/zsat-core/src/params/launch-phase.mjs";
import { ruleVersionsFor } from "../../packages/zsat-core/src/params/rule-versions.mjs";
import { setWalletNetwork } from "../wallet-api/wallet-network.mjs";
import { checkExtractorDependencies } from "../src/extractor-runtime.mjs";
import { createNodeShutdown } from "./node-shutdown.mjs";
import { assertRequiredNodeVersion } from "./node-version.mjs";
import { createOriginIndexStore } from "./origin-index-store.mjs";
import {
  OPENING_HEIGHT_REPLAY_REASON,
  openOpeningHeightRecord,
  parseReplayForOpeningHeight,
} from "./opening-height-record.mjs";
import { createAnchorMempoolTracker, openLotAnchors } from "./anchor-mempool.mjs";
import { DEFAULT_RECENT_SPEND_WINDOW_BLOCKS, createRecentSpendIndex } from "./recent-spend-index.mjs";
import { createOutspendService } from "./outspend.mjs";
import { createRelayFundsStatus } from "./relay-funds-status.mjs";
import { isBuyableLotStatus } from "../../packages/zsat-core/src/state/market-ledger.mjs";
import { exitAfterFatalFollowingError, runFollowingPollTick } from "./node-poll.mjs";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const E2E_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// sendrawtransaction errors that describe the transaction itself (verify error, already in chain, rejected).
const RELAY_REJECTION_CODES = new Set([-25, -26, -27]);
// Upper bound of the two relay limits in sats (1 BTC); 0 stops new quotes and leaves the rest of the node running.
const MAX_RELAY_LIMIT_SATS = 100_000_000;

function requiredSetting(name) {
  const value = process.env[name];
  if (value === undefined || value === "") throw new TypeError(`${name} is not set`);
  return value;
}

function integerSetting(name, { minimum, maximum }) {
  const value = Number(requiredSetting(name));
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new RangeError(`${name} must be an integer from ${minimum} to ${maximum}`);
  }
  return value;
}

function optionalIntegerSetting(name, fallback, { minimum, maximum }) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new RangeError(`${name} must be an integer from ${minimum} to ${maximum}`);
  }
  return value;
}

function booleanSetting(name, fallback = false) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  if (raw === "true") return true;
  if (raw === "false") return false;
  throw new TypeError(`${name} must be true or false`);
}

function logReplayIndex(ledger, height, log, originIndexStore) {
  if (height % STATUS_DIGEST_INTERVAL_BLOCKS !== 0) return;
  const undoRecords = ledger.__marketUndoHistory ?? [];
  const undoEntries = undoRecords.reduce((sum, record) => sum + record.keyValues.size, 0);
  const origins = originIndexStore
    ? `originRowsOnDisk=${originIndexStore.meta().rowCount}`
    : `originOutpoints=${ledger.originOutpoints.size} originsByTxid=${ledger.originsByTxid.size}`;
  log(`height=${height} rawUtxos=${ledger.rawUtxos.size} ${origins} undoEntries=${undoEntries}`);
}

function originIndexPath(network) {
  const path = process.env.ZSAT_ORIGIN_INDEX_FILE;
  if (!path) {
    if (hasMainnetRules(network)) throw new TypeError(`ZSAT_ORIGIN_INDEX_FILE is required on ${network}`);
    return null;
  }
  if (!isAbsolute(path)) throw new TypeError("ZSAT_ORIGIN_INDEX_FILE must be an absolute path");
  return path;
}

// Staged networks only (opening-height-record.mjs); the record is kept beside the origin index.
async function openOpeningHeightRecordFor(network, indexPath) {
  const replayFor = parseReplayForOpeningHeight(process.env.ZSAT_REPLAY_FOR_OPENING_HEIGHT);
  const { staged, phaseTwoOpeningHeight } = launchPhaseFor(network);
  if (!staged) {
    if (replayFor !== null) throw new TypeError(`ZSAT_REPLAY_FOR_OPENING_HEIGHT does not apply to ${network}`);
    return null;
  }
  if (!indexPath) throw new TypeError(`ZSAT_ORIGIN_INDEX_FILE is required on ${network}`);
  return openOpeningHeightRecord({
    filePath: `${indexPath}.opening-height.json`,
    network,
    openingHeight: phaseTwoOpeningHeight,
    replayFor,
    fs: fsPromises,
    log: (message) => process.stderr.write(`zerosats node: ${message}\n`),
  });
}

// P2: ZSAT_ORIGIN_INDEX_FILE keeps the carrier origin index on disk (required on mainnet, where it outgrows memory).
// The node replays from its start height at every start, so the file is recreated empty at startHeight - 1.
async function openOriginIndexStore(path, startHeight) {
  if (!path) return null;
  process.stderr.write(
    "zerosats node: the origin index uses node:sqlite; Node 22 prints an ExperimentalWarning for it, which is expected\n",
  );
  const store = await createOriginIndexStore({ path, fresh: true, baseHeight: startHeight - 1 });
  await chmod(path, 0o600);
  return store;
}

// Synced polls a saved presignature may wait for its LIST before it is dropped.
const PRESIGN_RESTORE_SYNCED_POLLS = 10;

async function main() {
  assertRequiredNodeVersion();
  // Registered first, so a signal during initialization exits cleanly instead of using Node's default termination.
  const shutdown = createNodeShutdown();
  process.on("SIGTERM", shutdown.handleSignal);
  process.on("SIGINT", shutdown.handleSignal);
  checkExtractorDependencies({ cwd: E2E_ROOT });
  const network = requiredSetting("ZSAT_NETWORK");
  const relayEnabled = booleanSetting("ZSAT_RELAY_ENABLED");
  if (relayEnabled) assertRelayAllowedOnNetwork(network, null);
  const config = JSON.parse(await readFile(requiredSetting("ZSAT_CONFIG"), "utf8"));
  if (config.protocol?.network !== network)
    throw new TypeError(`config is for ${config.protocol?.network}, not ${network}`);
  setWalletNetwork(network);
  validateNodeStartupConfiguration(config);
  await assertNodeRuleDocuments(network);
  await preloadVerificationKeys(network);
  const configuredPublicApiUrl = process.env.ZSAT_PUBLIC_API_URL ?? config.nodes?.public_api_url ?? "";
  config.nodes.public_api_url = validateNodeApiUrl(configuredPublicApiUrl, network);
  const suppliedStartHeight = optionalIntegerSetting("ZSAT_START_HEIGHT", null, {
    minimum: 0,
    maximum: 0xffffffff,
  });
  const replayStartHeight = resolveMintReplayStartHeight(network, suppliedStartHeight ?? undefined);
  const pollMilliseconds = integerSetting("ZSAT_POLL_SECONDS", { minimum: 1, maximum: 3600 }) * 1000;
  const port = integerSetting("ZSAT_API_PORT", { minimum: 1, maximum: 65535 });
  const host = requiredSetting("ZSAT_API_HOST");
  const digestSecretPath = process.env.ZSAT_NODE_SIGN_KEY_FILE;
  const digestSecret = digestSecretPath ? await loadNodeSigningSecret(digestSecretPath) : null;
  const upgradeSignalSetting = parseUpgradeSignalSetting(
    process.env.ZSAT_DIGEST_UPGRADE_SIGNAL,
    ruleVersionsFor(network),
  );
  if (upgradeSignalSetting && !digestSecret) {
    throw new TypeError("ZSAT_DIGEST_UPGRADE_SIGNAL needs ZSAT_NODE_SIGN_KEY_FILE");
  }
  if (upgradeSignalSetting) {
    process.stderr.write(
      `zerosats node: upgrade signal ${upgradeSignalSetting.lane} V=${upgradeSignalSetting.V} configured; ` +
        "not backed by a SIGNALING proposal until a DIGEST carrying it confirms (see /status digest.upgradeSignal)\n",
    );
  }
  const { digestStateFile: configuredDigestStateFile, relayCarrierIndexFile } = validateNodePersistencePaths({
    enabled: relayEnabled || Boolean(digestSecret),
    digestStateFile: process.env.ZSAT_DIGEST_STATE_FILE,
    relayCarrierIndexFile: process.env.ZSAT_RELAY_CARRIER_INDEX_FILE,
  });
  const digestMaxFeeRateSatPerVb = digestSecret
    ? optionalIntegerSetting("ZSAT_DIGEST_MAX_FEE_RATE_SAT_VB", DEFAULT_DIGEST_MAX_FEE_RATE_SAT_VB, {
        minimum: 1,
        maximum: MAX_FEE_RATE_SAT_VB,
      })
    : DEFAULT_DIGEST_MAX_FEE_RATE_SAT_VB;
  if (relayEnabled) {
    requiredSetting("ZSAT_RELAY_NODE_PAYOUT_SCRIPT_HEX");
    requiredSetting("ZSAT_RELAY_QUOTES_FILE");
  }

  const rpc = createBitcoindRpc({
    url: requiredSetting("ZSAT_BITCOIND_RPC_URL"),
    credentialsPath: requiredSetting("ZSAT_BITCOIND_CREDENTIALS"),
  });
  const indexPath = originIndexPath(network);
  // Before any other state is opened: a node that may not go on changes nothing.
  const openingHeightRecord = await openOpeningHeightRecordFor(network, indexPath);
  // Saved DIGESTs carry state roots of the ledger they were made with. Without a record nothing says which that was.
  if ((openingHeightRecord?.isNew || openingHeightRecord?.replaying) && configuredDigestStateFile) {
    await discardDigestStateFiles(configuredDigestStateFile);
  }
  const originIndexStore = await openOriginIndexStore(indexPath, replayStartHeight);
  const chainState = await createMarketChainState({
    config,
    claimAware: true,
    startHeight: replayStartHeight,
    prevoutSource: "block",
    ...(originIndexStore ? { originIndexStore } : {}),
    ...createFormalReplayCallbacks(config),
  });
  const applyMarketBlock = chainState.apply;
  chainState.apply = async (block) => {
    if (startupSync.isReady) await openingHeightRecord?.recordProcessed(block.height);
    const root = await applyMarketBlock(block);
    logReplayIndex(
      chainState.ledger,
      block.height,
      (message) => process.stderr.write(`zerosats node: ${message}\n`),
      originIndexStore,
    );
    return root;
  };
  let blockSource = null;
  const deferredBlockSource = {
    getTipHeight: (...args) => blockSource.getTipHeight(...args),
    getBlockHash: (...args) => blockSource.getBlockHash(...args),
    getMarketBlock: (...args) => blockSource.getMarketBlock(...args),
  };
  // Commit replacement recovery (GET /outspend, GET /tx): spends in the last ZSAT_RECENT_SPEND_WINDOW_BLOCKS blocks.
  const spendIndex = createRecentSpendIndex({
    windowBlocks: optionalIntegerSetting("ZSAT_RECENT_SPEND_WINDOW_BLOCKS", DEFAULT_RECENT_SPEND_WINDOW_BLOCKS, {
      minimum: 1,
      maximum: 10_000,
    }),
  });
  const relayVoucherIndex = relayEnabled
    ? createRelayVoucherIndex({
        payoutScriptHex: requiredSetting("ZSAT_RELAY_NODE_PAYOUT_SCRIPT_HEX").toLowerCase(),
      })
    : null;
  const follower = createChainFollower({
    chainState,
    blockSource: deferredBlockSource,
    deferCheckpointHash: true,
    spendIndex,
    relayVoucherIndex,
    network,
    referralMode: mintReferralModeFor(config),
  });
  const relayTransaction = async (rawTxHex) => {
    try {
      return await rpc.sendRawTransaction(rawTxHex);
    } catch (error) {
      if (error instanceof BitcoindRpcError && RELAY_REJECTION_CODES.has(error.code)) {
        throw new RelayRejection(error.message.replace(/^bitcoind sendrawtransaction failed: /, ""));
      }
      throw error;
    }
  };
  let relayQuoteService = null;
  let relayWallet = null;
  let relaySpendGuard = null;
  let restoreRelayQuotes = async () => {};
  // The node's hot wallet pays for DIGESTs and for relayed transactions. DIGESTs need it with the relay off too: without
  // them this node's stake is not valid. A signing key without a carrier key leaves automatic DIGEST unavailable.
  const carrierKeyConfigured = Boolean(
    process.env.ZSAT_RELAY_CARRIER_KEY_FILE || process.env.ZSAT_RELAY_CARRIER_SEED_HEX,
  );
  if (relayEnabled || (digestSecret && carrierKeyConfigured)) {
    // Reject local configuration errors before entering the bitcoind wait loop.
    const getCarrierKey = await createRelayCarrierKeyProvider({
      keyFilePath: process.env.ZSAT_RELAY_CARRIER_KEY_FILE,
      seedHex: process.env.ZSAT_RELAY_CARRIER_SEED_HEX,
      indexFilePath: relayCarrierIndexFile,
    });
    relayWallet = createBitcoindRelayWallet({
      rpc,
      carrierCommitSats: config.market?.carrier_commit_sats ?? config.mint?.carrier_commit_sats,
      getCarrierKey,
    });
  }
  if (relayEnabled) {
    const ownPayoutScriptHex = requiredSetting("ZSAT_RELAY_NODE_PAYOUT_SCRIPT_HEX").toLowerCase();
    const relayQuoteJournal = createRelayQuoteJournal(requiredSetting("ZSAT_RELAY_QUOTES_FILE"));
    relaySpendGuard = createRelaySpendGuard({ rpc, follower, verifiers: createRelaySpendVerifiers({ config }) });
    relayQuoteService = createRelayQuoteService({
      enabled: true,
      retryPayloadRefusal: async (payloadHex) =>
        relayRuleRefusal(await currentRelayRuleState(follower), payloadHeaderAtStart(Buffer.from(payloadHex, "hex"))),
      ownPayoutScriptHex,
      getHeight: () => follower.height,
      createFundingQuote: relayWallet.createFundingQuote,
      releaseInputs: relayWallet.releaseInputs,
      restoreInputs: relayWallet.restoreInputs,
      loadQuoteJournal: relayQuoteJournal.load,
      saveQuoteJournal: relayQuoteJournal.save,
      recordAdvance: async ({ advanceSats, expectedVouchers }) => {
        process.stdout.write(`${JSON.stringify({ event: "relay-advance", advanceSats, expectedVouchers })}\n`);
      },
      signAndBroadcast: relayWallet.signAndBroadcast,
      isTransactionKnown: relayWallet.isTransactionKnown,
      getCommitStatus: relayWallet.getCommitStatus,
      areCommitInputsUnspent: relayWallet.areCommitInputsUnspent,
      broadcastRawTransaction: relayWallet.broadcastRawTransaction,
      releaseCommitOutputs: relayWallet.releaseCommitOutputs,
      areInputsUnspentOnChain: relayWallet.areInputsUnspentOnChain,
      sweepCarrierOutput: relayWallet.sweepCarrierOutput,
      isNullifierSpent: (nullifier) => follower.read(({ ledger }) => ledger.spentNullifiers.has(String(nullifier))),
      findSpendConflict: relaySpendGuard.findSpendConflict,
      getRevealOutcome: async (revealTxid) => relayVoucherIndex.outcome(revealTxid),
      getConfirmation: relayWallet.getConfirmation,
      getCommitPayment: relayWallet.getCommitPayment,
      cancelReveal: relayWallet.cancelReveal,
      maxOutstandingSats: BigInt(
        optionalIntegerSetting("ZSAT_RELAY_MAX_OUTSTANDING_SATS", Number(RELAY_DEFAULT_MAX_OUTSTANDING_SATS), {
          minimum: 0,
          maximum: MAX_RELAY_LIMIT_SATS,
        }),
      ),
      lossBudgetSats: BigInt(
        optionalIntegerSetting("ZSAT_RELAY_LOSS_BUDGET_SATS", Number(RELAY_DEFAULT_LOSS_BUDGET_SATS), {
          minimum: 0,
          maximum: MAX_RELAY_LIMIT_SATS,
        }),
      ),
      isOwnPayoutStaked: createRelayOwnPayoutCheck({ follower, ownPayoutScriptHex }),
      validateDraft: createRelayDraftValidator({ config }),
      validateCurrentState: createRelayCurrentStateValidator({
        follower,
        rpc,
      }),
      maxQuotes: optionalIntegerSetting("ZSAT_RELAY_MAX_QUOTES", 20, {
        minimum: 1,
        maximum: 1000,
      }),
    });
    restoreRelayQuotes = () => relayQuoteService.restoreActiveQuotes();
  }
  // /status reports whether the relay wallet can fund quotes, without its balance (relay-funds-status.mjs).
  const relayFunds = createRelayFundsStatus({
    readFunding: relayEnabled ? () => relayWallet.fundingSnapshot() : null,
    isPaused: () => relayQuoteService?.lossGuardStatus().paused === true,
    log: (message) => process.stderr.write(`${message}\n`),
  });
  const relayQuoteProxy = {
    get enabled() {
      return relayQuoteService?.enabled === true;
    },
    createQuote: async (...args) => {
      try {
        const quote = await relayQuoteService?.createQuote(...args);
        relayFunds.recordFundingSuccess();
        return quote;
      } catch (error) {
        if (error?.code === "INSUFFICIENT_NODE_FUNDS") relayFunds.recordFundingFailure();
        throw error;
      }
    },
    submit: (...args) => relayQuoteService?.submit(...args),
    cancelQuote: (...args) => relayQuoteService?.cancelQuote(...args),
    retryReveal: (...args) => relayQuoteService?.retryReveal?.(...args),
  };
  // What automatic DIGESTs do with the hot wallet. One decision for all of it, which /status shows: without it the
  // automation reports itself unavailable.
  const digestWallet = digestSecret &&
    relayWallet && {
      recoverPendingInputs: (pending) => relayWallet.recoverPendingInputs(pending),
      isTransactionKnown: (txid) => relayWallet.isTransactionKnown(txid),
      buildAndBroadcast: async ({
        snapshot,
        stake,
        height,
        replacementOf,
        reorg = false,
        maxFeeRateSatPerVb,
        upgradeSignal = null,
      }) => {
        const fields = digestFieldsForTip({
          snapshot,
          stake,
          height,
          apiUrl: config.nodes.public_api_url,
          upgradeSignal,
        });
        // The DIGEST header must carry the rule version active at the block that confirms it.
        setPayloadRuleVersion(digestPayloadRuleVersion(snapshot, height));
        const sig = signNodeDigest(fields, digestSecret);
        const markerScriptHex = String(config.market?.p2a_marker_script ?? config.mint?.p2a_marker_script ?? "");
        const markerSats = String(config.market?.p2a_marker_sats ?? config.mint?.p2a_marker_sats ?? "");
        const shouldBumpFee = replacementOf && (!reorg || replacementOf.lastAttemptTip !== null);
        let prepared;
        try {
          prepared = await relayWallet.createDigestDraft({
            fields: { ...fields, sig },
            markerScriptHex,
            markerSats,
            statusView: { config },
            maxFeeRateSatPerVb,
            replacement: replacementOf?.replacement ?? null,
            minimumFeeRateSatPerVb: shouldBumpFee ? replacementOf.feeRateSatPerVb + 1 : 1,
          });
        } catch (error) {
          if (!replacementOf || error?.code !== "DIGEST_FEE_RATE_TOO_HIGH") throw error;
          return {
            ...replacementOf,
            ...(await relayWallet.rebroadcastDigest(replacementOf)),
            height: replacementOf.height,
            fields: replacementOf.fields,
            reusedPrevious: true,
          };
        }
        const sent = await relayWallet.signAndBroadcastDigest(prepared);
        return {
          ...sent,
          fields: { ...fields, sig },
          replacement: prepared.replacement,
          feeRateSatPerVb: prepared.feeRateSatPerVb,
        };
      },
    };
  const digestOptions = {
    secretHex: digestSecret,
    publicKey: digestSecret ? nodeSignPublicKey(digestSecret) : null,
    follower,
    safetyMargin: digestSecret
      ? optionalIntegerSetting("ZSAT_DIGEST_SAFETY_MARGIN_BLOCKS", DEFAULT_DIGEST_SAFETY_MARGIN_BLOCKS, {
          minimum: 0,
          maximum: STATUS_DIGEST_INTERVAL_BLOCKS - 1,
        })
      : DEFAULT_DIGEST_SAFETY_MARGIN_BLOCKS,
    network,
    maxFeeRateSatPerVb: digestMaxFeeRateSatPerVb,
    emergencyMaxFeeRateSatPerVb: digestSecret
      ? optionalIntegerSetting("ZSAT_DIGEST_EMERGENCY_MAX_FEE_RATE_SAT_VB", digestMaxFeeRateSatPerVb, {
          minimum: digestMaxFeeRateSatPerVb,
          maximum: MAX_FEE_RATE_SAT_VB,
        })
      : digestMaxFeeRateSatPerVb,
    emergencyBlocks: digestSecret
      ? optionalIntegerSetting("ZSAT_DIGEST_EMERGENCY_BLOCKS", DEFAULT_DIGEST_EMERGENCY_BLOCKS, {
          minimum: 0,
          maximum: STATUS_DIGEST_INTERVAL_BLOCKS - 1,
        })
      : DEFAULT_DIGEST_EMERGENCY_BLOCKS,
    getBlockHash: (height) => rpc.getBlockHash(height),
    ...digestWallet,
    log: (message) => process.stderr.write(`zerosats digest: ${message}\n`),
    upgradeSignalSetting,
  };
  // M6: by default the earliest active stake with this key, as always; ZSAT_NODE_STAKE_TXID lists the stakes to serve
  // instead (digest-automations.mjs: a stranger may stake with this node's public key).
  const servedStakeTxids = parseServedStakeTxids(process.env.ZSAT_NODE_STAKE_TXID);
  if (servedStakeTxids && !digestSecret) throw new TypeError("ZSAT_NODE_STAKE_TXID needs ZSAT_NODE_SIGN_KEY_FILE");
  let digestAutomation;
  if (servedStakeTxids === null) {
    digestAutomation = createDigestAutomation({ ...digestOptions, stateFile: configuredDigestStateFile });
  } else {
    const stateFiles = await assignStakeStateFiles(configuredDigestStateFile, servedStakeTxids);
    const primaryStakeTxid =
      [...stateFiles].find(([, file]) => file === configuredDigestStateFile)?.[0] ?? servedStakeTxids[0];
    digestAutomation = combineDigestAutomations(
      servedStakeTxids.map((stakeTxid) => ({
        stakeTxid,
        automation: createDigestAutomation({ ...digestOptions, stateFile: stateFiles.get(stakeTxid), stakeTxid }),
      })),
      { primaryStakeTxid, log: digestOptions.log },
    );
    digestOptions.log(`serving the listed STAKEs ${servedStakeTxids.join(", ")} (ZSAT_NODE_STAKE_TXID)`);
  }
  if (digestSecret && !digestWallet) {
    digestAutomation.setUnavailable("no carrier key: set ZSAT_RELAY_CARRIER_KEY_FILE to send DIGESTs automatically");
  }
  async function initializeAfterBitcoinReady() {
    const genesisHash = await rpc.getBlockHash(0);
    blockSource = createBitcoindBlockSource({ rpc, genesisHash });
    if (digestSecret) await digestAutomation.restore({ network, genesisHash });
    if (relayEnabled) {
      assertRelayAllowedOnNetwork(network, genesisHash);
      await restoreRelayQuotes();
    }
  }
  const proofKeySha256 = await loadFormalReplayProofKeySha256(network);
  const startupSync = createStartupSyncController({
    rpc,
    follower,
    replayStartHeight,
    verifyChain: (bitcoind) => assertBitcoinChainMatchesNetwork(network, bitcoind),
    onReady: initializeAfterBitcoinReady,
    onSynced: async (height) => openingHeightRecord?.recordProcessed(height),
    onRetry: (reason) => process.stderr.write(`zerosats node: waiting for bitcoind; retrying: ${reason}\n`),
  });
  // /status while the node starts; `progress.openingHeightReplay` says that this is an operator's released replay.
  const syncStatus = () => {
    const progress = startupSync.status;
    const replaying = openingHeightRecord?.replaying;
    return progress && replaying
      ? { ...progress, openingHeightReplay: { reason: OPENING_HEIGHT_REPLAY_REASON, ...replaying } }
      : progress;
  };
  // Sellers' anchor presignatures survive a restart when ZSAT_PRESIGN_STATE_FILE is set (presig-persistence.mjs).
  const presignStateFile = validatePresignStateFilePath(process.env.ZSAT_PRESIGN_STATE_FILE);
  let presignPersistence = null;
  const presignStore = createPresignStore({ onChange: () => presignPersistence?.markDirty() });
  if (presignStateFile) {
    presignPersistence = createPresignPersistence({
      filePath: presignStateFile,
      network,
      readEntries: () => presignStore.entries(),
      fs: fsPromises,
      log: (message) => process.stderr.write(`${message}\n`),
    });
  }
  // Saved entries are restored once the node has replayed their LISTs; until then they stay on disk untouched.
  let pendingPresignRestore = presignPersistence ? await presignPersistence.load() : [];
  let presignRestorePollsLeft = presignPersistence ? PRESIGN_RESTORE_SYNCED_POLLS : 0;
  async function restoreSavedPresigns() {
    if (presignRestorePollsLeft === 0) return;
    const result = await follower.read((snapshot) => presignStore.restore(snapshot, pendingPresignRestore));
    pendingPresignRestore = result.retry;
    presignRestorePollsLeft -= 1;
    const dropped = Object.entries(result.dropped).map(([code, count]) => `${code}=${count}`);
    if (result.restored > 0 || dropped.length > 0) {
      process.stderr.write(
        `zerosats node: restored ${result.restored} saved presignatures` +
          (dropped.length > 0 ? `; dropped ${dropped.join(" ")}` : "") +
          "\n",
      );
    }
    if (pendingPresignRestore.length === 0 || presignRestorePollsLeft === 0) {
      if (pendingPresignRestore.length > 0) {
        process.stderr.write(
          `zerosats node: dropped ${pendingPresignRestore.length} saved presignatures whose LIST is not on this chain\n`,
        );
      }
      presignRestorePollsLeft = 0;
      pendingPresignRestore = [];
      await presignPersistence.enableWrites();
    }
  }
  // M22: sellers' presignatures go on to the other valid nodes; ZSAT_PRESIGN_FORWARDING=off turns it off.
  const forwardingSetting = process.env.ZSAT_PRESIGN_FORWARDING ?? "on";
  if (forwardingSetting !== "on" && forwardingSetting !== "off") {
    throw new TypeError("ZSAT_PRESIGN_FORWARDING must be on or off");
  }
  const presignForwarder =
    forwardingSetting === "on"
      ? createPresignForwarder({
          presignStore,
          allowPrivate: network === "regtest",
          ownStakeTxid: () => digestAutomation.status?.stakeTxid ?? null,
          ownApiUrl: config.nodes.public_api_url,
          log: (message) => process.stderr.write(`zerosats node: ${message}\n`),
        })
      : null;
  // Non-consensus: whether each open lot's anchor is already spent in this node's mempool (anchor-mempool.mjs).
  const anchorMempool = createAnchorMempoolTracker({
    rpc,
    readOpenAnchors: () => follower.read((snapshot) => openLotAnchors(snapshot, isBuyableLotStatus)),
    log: (message) => process.stderr.write(`${message}\n`),
  });
  const server = createNodeApiServer({
    follower,
    network,
    // A regtest node may run the "btc-10pct" MINT referral mode; the mint views count shares with its value.
    mintReferralMode: config.mint?.referral_mode ?? undefined,
    relayTransaction,
    relayQuoteService: relayQuoteProxy,
    clientAddress: createClientAddressReader({ proxyHeader: process.env.ZSAT_CLIENT_ADDRESS_HEADER ?? "" }),
    proofKeySha256,
    publicApiUrl: config.nodes.public_api_url,
    feeEstimates: () => feesView(rpc),
    getSyncStatus: syncStatus,
    getDigestStatus: () => digestAutomation.status,
    getRelayStatus: () => relayFunds.state,
    presignStore,
    onSellerPresignStored: (listingTxid, lotIndex) => presignForwarder?.enqueue(listingTxid, lotIndex),
    getPresignForwardingStatus: () => presignForwarder?.status ?? { state: "disabled" },
    anchorMempool,
    outspendService: createOutspendService({ rpc, follower }),
  });
  await new Promise((resolve) => server.listen(port, host, resolve));
  process.stdout.write(`zerosats node: ${network}, start height ${replayStartHeight}, API on ${host}:${port}\n`);

  // A pass that outlasts the poll interval is not joined by a second one; chain following goes on meanwhile.
  const runRelayBookkeeping = skipWhileRunning(async () => {
    // Separate attempts: each ends with a journal write, and while the journal cannot be written one must not keep the
    // next (which also retries failed unlocks, or settles the advances) from running.
    const steps = [
      () => follower.read(({ ledger }) => relayQuoteService.releaseConfirmedNullifiers(ledger.spentNullifiers)),
      () => relayQuoteService.reconcileMempoolReservations(),
      () => relayQuoteService.reconcileAdvanceLedger(),
    ];
    for (const step of steps) {
      try {
        await step();
      } catch (error) {
        process.stderr.write(`zerosats relay: reservation check failed, retrying next poll: ${error.message}\n`);
      }
    }
  });
  const poll = setInterval(async () => {
    if (shutdown.stopping) return;
    if (!startupSync.isReady) {
      try {
        await startupSync.poll();
      } catch (error) {
        exitAfterFatalFollowingError(error, {
          clearPoll: () => clearInterval(poll),
          closeServer: (callback) => server.close(callback),
          log: (message) => process.stderr.write(`${message}\n`),
        });
      }
      return;
    }
    const pollResult = await runFollowingPollTick({
      followerSync: () => follower.sync(),
      digestPoll: () => digestAutomation.poll(),
      onChainRetry: (error) => {
        const event =
          error?.code === "CHAIN_SYNC_ERROR"
            ? `chain changed during block extraction at height ${follower.height}`
            : "bitcoind RPC temporarily unavailable";
        process.stderr.write(`zerosats node: ${event}; retrying next poll: ${error.message}\n`);
      },
      onChainFatal: (error) =>
        exitAfterFatalFollowingError(error, {
          clearPoll: () => clearInterval(poll),
          closeServer: (callback) => server.close(callback),
          log: (message) => process.stderr.write(`${message}\n`),
        }),
      onDigestError: (error) => {
        digestAutomation.recordFailure(error);
        const code = typeof error?.code === "string" ? error.code : "DIGEST_RPC_ERROR";
        process.stderr.write(`zerosats digest: poll failed code=${code}; retrying next poll\n`);
      },
    });
    if (pollResult === "chain-fatal") return;
    try {
      await restoreSavedPresigns();
    } catch (error) {
      process.stderr.write(`zerosats node: presignature restore failed, retrying next poll: ${error.message}\n`);
    }
    if (presignForwarder) {
      try {
        await follower.read((snapshot) => presignForwarder.refresh(snapshot));
        // Not awaited: a catch-up round talks to other servers and must never hold up chain following.
        presignForwarder
          .pull((reader) => follower.read(reader))
          .catch((error) => {
            process.stderr.write(`zerosats node: presignature catch-up failed, retrying later: ${error.message}\n`);
          });
      } catch (error) {
        process.stderr.write(`zerosats node: presignature forwarding refresh failed: ${error.message}\n`);
      }
    }
    // After relay bookkeeping, so a slow mempool query never delays it; refreshIfDue logs its own failures.
    const refreshAnchorMempool = () => anchorMempool.refreshIfDue({ height: follower.height });
    // Relay bookkeeping never stops chain following: an RPC or journal error here is logged and retried next poll.
    if (!relayQuoteService) {
      await refreshAnchorMempool();
      return;
    }
    // Not awaited: the first scan of a full mempool takes a while and must not hold up the bookkeeping below.
    void relaySpendGuard.refresh();
    await runRelayBookkeeping();
    await refreshAnchorMempool();
    await relayFunds.refresh();
  }, pollMilliseconds);
  // M22: queued forwards go out once a second, each peer within its own limits (presign-forwarding.mjs).
  const forwardPump = presignForwarder
    ? setInterval(() => {
        if (shutdown.stopping) return;
        presignForwarder.pump().catch((error) => {
          process.stderr.write(`zerosats node: presignature forwarding failed: ${error.message}\n`);
        });
      }, 1_000)
    : null;
  shutdown.attach({
    server,
    clearPoll: () => {
      clearInterval(poll);
      if (forwardPump) clearInterval(forwardPump);
      // No forwarding or catch-up request starts after the signal; queued catch-ups end at once.
      presignForwarder?.stop();
    },
    flush: async () => {
      if (presignPersistence) await presignPersistence.flush();
    },
  });
}

main().catch((error) => {
  const code = error?.code ? ` code=${error.code}` : "";
  process.stderr.write(`zerosats node failed to start${code}: ${error.message}\n`);
  process.exit(1);
});
