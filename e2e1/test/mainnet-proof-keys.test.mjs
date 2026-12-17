// Proof keys per network: the test networks keep the development keys, mainnet has its own column, and nothing on
// mainnet may run while that column is empty or holds a development key.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import regtestConfig from "../config.json" with { type: "json" };
import signetConfig from "../config.signet.json" with { type: "json" };
import {
  CLAIM_RHO_DOMAIN,
  MINT_RHO_DOMAIN,
  VERIFICATION_KEY_CANONICAL_SHA256,
  verificationKeyCanonicalSha256For,
} from "../../packages/zsat-core/src/params/consensus.mjs";
import {
  VERIFICATION_KEY_SHA256,
  verificationKeySha256For,
} from "../../packages/zsat-core/src/params/verification-key-files.mjs";
import {
  REFUSED_DEVELOPMENT_KEY_DIGESTS,
  REFUSED_REHEARSAL_KEY_DIGESTS,
} from "../../packages/zsat-core/src/params/refused-proof-keys.mjs";
import { PROOF_ARTIFACTS, proofArtifactsFor } from "../../packages/zsat-core/src/params/proof-artifacts.mjs";
import {
  assertMarketConfigMatchesConsensus,
  assertMintConfigMatchesConsensus,
  assertNodeConfigMatchesConsensus,
} from "../../packages/zsat-core/src/params/market-config.mjs";
import { assertMainnetProofKeys } from "../../packages/zsat-core/src/params/mainnet-launch-guard.mjs";
import {
  assertStatusViewMatchesProtocol,
  protocolDestinations,
} from "../../packages/zsat-core/src/rules/protocol-destinations.mjs";
import { rethrowVerificationKeyError } from "../../packages/zsat-core/src/rules/verification-key-errors.mjs";
import { validateNodeStartupConfiguration } from "../node-api/network-safety.mjs";
import { createRelayDraftValidator } from "../node-api/relay-validation.mjs";
import {
  createFormalReplayCallbacks,
  loadFormalReplayProofKeySha256,
  preloadVerificationKeys,
} from "../src/formal-replay-callbacks.mjs";
import { loadPinnedProofArtifact } from "../src/proof-artifacts-browser.mjs";
import { setWalletNetwork } from "../wallet-api/wallet-network.mjs";
import { createClaimOwnerProofInBrowser } from "../src/claim-owner-browser.mjs";
import { createHoldProofInBrowser } from "../src/proofs-browser.mjs";
import { verifyClaimOwnerProof } from "../src/claim-owner-proof.mjs";
import { verifyListingProof } from "../src/market-proof-verifier.mjs";
import { loadVerificationKey } from "../src/verification-keys.mjs";
import { transferRelayRequest } from "./helpers/relay-transfer-request.mjs";

const keyPath = (circuit) => new URL(`../build/${circuit}/verification_key.json`, import.meta.url).pathname;
const NOT_PINNED = { code: "ERR_VERIFICATION_KEY_NOT_PINNED" };
const digest = (value) => createHash("sha256").update(value).digest("hex");

// A complete mainnet column as the ceremony would leave it; the values are made up here.
function ceremonyTables() {
  const artifact = (name) => ({
    file: `${name}.zkey`,
    bytes: 100,
    sha256: digest(name),
  });
  return {
    verificationKeySha256: {
      claimOwner: digest("vk-claim"),
      transfer2x2Referral: digest("vk-transfer"),
      hold: "",
    },
    verificationKeyCanonicalSha256: {
      claimOwner: digest("c-claim"),
      transfer2x2Referral: digest("c-transfer"),
    },
    artifacts: {
      // A circuit's wasm does not depend on the key, so the ceremony may keep the test networks' file.
      claimOwner: {
        wasm: PROOF_ARTIFACTS.claimOwner.wasm,
        zkey: artifact("claim_owner"),
      },
      transfer2x2Referral: {
        wasm: PROOF_ARTIFACTS.transfer2x2Referral.wasm,
        zkey: artifact("transfer2x2-referral"),
      },
      hold: {
        verificationKeyCanonicalSha256: "",
        wasm: { file: "" },
        zkey: { file: "" },
      },
    },
  };
}

test("the test networks keep the recorded development keys and files", () => {
  for (const network of ["regtest", "signet"]) {
    assert.equal(verificationKeySha256For(network), VERIFICATION_KEY_SHA256);
    assert.equal(verificationKeyCanonicalSha256For(network), VERIFICATION_KEY_CANONICAL_SHA256);
    assert.equal(proofArtifactsFor(network), PROOF_ARTIFACTS);
  }
  // Literal copies: a changed value would cut every node off from the signet chain.
  assert.deepEqual(VERIFICATION_KEY_SHA256, {
    claimOwner: "de394b7123c289c5104a8ee9ff4b38746d926ba83abec8b706f1b1a8c7537582",
    transfer2x2Referral: "d4064181ea5a3a04f996b75e7fc416c4607abfc70de23d5cbe190e30d7a20bbe",
    hold: "5c839fc31865cd602c4c14b9323f78b7861ea41e5bd98c4ec1eb2691933f70eb",
  });
  assert.deepEqual(VERIFICATION_KEY_CANONICAL_SHA256, {
    claimOwner: "bc9dc8380f5987d910743ac76693a540823ffa0c692330cf27377e23fc56192a",
    transfer2x2Referral: "ecc73a8ce32a4c080f0b7d2bc4899fc8bc9117f2e29df35cba9393978835c159",
  });
  // The artifact table as it stood at 782fed7d6, hashed as JSON.
  assert.equal(
    digest(JSON.stringify(PROOF_ARTIFACTS)),
    "a1fbd659f256428e39418eea9d8ade2fad645a225e8a80e77ff927cf22ca70f9",
  );
});

test("an unknown network has no proof keys", () => {
  for (const read of [verificationKeySha256For, verificationKeyCanonicalSha256For, proofArtifactsFor]) {
    assert.throws(() => read("testnet4"), TypeError);
    assert.throws(() => read(undefined), TypeError);
  }
});

test("mainnet's column has the same entries as the test networks', all empty until the ceremony", () => {
  assert.deepEqual(verificationKeySha256For("mainnet"), {
    claimOwner: "",
    transfer2x2Referral: "",
    hold: "",
  });
  assert.deepEqual(verificationKeyCanonicalSha256For("mainnet"), {
    claimOwner: "",
    transfer2x2Referral: "",
  });
  const artifacts = proofArtifactsFor("mainnet");
  assert.deepEqual(Object.keys(artifacts), Object.keys(PROOF_ARTIFACTS));
  for (const circuit of Object.values(artifacts)) {
    for (const kind of ["wasm", "zkey"]) assert.deepEqual(circuit[kind], { file: "", bytes: 0, sha256: "" });
  }
  assert.throws(() => assertMainnetProofKeys(), {
    message: "MAINNET_LAUNCH_PARAMETER_UNSET: verificationKeySha256.claimOwner",
  });
});

test("the launch guard accepts a complete ceremony column, without hold", () => {
  assert.equal(assertMainnetProofKeys(ceremonyTables()), true);
});

test("the launch guard refuses every empty or malformed consensus proof value", () => {
  const cases = [
    ["verificationKeySha256.claimOwner", (tables, value) => (tables.verificationKeySha256.claimOwner = value)],
    [
      "verificationKeySha256.transfer2x2Referral",
      (tables, value) => (tables.verificationKeySha256.transfer2x2Referral = value),
    ],
    [
      "verificationKeyCanonicalSha256.claimOwner",
      (tables, value) => (tables.verificationKeyCanonicalSha256.claimOwner = value),
    ],
    [
      "verificationKeyCanonicalSha256.transfer2x2Referral",
      (tables, value) => (tables.verificationKeyCanonicalSha256.transfer2x2Referral = value),
    ],
    ...["claimOwner", "transfer2x2Referral"].flatMap((circuit) =>
      ["wasm", "zkey"].map((kind) => [
        `artifacts.${circuit}.${kind}`,
        (tables, value) =>
          (tables.artifacts[circuit][kind] = {
            file: "x",
            bytes: 1,
            sha256: value,
          }),
      ]),
    ),
  ];
  for (const [field, change] of cases) {
    for (const [value, reason] of [
      ["", "MAINNET_LAUNCH_PARAMETER_UNSET"],
      [undefined, "MAINNET_LAUNCH_PARAMETER_UNSET"],
      ["12".repeat(31), "MAINNET_PARAMETER_FORMAT_INVALID"],
    ]) {
      const tables = ceremonyTables();
      change(tables, value);
      assert.throws(() => assertMainnetProofKeys(tables), {
        message: `${reason}: ${field}`,
      });
    }
  }
  for (const broken of [{ file: "" }, { bytes: 0 }]) {
    const tables = ceremonyTables();
    Object.assign(tables.artifacts.claimOwner.zkey, broken);
    assert.throws(() => assertMainnetProofKeys(tables), {
      message: "MAINNET_LAUNCH_PARAMETER_UNSET: artifacts.claimOwner.zkey",
    });
  }
});

test("the launch guard refuses every development key, in any entry and any letter case", () => {
  const development = [
    ["verificationKeySha256", VERIFICATION_KEY_SHA256, ["claimOwner", "transfer2x2Referral", "hold"]],
    [
      "verificationKeyCanonicalSha256",
      {
        ...VERIFICATION_KEY_CANONICAL_SHA256,
        hold: PROOF_ARTIFACTS.hold.verificationKeyCanonicalSha256,
      },
      ["claimOwner", "transfer2x2Referral"],
    ],
  ];
  for (const [table, values, entries] of development) {
    for (const entry of entries) {
      for (const value of Object.values(values).flatMap((hash) => [hash, hash.toUpperCase()])) {
        const tables = ceremonyTables();
        tables[table][entry] = value;
        assert.throws(() => assertMainnetProofKeys(tables), {
          message: `MAINNET_TEST_PARAMETER_REJECTED: ${table}.${entry}`,
        });
      }
    }
  }
  for (const circuit of ["claimOwner", "transfer2x2Referral", "hold"]) {
    const tables = ceremonyTables();
    tables.artifacts[circuit].zkey = {
      ...PROOF_ARTIFACTS[circuit].zkey,
      file: "renamed.zkey",
    };
    assert.throws(() => assertMainnetProofKeys(tables), {
      message: `MAINNET_TEST_PARAMETER_REJECTED: artifacts.${circuit}.zkey`,
    });
  }
  const tables = ceremonyTables();
  tables.artifacts.hold.verificationKeyCanonicalSha256 = PROOF_ARTIFACTS.hold.verificationKeyCanonicalSha256;
  assert.throws(() => assertMainnetProofKeys(tables), {
    message: "MAINNET_TEST_PARAMETER_REJECTED: artifacts.hold.verificationKeyCanonicalSha256",
  });
});

// Both lists only grow. A new key adds its digests at the end and changes these counts; nothing else may change.
test("the permanent refusal lists keep every earlier key and have every current one", () => {
  const lists = [
    [REFUSED_DEVELOPMENT_KEY_DIGESTS, 13, "3eacfd82c8fc96ce3edc49d92c94d14955354d031933c352d5b7f4c439336e0e"],
    [REFUSED_REHEARSAL_KEY_DIGESTS, 6, "7598bf816117b5c3bc08140c7f0c1a3896fdfda23f2497980be6ae17e5a72acd"],
  ];
  for (const [list, count, expected] of lists) {
    assert.equal(new Set(list).size, list.length);
    for (const entry of list) assert.match(entry, /^[0-9a-f]{64}$/);
    assert.equal(digest(list.slice(0, count).join("\n")), expected);
  }
  for (const [network, list] of [
    ["regtest", REFUSED_DEVELOPMENT_KEY_DIGESTS],
    ["signet", REFUSED_DEVELOPMENT_KEY_DIGESTS],
    ["rehearsal", REFUSED_REHEARSAL_KEY_DIGESTS],
  ]) {
    const current = [
      ...Object.values(verificationKeySha256For(network)),
      ...Object.values(verificationKeyCanonicalSha256For(network)),
      ...Object.values(proofArtifactsFor(network)).flatMap((circuit) => [
        circuit.zkey.sha256,
        circuit.verificationKeyCanonicalSha256,
      ]),
    ];
    for (const value of current.filter(Boolean)) assert.ok(list.includes(value), `${network} ${value}`);
  }
});

test("a key that was replaced long ago is still refused", () => {
  // A development TRANSFER key and a hold key that no table has any more.
  for (const old of [
    "a4192af6389546a1c60221e4ddfafee0f988ce8e1baa10c71e8fc7f1caf01226",
    "297c52f7f6cb77f7e8375da191ed884ea985cbbf16476a97606581c14e750094",
  ]) {
    assert.ok(!Object.values(VERIFICATION_KEY_SHA256).includes(old));
    for (const keySet of ["mainnet", "rehearsal"]) {
      const tables = ceremonyTables();
      tables.verificationKeySha256.transfer2x2Referral = old;
      assert.throws(() => assertMainnetProofKeys(tables, keySet), {
        message: "MAINNET_TEST_PARAMETER_REJECTED: verificationKeySha256.transfer2x2Referral",
      });
    }
  }
});

test("a mainnet node cannot load the development keys", async () => {
  for (const circuit of ["claim-owner", "transfer2x2-referral", "hold"]) {
    assert.ok(await loadVerificationKey(circuit, keyPath(circuit), "signet"));
    // Also after the same file was loaded and cached for signet.
    await assert.rejects(loadVerificationKey(circuit, keyPath(circuit), "mainnet"), NOT_PINNED);
  }
  await assert.rejects(preloadVerificationKeys("mainnet"), NOT_PINNED);
  await assert.rejects(loadFormalReplayProofKeySha256("mainnet"), NOT_PINNED);
});

test("a missing proof key stops a mainnet node instead of rejecting transactions", async () => {
  const config = {
    ...regtestConfig,
    protocol: { ...regtestConfig.protocol, network: "mainnet" },
  };
  const callbacks = createFormalReplayCallbacks(config);
  const proof = new Uint8Array(256);
  await assert.rejects(callbacks.verifyTransfer({ payload: {} }), NOT_PINNED);
  await assert.rejects(callbacks.verifyStake({ payload: {} }), NOT_PINNED);
  await assert.rejects(
    verifyListingProof({
      payload: {},
      config,
      verificationKeyPath: keyPath("transfer2x2-referral"),
    }),
    NOT_PINNED,
  );
  await assert.rejects(
    callbacks.verifyClaimOwnerProof({
      ownerId: "1",
      claimPayloadHash: "2",
      proof,
    }),
    NOT_PINNED,
  );
  // A caller that forgot the network must stop too: reported as an invalid proof, it would reject a valid CLAIM.
  await assert.rejects(verifyClaimOwnerProof({ ownerId: "1", claimPayloadHash: "2", proof }), NOT_PINNED);
  const error = Object.assign(new Error("not pinned"), NOT_PINNED);
  assert.throws(() => rethrowVerificationKeyError(error), error);
});

test("the proof-key digests a node reports are compared with its network's column", () => {
  const destinations = protocolDestinations("mainnet");
  const view = (proofKeySha256) => ({
    protocol: {
      ...destinations,
      refundRhoDomain: "6508617716810206805",
      proofKeySha256,
    },
  });
  for (const reported of [{ ...VERIFICATION_KEY_CANONICAL_SHA256 }, { claimOwner: "", transfer2x2Referral: "" }, {}]) {
    assert.throws(() => assertStatusViewMatchesProtocol(view(reported), "mainnet"), {
      code: "STATUS_VIEW_MISMATCH",
      field: "protocol.proofKeySha256.claimOwner",
    });
  }
});

test("a key object in a mainnet status view is compared with mainnet's column", async () => {
  const key = JSON.parse(await readFile(keyPath("claim-owner"), "utf8"));
  const view = { proofKeys: { claimOwner: key } };
  assert.doesNotThrow(() => assertStatusViewMatchesProtocol(view, "signet"));
  assert.throws(() => assertStatusViewMatchesProtocol(view, "mainnet"), { field: "proofKeys.claimOwner" });
});

test("a mainnet wallet cannot prove with the development files", async () => {
  const zkey = await readFile(new URL("../build/claim-owner/claim_owner-local-test.zkey", import.meta.url));
  await loadPinnedProofArtifact("claimOwner", "zkey", new Uint8Array(zkey), "signet");
  for (const source of [new Uint8Array(zkey), "https://cache.invalid/claim_owner.zkey"]) {
    await assert.rejects(loadPinnedProofArtifact("claimOwner", "zkey", source, "mainnet"), {
      code: "PROOF_ARTIFACT_NOT_PINNED",
    });
  }
});

test("the browser provers take the wallet's network", async () => {
  const readKey = async (circuit) => JSON.parse(await readFile(keyPath(circuit), "utf8"));
  const [holdKey, verificationKey] = await Promise.all([readKey("hold"), readKey("claim-owner")]);
  const claimRequest = { ownerId: "1", claimPayloadHash: "2", spendSecret: "3", wasmUrl: "", zkeyUrl: "" };
  setWalletNetwork("mainnet");
  try {
    await assert.rejects(createHoldProofInBrowser({ circuitInput: {}, verificationKey: holdKey }), {
      code: "VERIFICATION_KEY_MISMATCH",
    });
    await assert.rejects(createClaimOwnerProofInBrowser({ ...claimRequest, verificationKey }), {
      code: "PROOF_ARTIFACT_NOT_PINNED",
    });
  } finally {
    setWalletNetwork("regtest");
  }
});

test("the launch guard refuses a file named as a local test key", () => {
  const tables = ceremonyTables();
  tables.artifacts.claimOwner.zkey.file = "claim_owner-local-test.zkey";
  assert.throws(() => assertMainnetProofKeys(tables), {
    message: "MAINNET_TEST_PARAMETER_REJECTED: artifacts.claimOwner.zkey",
  });
});

test("the relay's proof check uses the node's network", async () => {
  const request = await transferRelayRequest();
  const config = {
    ...regtestConfig,
    protocol: { ...regtestConfig.protocol, network: "mainnet" },
  };
  await assert.rejects(createRelayDraftValidator({ config })(request), NOT_PINNED);
  // The same request on regtest reaches the proof check, which refuses the vector's made-up proof.
  assert.equal((await createRelayDraftValidator({ config: regtestConfig })(request)).valid, false);
});

test("MINT and CLAIM rho domains are checked against the consensus values", () => {
  for (const key of ["rho_domain", "claim_rho_domain"]) {
    const wrong = {
      ...regtestConfig,
      mint: { ...regtestConfig.mint, [key]: "6508617716810206899" },
    };
    const missing = { ...regtestConfig, mint: { ...regtestConfig.mint } };
    delete missing.mint[key];
    for (const strict of [true, false]) {
      assert.throws(() => assertMintConfigMatchesConsensus(wrong, { strict }), {
        name: "RangeError",
        message: `mint.${key} does not match its formal consensus parameter`,
      });
    }
    assert.throws(() => assertMintConfigMatchesConsensus(missing, { strict: true }), {
      name: "TypeError",
      message: `mint.${key} is required by formal consensus parameters`,
    });
    assert.throws(() => validateNodeStartupConfiguration(wrong), /does not match its formal consensus parameter/);
    assert.throws(() => validateNodeStartupConfiguration(missing), /is required by formal consensus parameters/);
  }
  assert.equal(MINT_RHO_DOMAIN, 6508617716810206804n);
  assert.equal(CLAIM_RHO_DOMAIN, 6508617716810206808n);
  for (const config of [regtestConfig, signetConfig]) {
    assert.equal(validateNodeStartupConfiguration(config, { writeWarning() {} }), true);
  }
});

test("the mainnet config template is blank, complete and refused until it is filled in", async () => {
  const template = JSON.parse(await readFile(new URL("../config.mainnet.template.json", import.meta.url), "utf8"));
  const blank = (section, path) => {
    for (const [key, value] of Object.entries(section)) {
      const field = [...path, key].join(".");
      if (value !== null && typeof value === "object") blank(value, [...path, key]);
      else assert.equal(value, field === "protocol.network" ? "mainnet" : "", `${field} must be left blank`);
    }
  };
  blank(template, []);
  assert.throws(() => validateNodeStartupConfiguration(template), {
    message: "MAINNET_LAUNCH_PARAMETER_UNSET: treasuryAddress",
  });
  // Filled with regtest's values, the template's fields alone satisfy every strict config check: none is missing.
  const filled = Object.fromEntries(
    Object.entries(template).map(([section, fields]) => [
      section,
      Object.fromEntries(Object.keys(fields).map((key) => [key, regtestConfig[section][key]])),
    ]),
  );
  assert.equal(validateNodeStartupConfiguration(filled), true);
  assertMintConfigMatchesConsensus(filled, { strict: true });
  assertMarketConfigMatchesConsensus(filled.market, { strict: true, network: "regtest" });
  assertNodeConfigMatchesConsensus(filled.nodes, { strict: true, network: "regtest" });
});
