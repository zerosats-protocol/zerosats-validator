// Shared sealing/pinning/public-audit checks; ceremony/README.md steps 4, 6–8.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { capturingLogger, sha256File, verifyChain, zKey, zkeyName } from "./lib.mjs";

export function requireSecretContributions(contributions) {
  if (!Array.isArray(contributions) || !contributions.some((entry) => !entry.beaconHash)) {
    throw new Error("CEREMONY_SECRET_REQUIRED: at least one verified secret contribution is required");
  }
}

/**
 * Refuse a chain in which a participant's contribution is a beacon: its "secret" is derived from a public value, so it
 * adds nothing, and a key with one can never be sealed (the record's rounds would not be the key's contributions).
 */
export function requireNoBeacon(contributions) {
  const beacon = contributions.find((entry) => entry.beaconHash);
  if (beacon) {
    throw new Error(
      `CEREMONY_CONTRIBUTION_KIND: contribution #${beacon.index} (${beacon.name}) is a beacon, ` +
        "not a secret contribution",
    );
  }
}

export function requireContributionPrefix(actual, expected) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error("CEREMONY_CONTRIBUTIONS: contribution list differs from the transcript or previous round");
  }
}

export function verifySealedContributions(contributions, blockHash, previous) {
  // README step 6: bind the final contribution to an actual Bitcoin block hash, never two absent values.
  if (typeof blockHash !== "string" || !/^[0-9a-fA-F]{64}$/.test(blockHash)) {
    throw new Error("CEREMONY_BLOCK_HASH: beacon blockHash must be 64 hex characters");
  }
  requireSecretContributions(contributions.slice(0, -1));
  requireNoBeacon(contributions.slice(0, -1));
  const finalBeaconHash = contributions.at(-1)?.beaconHash;
  if (!finalBeaconHash || finalBeaconHash !== blockHash) {
    throw new Error("CEREMONY_BEACON: final key is not sealed by the announced beacon");
  }
  if (previous) requireContributionPrefix(contributions.slice(0, -1), previous);
}

export async function exportVerificationKeyBytes(zkeyPath) {
  const vk = await zKey.exportVerificationKey(zkeyPath, capturingLogger({ echo: false }));
  // Exact snarkjs export byte format, shared with sealing; no JSON reserialization of the published file.
  return JSON.stringify(vk, null, 1) + "\n";
}

export async function verifyFinalKey({ circuit, ceremonyDir, buildDir, ptauPath, transcript, pinnedHash }) {
  // README steps 5b–6: the sealed beacon must use the height announced before the last contribution.
  if (transcript.beacon.blockHeight !== transcript.announcedBeaconHeight) {
    throw new Error("CEREMONY_BEACON_HEIGHT: beacon blockHeight must equal announcedBeaconHeight");
  }
  const final = transcript.final[circuit.id];
  const r1csPath = resolve(buildDir, circuit.id, circuit.r1cs);
  const published = transcript.build.circuits.find((row) => row.id === circuit.id);
  if (!published || (await sha256File(r1csPath)) !== published.r1csSha256) {
    throw new Error(`${circuit.id}: R1CS differs from the ceremony's`);
  }
  if ((await sha256File(ptauPath)) !== transcript.phase1.sha256) throw new Error("phase-1 file differs");
  const zkeyPath = resolve(ceremonyDir, "final", zkeyName(circuit.id));
  if ((await sha256File(zkeyPath)) !== final.zkeySha256) throw new Error(`${circuit.id}: final zkey file differs`);
  const result = await verifyChain({ r1csPath, ptauPath, zkeyPath });
  verifySealedContributions(result.contributions, transcript.beacon.blockHash);
  requireContributionPrefix(result.contributions, final.contributions);
  const vkBytes = await exportVerificationKeyBytes(zkeyPath);
  const vkHash = createHash("sha256").update(vkBytes).digest("hex");
  if (vkHash !== final.verificationKeySha256) {
    throw new Error(`${circuit.id}: verification key exported from zkey differs from transcript`);
  }
  const vkPath = resolve(ceremonyDir, "final", `${circuit.id}.verification_key.json`);
  if (!(await readFile(vkPath)).equals(Buffer.from(vkBytes))) {
    throw new Error(`${circuit.id}: verification key file differs from verified zkey`);
  }
  if (pinnedHash !== undefined && pinnedHash !== vkHash) {
    throw new Error(`${circuit.id}: consensus pins a different verification key`);
  }
  return { contributions: result.contributions, vkBytes, vkHash };
}
