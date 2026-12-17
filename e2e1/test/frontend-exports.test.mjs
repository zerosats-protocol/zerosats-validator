import test from "node:test";
import assert from "node:assert/strict";
import * as params from "../src/consensus-params.mjs";
import * as consensus from "../src/consensus.mjs";
import * as consensusBrowser from "../src/consensus-browser.mjs";
import * as walletApi from "../wallet-api/index.mjs";
import * as walletBrowser from "../src/wallet-browser.mjs";
import { encodeSegwitAddress } from "../../packages/zsat-core/src/encoding/bech32.mjs";

test("./consensus/params exposes the frontend constants with their consensus values", () => {
  assert.equal(params.MAX_CLAIM_RECORDS, 50);
  assert.equal(params.MAX_CLAIM_OWNERS, 4);
  assert.equal(consensusBrowser.MAX_CLAIM_OWNERS, params.MAX_CLAIM_OWNERS);
  assert.equal(walletApi.MAX_CLAIM_OWNERS, params.MAX_CLAIM_OWNERS);
  assert.equal(walletBrowser.MAX_CLAIM_OWNERS, params.MAX_CLAIM_OWNERS);
  // The refund key gap window of isOwnStake, for wallets that walk refund key indexes in windows.
  assert.equal(walletApi.MAX_REFUND_KEY_SCAN_RANGE, 20);
  assert.equal(walletBrowser.MAX_REFUND_KEY_SCAN_RANGE, 20);
  assert.equal(params.MINT_DURATION_BLOCKS, 12_096);
  assert.equal(params.SELLER_PAYOUT_BPS, 9_200);
  assert.equal(params.REFERRER_FEE_BPS, 500);
  assert.equal(params.NODE_FEE_BPS, 300);
  assert.equal(params.MARKET_BPS_DENOMINATOR, 10_000n);
  assert.equal(params.MARKET_DUST_THRESHOLD_SATS, 546n);
  assert.equal(params.VOUCHER_FEE_COVER_SATS, 4000n);
  assert.equal(params.requiredVouchers(405, 9), 1n);
  assert.equal(params.requiredVouchers(405, 20), 3n);
  assert.equal(params.minLotPriceSatsForRuleVersion(1), 100_000n);
  assert.equal(params.minLotPriceSatsForRuleVersion(2), 100_000n);
  assert.equal(params.minLotPriceSatsForRuleVersion(3), 100_000n);
  assert.throws(() => params.minLotPriceSatsForRuleVersion(5), { name: "RangeError" });
  assert.equal(params.minimumStakeAtomicForRuleVersion("mainnet", 1), 10_000_000_000_000n);
  assert.equal(params.minimumStakeAtomicForRuleVersion("signet", 1), 100_000_000_000n);
  assert.equal(params.minimumStakeAtomicForRuleVersion("regtest", 1), 10_000_000_000_000n);
  assert.equal(params.minimumStakeAtomicForRuleVersion("signet", 2), 100_000_000_000n);
  assert.equal(params.minimumStakeAtomicForRuleVersion("signet", 3), 100_000_000_000n);
  assert.throws(() => params.minimumStakeAtomicForRuleVersion("signet", 5), { name: "RangeError" });
  assert.throws(() => params.minimumStakeAtomicForRuleVersion("testnet", 1), { name: "RangeError" });
  assert.equal(params.MIN_VALID_NODES_TO_OPEN, 10);
  assert.deepEqual(params.BITCOIN_ADDRESS_HRP, { mainnet: "bc", signet: "tb", regtest: "bcrt", rehearsal: "tb" });
  assert.deepEqual(params.NETWORK_MARKET_PARAMETERS.regtest, {
    noReferrerPayoutScriptHex: "51209e3da9e7034f292933c7d6f69d3fb2d11a6804675fe07b348fe73359f7818b60",
    minimumStakeAtomic: 10_000_000_000_000n,
    minimumNodes: 10,
    openFallbackDelayBlocks: 1008,
    fallbackMinimumNodes: 1,
    marketWarmupBlocks: 144,
    noReferrerPayoutAddress: "bcrt1pnc76necrfu5jjv786mmf60aj6ydxspr8tls8kdy0uue4naup3dsqrm5ccz",
  });
  assert.equal(params.NETWORK_MARKET_PARAMETERS.mainnet.noReferrerPayoutAddress, "");
  // ./consensus re-exports every params value unchanged.
  for (const [name, value] of Object.entries(params)) assert.equal(consensus[name], value, name);
});

test("segwit address encoding matches the BIP-173 and BIP-350 reference vectors", () => {
  assert.equal(
    encodeSegwitAddress("bc", "0014751e76e8199196d454941c45d1b3a323f1433bd6"),
    "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4",
  );
  assert.equal(
    encodeSegwitAddress("tb", "00201863143c14c5166804bd19203356da136c985678cd4d27a1b8c6329604903262"),
    "tb1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3q0sl5k7",
  );
  assert.equal(
    encodeSegwitAddress("bc", "5128751e76e8199196d454941c45d1b3a323f1433bd6751e76e8199196d454941c45d1b3a323f1433bd6"),
    "bc1pw508d6qejxtdg4y5r3zarvary0c5xw7kw508d6qejxtdg4y5r3zarvary0c5xw7kt5nd6y",
  );
  assert.throws(() => encodeSegwitAddress("bc", "76a914751e76e8199196d454941c45d1b3a323f1433bd688ac"), /not a segwit/);
  assert.throws(() => encodeSegwitAddress("bc", "0015751e76e8199196d454941c45d1b3a323f1433bd600"), /20 or 32 bytes/);
});

test("getMarketOpenStatus reports the threshold, fallback height and expected opening height", () => {
  const regtestParams = consensus.NETWORK_MARKET_PARAMETERS.regtest;
  const closed = consensus.getMarketOpenStatus(
    { marketOpenedAtHeight: null, marketCandidateSinceHeight: null, validNodeCount: 9, mintCloseHeight: 1_000 },
    2_007,
    regtestParams,
  );
  assert.deepEqual(closed, {
    open: false,
    openedAtHeight: null,
    validNodeCount: 9,
    requiredNodes: 10,
    fallbackActive: false,
    fallbackHeight: 2_008,
    candidateSinceHeight: null,
    opensAtHeight: null,
  });
  const fallback = consensus.getMarketOpenStatus(
    { marketOpenedAtHeight: null, marketCandidateSinceHeight: 2_008, validNodeCount: 1, mintCloseHeight: 1_000 },
    2_008,
    regtestParams,
  );
  assert.equal(fallback.requiredNodes, 1);
  assert.equal(fallback.fallbackActive, true);
  assert.equal(fallback.opensAtHeight, 2_152);
  const open = consensus.getMarketOpenStatus({ marketOpenedAtHeight: 2_152, validNodeCount: 0 }, 3_000, regtestParams);
  assert.equal(open.open, true);
  assert.equal(open.opensAtHeight, 2_152);
  assert.equal(consensus.getMarketOpenStatus(null, 5, regtestParams).fallbackHeight, null);
  assert.throws(() => consensus.getMarketOpenStatus(null, -1, regtestParams), /nonnegative/);
  assert.throws(() => consensus.getMarketOpenStatus(null, 5), {
    name: "TypeError",
    message: "getMarketOpenStatus needs the network's market parameters (NETWORK_MARKET_PARAMETERS[network])",
  });
});

test("TRANSFER fee estimates use the measured 2-input/1-output shape and grow per input and output", () => {
  assert.deepEqual(consensus.estimateTxVsize("TRANSFER"), { commitVsize: 153, revealVsize: 405, totalVsize: 558 });
  assert.equal(consensus.estimateTxVsize("TRANSFER", { inputCount: 3 }).revealVsize, 452);
  assert.equal(consensus.estimateTxVsize("TRANSFER", { inputCount: 4, outputCount: 2 }).revealVsize, 630);
  assert.equal(consensus.estimateTxFeeSats("TRANSFER", {}, 2).totalFeeSats, 1_116n);
  assert.throws(() => consensus.estimateTxVsize("TRANSFER", { inputCount: 1 }), /carrier and at least one/);
  assert.throws(() => consensus.estimateTxVsize("TRANSFER", { outputCount: 21 }), /outputCount/);
});

test("quoteMarketBuy and quoteCurrentPriceListingBurn are reachable through ./consensus", () => {
  const quote = consensus.quoteMarketBuy({
    grossSats: 100_000n,
    k: 1,
    hasReferrer: false,
    rules: {
      version: 1,
      sellerPayoutBps: 9_200,
      referrerFeeBps: 500,
      nodeFeeBps: 300,
      anchorRefundSats: 330,
      fixedNodeFeeSats: 2_500,
      dustThresholdSats: 546,
    },
  });
  assert.equal(quote.sellerSats, 92_000);
  assert.equal(quote.noReferrerSats, 5_000);
  assert.equal(quote.nodeSats, 3_000);
  assert.equal(typeof consensus.quoteCurrentPriceListingBurn, "function");
  assert.equal(typeof consensus.getMarketPriceView, "function");
});

test("getMarketOpenStatus follows the chain's own parameters and rejects malformed records", () => {
  const testChainParams = {
    minimumNodes: 3,
    fallbackMinimumNodes: 1,
    openFallbackDelayBlocks: 1_008,
    marketWarmupBlocks: 10,
  };
  const status = consensus.getMarketOpenStatus(
    { marketCandidateSinceHeight: 50, validNodeCount: 3, mintCloseHeight: null },
    55,
    testChainParams,
  );
  assert.equal(status.requiredNodes, 3);
  assert.equal(status.opensAtHeight, 60);
  assert.throws(
    () => consensus.getMarketOpenStatus({ mintCloseHeight: "1000" }, 5, testChainParams),
    /mintCloseHeight/,
  );
  assert.throws(() => consensus.getMarketOpenStatus({ validNodeCount: 1n }, 5, testChainParams), /validNodeCount/);
  for (const bad of [
    { minimumNodes: 0 },
    { fallbackMinimumNodes: 0 },
    { marketWarmupBlocks: -1 },
    { minimumNodes: "3" },
  ]) {
    assert.throws(() => consensus.getMarketOpenStatus(null, 5, { ...testChainParams, ...bad }), /market parameters/);
  }
  assert.equal(
    consensus.getConsensusParameters("regtest").NETWORK_MARKET_PARAMETERS.regtest.noReferrerPayoutAddress,
    params.NETWORK_MARKET_PARAMETERS.regtest.noReferrerPayoutAddress,
  );
});

test("./consensus (Node only) builds v2 state roots whose notes group commits a note root", () => {
  const names = consensus.getStateRootV2GroupNames();
  assert.ok(names.includes("notes"));
  const groupRoots = Object.fromEntries(names.map((name, index) => [name, index.toString(16).padStart(64, "0")]));
  const noteRoot = "21443572485391568159800782191812935835534334817699172242223315142338162256601";
  groupRoots.notes = consensus.notesGroupRootV2(noteRoot);
  assert.match(groupRoots.notes, /^[0-9a-f]{64}$/);
  const stateRoot = consensus.stateRootV2FromGroupRoots(groupRoots);
  assert.match(stateRoot, /^[0-9a-f]{64}$/);
  assert.equal(consensus.verifyStateRootV2NoteRoot(stateRoot, noteRoot, groupRoots), true);
  assert.equal(consensus.verifyStateRootV2NoteRoot(stateRoot, "1", groupRoots), false);
  assert.throws(() => consensus.notesGroupRootV2("0x1"), { name: "TypeError" });
  // Not part of the browser entry: these use Node's hashing and stay out of the web bundle.
  for (const name of ["notesGroupRootV2", "stateRootV2FromGroupRoots", "getStateRootV2GroupNames"]) {
    assert.equal(consensusBrowser[name], undefined, name);
  }
});
