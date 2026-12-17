import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  PROTOCOL_VALUE_UNSET,
  STATUS_PROTOCOL_MISSING,
  assertNodeStatusMatchesProtocol,
  STATUS_VIEW_MISMATCH,
  assertStatusViewMatchesProtocol,
  canonicalVerificationKeySha256,
  protocolDestinations,
  requireProtocolDestination,
} from "../../packages/zsat-core/src/rules/protocol-destinations.mjs";
import { VERIFICATION_KEY_CANONICAL_SHA256 } from "../../packages/zsat-core/src/params/consensus.mjs";
import { previewFees } from "../wallet-api/index.mjs";
import { setWalletNetwork } from "../wallet-api/wallet-network.mjs";
import { getNoReferrerPayoutAddress } from "../src/consensus-params.mjs";
import { decodeSegwitAddress } from "../../packages/zsat-core/src/encoding/bech32.mjs";
import { BITCOIN_ADDRESS_HRP } from "../../packages/zsat-core/src/params/address.mjs";
import { getStatusViewCoreAddresses } from "../../packages/zsat-core/src/status-view.mjs";

// Builders take destinations from the wallet's own network (W4); these tests run on regtest.
setWalletNetwork("regtest");

const config = JSON.parse(await readFile(new URL("../config.json", import.meta.url), "utf8"));
const claimOwnerKey = JSON.parse(
  await readFile(new URL("../build/claim-owner/verification_key.json", import.meta.url), "utf8"),
);
const transferKey = JSON.parse(
  await readFile(new URL("../build/transfer2x2-referral/verification_key.json", import.meta.url), "utf8"),
);
const honestView = () => ({
  config: structuredClone(config),
  protocol: {
    treasuryScriptHex: protocolDestinations("regtest").treasuryScriptHex,
    voucherPayoutScriptHex: protocolDestinations("regtest").voucherPayoutScriptHex,
    privacyPayoutScriptHex: protocolDestinations("regtest").privacyPayoutScriptHex,
    noReferrerPayoutScriptHex: protocolDestinations("regtest").noReferrerPayoutScriptHex,
    refundRhoDomain: "6508617716810206805",
    proofKeySha256: { ...VERIFICATION_KEY_CANONICAL_SHA256 },
  },
  proofKeys: {
    claimOwner: claimOwnerKey,
    listing: transferKey,
    stake: transferKey,
    transfer: transferKey,
  },
});
const mismatchOn = (field) => ({ code: STATUS_VIEW_MISMATCH, field });

test("regtest protocol destinations are the scripts of the pinned network addresses", () => {
  assert.deepEqual(protocolDestinations("regtest"), {
    treasuryScriptHex: config.mint.treasury_script,
    voucherPayoutScriptHex: config.mint.voucher_pool_script,
    voucherHotPayoutScriptHex: config.mint.voucher_hot_payout_script,
    privacyPayoutScriptHex: config.market.no_referrer_payout_script,
    noReferrerPayoutScriptHex: config.market.no_referrer_payout_script,
    p2aScriptHex: "51024e73",
  });
  // The internal-test signet destinations are the published test keys.
  assert.deepEqual(protocolDestinations("signet"), {
    treasuryScriptHex: "0014e4271f257e85bb53b072172b73b3e2070afd024d",
    voucherPayoutScriptHex: "0020ae33b3cc1e685af7acc33f295068b3cc648e93378c4442c3f734308138cee519",
    voucherHotPayoutScriptHex: "51202d02bede254e0cbdee1a6bef7a6bb60cbfff8fc2b8e96d974ded2ace71ad7097",
    privacyPayoutScriptHex: "5120b0980e4568144e25d8d9482b8e6c742972ae026719d8b837b148afc9cc1ad240",
    noReferrerPayoutScriptHex: "5120b0980e4568144e25d8d9482b8e6c742972ae026719d8b837b148afc9cc1ad240",
    p2aScriptHex: "51024e73",
  });
  for (const network of ["regtest", "signet", "mainnet"]) {
    const address = getNoReferrerPayoutAddress(network);
    const scriptHex = protocolDestinations(network).noReferrerPayoutScriptHex;
    if (scriptHex) assert.equal(decodeSegwitAddress(BITCOIN_ADDRESS_HRP[network], address), scriptHex);
    else assert.equal(address, "");
  }
  for (const network of ["regtest", "signet"]) {
    const statusAddress = getStatusViewCoreAddresses(network).privacyAddress;
    const buyConsensusScript = protocolDestinations(network).noReferrerPayoutScriptHex;
    assert.equal(decodeSegwitAddress(BITCOIN_ADDRESS_HRP[network], statusAddress), buyConsensusScript);
  }
  // Values mainnet has not fixed yet read as null, and a builder refuses them.
  assert.equal(protocolDestinations("mainnet").treasuryScriptHex, null);
  assert.throws(() => requireProtocolDestination("mainnet", "treasuryScriptHex"), {
    code: PROTOCOL_VALUE_UNSET,
    field: "treasuryScriptHex",
  });
});

test("a status view matching the protocol passes; each tampered destination or key is named", () => {
  assert.doesNotThrow(() => assertStatusViewMatchesProtocol(honestView(), "regtest"));
  const tamper = (edit) => {
    const view = honestView();
    edit(view);
    return () => assertStatusViewMatchesProtocol(view, "regtest");
  };
  const attacker = `0014${"66".repeat(20)}`;
  assert.throws(
    tamper((view) => (view.config.mint.treasury_script = attacker)),
    mismatchOn("config.mint.treasury_script"),
  );
  assert.throws(
    tamper((view) => (view.config.market.no_referrer_payout_script = attacker)),
    mismatchOn("config.market.no_referrer_payout_script"),
  );
  assert.throws(
    tamper((view) => (view.config.mint.p2a_marker_script = "51024e74")),
    mismatchOn("config.mint.p2a_marker_script"),
  );
  assert.throws(
    tamper((view) => (view.proofKeys.claimOwner = { ...claimOwnerKey, nPublic: 4 })),
    mismatchOn("proofKeys.claimOwner"),
  );
  assert.throws(
    tamper((view) => (view.proofKeys.listing = claimOwnerKey)),
    mismatchOn("proofKeys.listing"),
  );
  const statusProtocol = {
    treasuryScriptHex: protocolDestinations("regtest").treasuryScriptHex,
    voucherPayoutScriptHex: protocolDestinations("regtest").voucherPayoutScriptHex,
    privacyPayoutScriptHex: protocolDestinations("regtest").privacyPayoutScriptHex,
    noReferrerPayoutScriptHex: protocolDestinations("regtest").noReferrerPayoutScriptHex,
    refundRhoDomain: "6508617716810206805",
    proofKeySha256: { ...VERIFICATION_KEY_CANONICAL_SHA256 },
  };
  assert.throws(
    () =>
      assertNodeStatusMatchesProtocol(
        { network: "regtest", protocol: { ...statusProtocol, refundRhoDomain: "6508617716810206804" } },
        "regtest",
      ),
    mismatchOn("protocol.refundRhoDomain"),
  );
  assert.doesNotThrow(() => assertStatusViewMatchesProtocol({ protocol: statusProtocol }, "regtest"));
  for (const view of [{ network: "regtest" }, { network: "regtest", protocol: null }]) {
    assert.throws(() => assertStatusViewMatchesProtocol(view, "regtest"), {
      code: STATUS_PROTOCOL_MISSING,
      field: "protocol",
    });
  }
  assert.throws(
    () => assertStatusViewMatchesProtocol({ protocol: { ...statusProtocol, treasuryScriptHex: "00" } }, "regtest"),
    mismatchOn("protocol.treasuryScriptHex"),
  );
  assert.throws(
    () =>
      assertStatusViewMatchesProtocol(
        {
          protocol: {
            ...statusProtocol,
            proofKeySha256: {
              ...statusProtocol.proofKeySha256,
              claimOwner: "00",
            },
          },
        },
        "regtest",
      ),
    mismatchOn("protocol.proofKeySha256.claimOwner"),
  );
  // A node's /status cannot skip the check by leaving fields out.
  const honestStatus = { network: "regtest", protocol: statusProtocol };
  assert.doesNotThrow(() => assertNodeStatusMatchesProtocol(honestStatus, "regtest"));
  assert.throws(() => assertNodeStatusMatchesProtocol({ protocol: statusProtocol }, "regtest"), {
    code: STATUS_VIEW_MISMATCH,
    field: "network",
  });
  assert.throws(() => assertNodeStatusMatchesProtocol({ network: "signet", protocol: statusProtocol }, "regtest"), {
    code: STATUS_VIEW_MISMATCH,
    field: "network",
  });
  assert.throws(() => assertNodeStatusMatchesProtocol({ network: "regtest" }, "regtest"), {
    code: STATUS_PROTOCOL_MISSING,
    field: "protocol",
  });
  // Key order and whitespace do not matter, only content.
  const reordered = Object.fromEntries(Object.entries(transferKey).reverse());
  assert.equal(canonicalVerificationKeySha256(reordered), VERIFICATION_KEY_CANONICAL_SHA256.transfer2x2Referral);
});

test("wallet MINT and BUY previews refuse a status view with a swapped payout script", () => {
  const view = honestView();
  view.config.mint.voucher_pool_script = `0014${"66".repeat(20)}`;
  assert.throws(
    () =>
      previewFees({
        operation: "MINT",
        feeRateSatVb: 1,
        estimatedVsize: 100,
        requestedShares: 1,
        statusView: view,
      }),
    mismatchOn("config.mint.voucher_pool_script"),
  );
  const buyView = honestView();
  buyView.config.market.no_referrer_payout_script = `0014${"66".repeat(20)}`;
  assert.throws(
    () =>
      previewFees({
        operation: "BUY",
        feeRateSatVb: 1,
        estimatedVsize: 100,
        lots: [{ unitPriceSats: 120, valueAtomic: "100000000000" }],
        payerScriptHex: `0014${"07".repeat(20)}`,
        statusView: {
          ...buyView,
          referralBindings: new Map(),
          referrers: new Map(),
        },
      }),
    mismatchOn("config.market.no_referrer_payout_script"),
  );
});

test("the network is the wallet's own: a view naming another network, or an unhashable key, is a mismatch", () => {
  const spoofed = honestView();
  spoofed.config.protocol.network = "signet";
  assert.throws(() => assertStatusViewMatchesProtocol(spoofed, "regtest"), mismatchOn("config.protocol.network"));
  // Mainnet has not fixed its treasury yet: an honest mainnet view carrying one is not judged on it.
  const mainnetView = {
    config: {
      protocol: { network: "mainnet" },
      mint: { treasury_script: `0014${"12".repeat(20)}` },
    },
    protocol: {
      ...protocolDestinations("mainnet"),
      refundRhoDomain: "6508617716810206805",
      proofKeySha256: { ...VERIFICATION_KEY_CANONICAL_SHA256 },
    },
  };
  // Its proof keys are not pinned yet either, so no node status can pass until the ceremony's keys are.
  assert.throws(
    () => assertStatusViewMatchesProtocol(mainnetView, "mainnet"),
    mismatchOn("protocol.proofKeySha256.claimOwner"),
  );
  assert.doesNotThrow(() => assertStatusViewMatchesProtocol({ config: mainnetView.config }, "mainnet"));
  // Signet has fixed its treasury: a signet view with another treasury is a mismatch.
  const signetView = {
    config: {
      protocol: { network: "signet" },
      mint: { treasury_script: `0014${"12".repeat(20)}` },
    },
    protocol: {
      ...protocolDestinations("signet"),
      refundRhoDomain: "6508617716810206805",
      proofKeySha256: { ...VERIFICATION_KEY_CANONICAL_SHA256 },
    },
  };
  assert.throws(() => assertStatusViewMatchesProtocol(signetView, "signet"), mismatchOn("config.mint.treasury_script"));
  const bigintKey = honestView();
  bigintKey.proofKeys.transfer = { ...transferKey, nPublic: 12n };
  assert.throws(() => assertStatusViewMatchesProtocol(bigintKey, "regtest"), mismatchOn("proofKeys.transfer"));
  const cyclic = { protocol: "groth16" };
  cyclic.self = cyclic;
  const cyclicView = honestView();
  cyclicView.proofKeys.claimOwner = cyclic;
  assert.throws(() => assertStatusViewMatchesProtocol(cyclicView, "regtest"), mismatchOn("proofKeys.claimOwner"));
});

test("segwit address decoding rejects other networks, case mixing, length, version and checksum errors", async () => {
  const { decodeSegwitAddress, encodeSegwitAddress } = await import("../../packages/zsat-core/src/encoding/bech32.mjs");
  const v0 = encodeSegwitAddress("bcrt", `0014${"07".repeat(20)}`);
  assert.equal(decodeSegwitAddress("bcrt", v0.toUpperCase()), `0014${"07".repeat(20)}`);
  assert.throws(() => decodeSegwitAddress("tb", v0), /not for the tb network/);
  assert.throws(() => decodeSegwitAddress("bcrt", v0.slice(0, 10) + v0.slice(10).toUpperCase()), /mixes upper/);
  assert.throws(() => decodeSegwitAddress("bcrt", `${v0}${"q".repeat(60)}`), /longer than 90/);
  assert.throws(
    () =>
      decodeSegwitAddress(
        "bcrt",
        v0.replace(/.$/, (last) => (last === "q" ? "p" : "q")),
      ),
    /checksum/,
  );
  assert.throws(() => decodeSegwitAddress("bcrt", "bcrtqqqqqq"), /no separator/);
  // A v0 program encoded with the bech32m constant is the wrong variant.
  const { bech32Encode, bytesToBech32Words, BECH32M_CONST } = await import(
    "../../packages/zsat-core/src/encoding/bech32.mjs"
  );
  const wrongVariant = bech32Encode("bcrt", [0, ...bytesToBech32Words(new Uint8Array(20).fill(7))], BECH32M_CONST);
  assert.throws(() => decodeSegwitAddress("bcrt", wrongVariant), /checksum is invalid/);
});

test("checkedProtocol uses the configured wallet network and unknown networks are refused", async () => {
  const { checkedProtocol } = await import("../wallet-api/shared.mjs");
  const { setWalletNetwork } = await import("../wallet-api/wallet-network.mjs");
  assert.equal(checkedProtocol(honestView()).network, "regtest");
  assert.throws(() => setWalletNetwork("testnet"), /unsupported wallet network testnet/);
});

test("a node config whose MINT payment scripts differ from its network's protocol values is refused", async () => {
  const { assertMintConfigMatchesConsensus } = await import("../../packages/zsat-core/src/params/market-config.mjs");
  assert.doesNotThrow(() => assertMintConfigMatchesConsensus(config));
  const swapped = structuredClone(config);
  swapped.mint.treasury_script = `0014${"66".repeat(20)}`;
  assert.throws(() => assertMintConfigMatchesConsensus(swapped), /mint.treasury_script does not match the regtest/);
  const swappedMarker = structuredClone(config);
  swappedMarker.mint.p2a_marker_script = "51024e74";
  assert.throws(() => assertMintConfigMatchesConsensus(swappedMarker), /mint.p2a_marker_script does not match/);
});

test("the signet node config carries exactly the signet protocol destinations", async () => {
  const { assertMarketConfigMatchesConsensus, assertMintConfigMatchesConsensus } = await import(
    "../../packages/zsat-core/src/params/market-config.mjs"
  );
  const signetConfig = JSON.parse(await readFile(new URL("../config.signet.json", import.meta.url), "utf8"));
  const destinations = protocolDestinations("signet");
  assert.equal(signetConfig.protocol.network, "signet");
  assert.equal(signetConfig.mint.treasury_script, destinations.treasuryScriptHex);
  assert.equal(signetConfig.mint.voucher_pool_script, destinations.voucherPayoutScriptHex);
  assert.equal(signetConfig.mint.voucher_payout_script, destinations.voucherPayoutScriptHex);
  assert.equal(
    signetConfig.mint.voucher_hot_payout_address,
    "tb1p95ptah39fcxtmms6d0hh56akpjlllr7zhr5km96da54vuuddwztsu9vm3l",
  );
  assert.equal(signetConfig.mint.voucher_hot_payout_script, destinations.voucherHotPayoutScriptHex);
  assert.equal(signetConfig.market.no_referrer_payout_script, destinations.noReferrerPayoutScriptHex);
  assert.doesNotThrow(() => assertMintConfigMatchesConsensus(signetConfig, { strict: true }));
  assert.doesNotThrow(() =>
    assertMarketConfigMatchesConsensus(signetConfig.market, {
      strict: true,
      network: "signet",
    }),
  );
  assert.doesNotThrow(() => assertStatusViewMatchesProtocol({ config: signetConfig }, "signet"));
});
