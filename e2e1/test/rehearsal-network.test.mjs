// The rehearsal network runs mainnet's launch rules on Bitcoin signet. These tests pin the only places where it differs
// from mainnet, and that it shares no address, key or name with any other network.
import test from "node:test";
import assert from "node:assert/strict";
import rehearsalConfig from "../config.rehearsal.json" with { type: "json" };
import signetConfig from "../config.signet.json" with { type: "json" };
import * as addressParameters from "../../packages/zsat-core/src/params/address.mjs";
import * as consensus from "../../packages/zsat-core/src/params/consensus.mjs";
import { launchPhaseFor } from "../../packages/zsat-core/src/params/launch-phase.mjs";
import { assertMainnetLaunchParameters } from "../../packages/zsat-core/src/params/mainnet-launch-guard.mjs";
import { assertMainnetProofKeys } from "../../packages/zsat-core/src/params/launch-proof-keys.mjs";
import { proofArtifactsFor } from "../../packages/zsat-core/src/params/proof-artifacts.mjs";
import { ruleVersionsFor } from "../../packages/zsat-core/src/params/rule-versions.mjs";
import { verificationKeySha256For } from "../../packages/zsat-core/src/params/verification-key-files.mjs";
import { encodeSegwitAddress } from "../../packages/zsat-core/src/encoding/bech32.mjs";
import { bitcoinAddressToScriptHex } from "../../packages/zsat-core/src/encoding/bitcoin-address.mjs";
import { NODE_ACTIVATION_CODE_HRP } from "../../packages/zsat-core/src/encoding/node-activation-code.mjs";
import { buildDerivationMessage, isOfficialOrigin } from "../src/wallet-derivation-browser.mjs";
import { proofFilesDir } from "../src/proof-key-files.mjs";
import { assertRelayAllowedOnNetwork } from "../node-api/relay-quotes.mjs";

const { NETWORK_MINT_PARAMETERS, NETWORK_MARKET_PARAMETERS, NETWORK_UPGRADE_PARAMETERS } = consensus;
const NETWORKS = Object.keys(NETWORK_MINT_PARAMETERS);
const script = (byte) => `5120${byte.repeat(32)}`;

// Parameter tables of a fully configured mainnet or rehearsal, for tests: every script is one byte repeated.
function filledTables(network, [treasury, pool, hot, noReferrer, anchor]) {
  const address = (byte) => encodeSegwitAddress(addressParameters.BITCOIN_ADDRESS_HRP[network], script(byte));
  return {
    mint: {
      ...NETWORK_MINT_PARAMETERS[network],
      mintStartHeight: 1,
      treasuryAddress: address(treasury),
      voucherPoolAddress: address(pool),
      voucherHotPayoutAddress: address(hot),
    },
    market: { ...NETWORK_MARKET_PARAMETERS[network], noReferrerPayoutScriptHex: script(noReferrer) },
    upgrade: { ...NETWORK_UPGRADE_PARAMETERS[network], anchorNodeSignPkHex: anchor.repeat(32) },
  };
}

const BYTES = { mainnet: ["01", "02", "03", "04", "05"], rehearsal: ["a1", "a2", "a3", "a4", "a5"] };

// The values in the code, as the launch guard reads them.
const codeTables = (network) => ({
  mint: NETWORK_MINT_PARAMETERS[network],
  market: NETWORK_MARKET_PARAMETERS[network],
  upgrade: NETWORK_UPGRADE_PARAMETERS[network],
});

// The launch guard on `network` with `tables`. The parameter hash is cleared unless `tables` has one, so the result
// is the same before and after the start height is set. Mainnet has no proof key yet.
function guard(network, tables = codeTables(network), tablesOf = undefined) {
  const config = { protocol: { network } };
  try {
    assertMainnetLaunchParameters(config, { genesisParameterHash: "", ...tables, tablesOf });
  } catch (error) {
    const last = { mainnet: "verificationKeySha256.claimOwner", rehearsal: "genesisParameterHash" }[network];
    if (error.message === `MAINNET_LAUNCH_PARAMETER_UNSET: ${last}`) return "only the last value is missing";
    return error.message;
  }
  return "accepted";
}

function differences(left, right) {
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  return [...keys].filter((key) => {
    try {
      assert.deepEqual(left[key], right[key]);
      return false;
    } catch {
      return true;
    }
  });
}

test("the rehearsal differs from mainnet in its addresses, start height and mint duration, and in nothing else", () => {
  const filled = {
    mainnet: filledTables("mainnet", BYTES.mainnet),
    rehearsal: filledTables("rehearsal", BYTES.rehearsal),
  };
  assert.deepEqual(differences(filled.mainnet.mint, filled.rehearsal.mint), [
    "durationBlocks",
    "treasuryAddress",
    "voucherPoolAddress",
    "voucherHotPayoutAddress",
  ]);
  assert.equal(NETWORK_MINT_PARAMETERS.rehearsal.durationBlocks, 1_008);
  assert.deepEqual(differences(filled.mainnet.market, filled.rehearsal.market), ["noReferrerPayoutScriptHex"]);
  assert.deepEqual(differences(filled.mainnet.upgrade, filled.rehearsal.upgrade), ["anchorNodeSignPkHex"]);
  assert.deepEqual(ruleVersionsFor("rehearsal"), ruleVersionsFor("mainnet"));
  assert.equal(launchPhaseFor("rehearsal").staged, true);
  assert.equal(launchPhaseFor("rehearsal").phaseTwoOpeningHeight, null);
  for (const ruleVersion of [1, 2, 3, 4]) {
    assert.equal(
      consensus.minimumStakeAtomicForRuleVersion("rehearsal", ruleVersion),
      consensus.minimumStakeAtomicForRuleVersion("mainnet", ruleVersion),
    );
  }
});

test("the rehearsal has proof keys and files of its own, neither mainnet's nor the development ones", () => {
  for (const keysOf of [verificationKeySha256For, consensus.verificationKeyCanonicalSha256For]) {
    for (const [circuit, digest] of Object.entries(keysOf("rehearsal"))) {
      if (circuit === "hold") continue;
      assert.match(digest, /^[0-9a-f]{64}$/);
      for (const other of ["mainnet", "signet"]) assert.ok(!Object.values(keysOf(other)).includes(digest), other);
    }
  }
  for (const [circuit, { zkey }] of Object.entries(proofArtifactsFor("rehearsal"))) {
    if (circuit === "hold") continue;
    assert.match(zkey.file, /-rehearsal-only\.zkey$/);
    assert.notEqual(zkey.sha256, proofArtifactsFor("signet")[circuit].zkey.sha256);
  }
  const directories = ["mainnet", "rehearsal", "signet"].map((network) => proofFilesDir("claim-owner", network));
  assert.equal(new Set(directories).size, 3);
});

const REHEARSAL_KEYS = {
  verificationKeySha256: verificationKeySha256For("rehearsal"),
  verificationKeyCanonicalSha256: consensus.verificationKeyCanonicalSha256For("rehearsal"),
  artifacts: proofArtifactsFor("rehearsal"),
};
// A complete column with made-up digests, as the ceremony would leave it.
function sealedKeys() {
  const pin = (byte) => ({ file: "x", bytes: 1, sha256: byte.repeat(32) });
  return {
    verificationKeySha256: { claimOwner: "11".repeat(32), transfer2x2Referral: "22".repeat(32), hold: "" },
    verificationKeyCanonicalSha256: { claimOwner: "33".repeat(32), transfer2x2Referral: "44".repeat(32) },
    artifacts: {
      claimOwner: { wasm: pin("55"), zkey: pin("66") },
      transfer2x2Referral: { wasm: pin("77"), zkey: pin("88") },
      hold: proofArtifactsFor("mainnet").hold,
    },
  };
}

test("the launch guard accepts the rehearsal's keys on the rehearsal and refuses every one of them on mainnet", () => {
  assert.equal(assertMainnetProofKeys(undefined, "rehearsal"), true);
  assert.throws(() => assertMainnetProofKeys(REHEARSAL_KEYS), { message: /^MAINNET_TEST_PARAMETER_REJECTED: / });
  assert.equal(assertMainnetProofKeys(sealedKeys()), true);
  for (const circuit of ["claimOwner", "transfer2x2Referral"]) {
    for (const table of ["verificationKeySha256", "verificationKeyCanonicalSha256"]) {
      const keys = sealedKeys();
      keys[table][circuit] = REHEARSAL_KEYS[table][circuit];
      assert.throws(() => assertMainnetProofKeys(keys), {
        message: `MAINNET_TEST_PARAMETER_REJECTED: ${table}.${circuit}`,
      });
    }
    const zkey = REHEARSAL_KEYS.artifacts[circuit].zkey;
    // By its digest under another name, and by its name with another digest.
    for (const changed of [
      { ...zkey, file: "renamed.zkey" },
      { ...zkey, sha256: "99".repeat(32) },
    ]) {
      const keys = sealedKeys();
      keys.artifacts[circuit].zkey = changed;
      assert.throws(() => assertMainnetProofKeys(keys), {
        message: `MAINNET_TEST_PARAMETER_REJECTED: artifacts.${circuit}.zkey`,
      });
    }
  }
});

test("the rehearsal refuses development keys and accepts a complete set of others", () => {
  assert.equal(assertMainnetProofKeys(sealedKeys(), "rehearsal"), true);
  for (const [table, keysOf] of [
    ["verificationKeySha256", verificationKeySha256For],
    ["verificationKeyCanonicalSha256", consensus.verificationKeyCanonicalSha256For],
  ]) {
    const keys = sealedKeys();
    keys[table].claimOwner = keysOf("signet").claimOwner;
    assert.throws(() => assertMainnetProofKeys(keys, "rehearsal"), {
      message: `MAINNET_TEST_PARAMETER_REJECTED: ${table}.claimOwner`,
    });
  }
  // The whole guard, as a node of each network runs it, with everything else filled in.
  const hashes = { genesisRuleHash: "b1".repeat(32), genesisParameterHash: "b2".repeat(32) };
  for (const [network, expected] of [
    ["rehearsal", "accepted"],
    ["mainnet", "MAINNET_TEST_PARAMETER_REJECTED: verificationKeySha256.claimOwner"],
  ]) {
    const tables = { ...filledTables(network, BYTES[network]), ...hashes, proofKeys: REHEARSAL_KEYS };
    assert.equal(guard(network, tables), expected);
  }
});

test("no two networks share a prefix, a signing message or a set launch value", () => {
  const distinct = (values) => assert.equal(new Set(values).size, values.length, values.join(", "));
  for (const table of [addressParameters.ADDRESS_HRP, addressParameters.REFERRAL_CODE_HRP, NODE_ACTIVATION_CODE_HRP]) {
    assert.deepEqual(Object.keys(table).sort(), [...NETWORKS].sort());
    distinct(Object.values(table));
  }
  distinct(NETWORKS.map((network) => buildDerivationMessage({ network, purpose: "spend-key-v1" })));
  assert.match(
    buildDerivationMessage({ network: "rehearsal", purpose: "spend-key-v1" }),
    /\nnetwork: rehearsal - key-v1$/,
  );
  // An unset value is empty; once set, the guard below keeps it apart as well.
  const scripts = NETWORKS.flatMap((network) => {
    const { treasuryAddress, voucherPoolAddress, voucherHotPayoutAddress } = NETWORK_MINT_PARAMETERS[network];
    return [
      ...[treasuryAddress, voucherPoolAddress, voucherHotPayoutAddress]
        .filter(Boolean)
        .map((address) => bitcoinAddressToScriptHex(address, network)),
      NETWORK_MARKET_PARAMETERS[network].noReferrerPayoutScriptHex,
    ];
  });
  distinct(scripts.filter(Boolean));
  distinct(NETWORKS.map((network) => NETWORK_UPGRADE_PARAMETERS[network].anchorNodeSignPkHex).filter(Boolean));
});

test("the launch guard holds the rehearsal back until its values are set", () => {
  const noTreasury = filledTables("rehearsal", BYTES.rehearsal);
  noTreasury.mint.treasuryAddress = "";
  assert.equal(guard("rehearsal", noTreasury), "MAINNET_LAUNCH_PARAMETER_UNSET: treasuryAddress");
  // Its own addresses and anchor key pass; the parameter hash waits for the start height, and completes it.
  assert.equal(guard("rehearsal"), "only the last value is missing");
  assert.equal(guard("rehearsal", { ...codeTables("rehearsal"), genesisParameterHash: "b2".repeat(32) }), "accepted");
  assert.equal(guard("rehearsal", filledTables("rehearsal", BYTES.rehearsal)), "only the last value is missing");
  const noAnchor = filledTables("rehearsal", BYTES.rehearsal);
  noAnchor.upgrade.anchorNodeSignPkHex = "";
  assert.equal(guard("rehearsal", noAnchor), "MAINNET_LAUNCH_PARAMETER_UNSET: anchorNodeSignPkHex");
  assert.equal(
    guard("rehearsal", {
      ...filledTables("rehearsal", BYTES.rehearsal),
      launchPhase: { staged: true, phaseTwoOpeningHeight: 9 },
    }).split(":")[0],
    "MAINNET_PHASE_TWO_BLOCKED",
  );
});

test("mainnet and the rehearsal refuse each other's addresses and anchor key, and signet's", () => {
  const filled = {
    mainnet: filledTables("mainnet", BYTES.mainnet),
    rehearsal: filledTables("rehearsal", BYTES.rehearsal),
  };
  const tablesOf = (network) => filled[network] ?? codeTables(network);
  const fields = ["treasuryAddress", "voucherPoolAddress", "voucherHotPayoutAddress", "noReferrerPayoutScriptHex"];
  for (const [network, other] of [
    ["mainnet", "rehearsal"],
    ["rehearsal", "mainnet"],
  ]) {
    assert.equal(guard(network, filled[network], tablesOf), "only the last value is missing");
    fields.forEach((field, index) => {
      const bytes = [...BYTES[network]];
      bytes[index] = BYTES[other][(index + 1) % 4]; // Any script of the other network, not only the same role's.
      assert.equal(guard(network, filledTables(network, bytes), tablesOf), `MAINNET_TEST_PARAMETER_REJECTED: ${field}`);
    });
    for (const anchor of [BYTES[other][4].repeat(32), NETWORK_UPGRADE_PARAMETERS.signet.anchorNodeSignPkHex]) {
      const tables = filledTables(network, BYTES[network]);
      tables.upgrade.anchorNodeSignPkHex = anchor;
      assert.equal(guard(network, tables, tablesOf), "MAINNET_TEST_PARAMETER_REJECTED: anchorNodeSignPkHex");
    }
  }
  const signetTreasury = filledTables("rehearsal", BYTES.rehearsal);
  signetTreasury.mint.treasuryAddress = NETWORK_MINT_PARAMETERS.signet.treasuryAddress;
  assert.equal(guard("rehearsal", signetTreasury, tablesOf), "MAINNET_TEST_PARAMETER_REJECTED: treasuryAddress");
});

test("signet keeps its error for a mistyped address, though the rehearsal has the same Bitcoin prefix", () => {
  const signetAddress = NETWORK_MINT_PARAMETERS.signet.treasuryAddress;
  assert.equal(
    bitcoinAddressToScriptHex(signetAddress, "rehearsal"),
    bitcoinAddressToScriptHex(signetAddress, "signet"),
  );
  const mistyped = `${signetAddress.slice(0, -1)}q`;
  for (const network of ["signet", "rehearsal"]) {
    assert.throws(() => bitcoinAddressToScriptHex(mistyped, network), { code: "ADDRESS_INVALID" });
  }
  assert.throws(() => bitcoinAddressToScriptHex(signetAddress, "mainnet"), { code: "ADDRESS_WRONG_NETWORK" });
});

test("the rehearsal relay stays off, and its site is only the origin named at build time", () => {
  const signetGenesis = signetConfig.protocol.bitcoin_regtest_genesis_hash;
  assert.throws(() => assertRelayAllowedOnNetwork("rehearsal", signetGenesis), {
    message: /^ZSAT_RELAY_ENABLED is refused on rehearsal: /,
  });
  const origin = "https://rehearsal.example";
  assert.equal(isOfficialOrigin("https://zerosats.com", "rehearsal"), false);
  assert.equal(isOfficialOrigin(origin, "rehearsal"), false);
  assert.equal(isOfficialOrigin(origin, "rehearsal", { extraSignetOrigins: [origin] }), true);
  assert.equal(isOfficialOrigin(origin, "mainnet", { extraSignetOrigins: [origin] }), false);
});

test("config.rehearsal.json holds the rehearsal's parameters and addresses", () => {
  const mint = NETWORK_MINT_PARAMETERS.rehearsal;
  const market = NETWORK_MARKET_PARAMETERS.rehearsal;
  assert.equal(rehearsalConfig.protocol.network, "rehearsal");
  assert.equal(
    rehearsalConfig.protocol.bitcoin_regtest_genesis_hash,
    signetConfig.protocol.bitcoin_regtest_genesis_hash,
  );
  assert.equal(rehearsalConfig.mint.stage_shares, mint.stageShares);
  assert.equal(rehearsalConfig.mint.max_shares, mint.totalShares);
  assert.equal(rehearsalConfig.mint.lock_duration_blocks, mint.durationBlocks);
  assert.equal(BigInt(rehearsalConfig.nodes.stake_atomic_zsat), market.minimumStakeAtomic);
  assert.equal(rehearsalConfig.market.min_valid_nodes_to_open, market.minimumNodes);
  assert.equal(rehearsalConfig.market.open_warmup_blocks, market.marketWarmupBlocks);
  assert.equal(rehearsalConfig.market.open_fallback_delay_blocks, market.openFallbackDelayBlocks);
  assert.equal(rehearsalConfig.mint.treasury_address, mint.treasuryAddress);
  assert.equal(rehearsalConfig.mint.voucher_pool_address, mint.voucherPoolAddress);
  assert.equal(rehearsalConfig.mint.voucher_hot_payout_address, mint.voucherHotPayoutAddress);
  assert.equal(rehearsalConfig.market.no_referrer_payout_script, market.noReferrerPayoutScriptHex);
});
