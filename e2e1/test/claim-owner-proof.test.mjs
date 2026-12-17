import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { buildPoseidon } from "circomlibjs";
import { createClaimOwnerProof, verifyClaimOwnerProof } from "../src/claim-owner-proof.mjs";
import { parseVerifiedVerificationKey } from "../src/verification-keys.mjs";

const poseidon = await buildPoseidon();
const ownerId = (secret) => poseidon.F.toObject(poseidon([BigInt(secret)])).toString();

test("claim_owner proves the owner secret and binds the exact claim payload hash", async () => {
  const spendSecret = "123456789123456789";
  const publicInputs = {
    ownerId: await ownerId(spendSecret),
    claimPayloadHash: "987654321",
  };
  const proof = await createClaimOwnerProof({ network: "regtest", ...publicInputs, spendSecret });
  assert.equal(await verifyClaimOwnerProof({ network: "regtest", ...publicInputs, proof }), true);
  assert.equal(
    await verifyClaimOwnerProof({ network: "regtest", ...publicInputs, claimPayloadHash: "987654322", proof }),
    false,
  );
});

test("claim_owner rejects an attacker secret for another owner id", async () => {
  const victimSecret = "123456789123456789";
  const attackerSecret = "987654321987654321";
  await assert.rejects(
    createClaimOwnerProof({
      network: "regtest",
      ownerId: await ownerId(victimSecret),
      claimPayloadHash: "24680",
      spendSecret: attackerSecret,
    }),
  );
});

test("verification key loader rejects a one-byte change to the pinned claim-owner key", async () => {
  const keyPath = resolve("build/claim-owner/verification_key.json");
  const originalBytes = await readFile(keyPath);
  const changedBytes = Buffer.from(originalBytes);
  changedBytes[0] ^= 1;

  assert.throws(() => parseVerifiedVerificationKey("claim-owner", changedBytes, "regtest"), {
    code: "ERR_VERIFICATION_KEY_HASH_MISMATCH",
  });
});

test("claim_owner public signals must match the circuit order exactly", async () => {
  const { claimOwnerPublicSignals, claimOwnerSignalsMatch } = await import(
    "../../packages/zsat-core/src/rules/claim-owner-signals.mjs"
  );
  const spendSecret = "123456789123456789";
  const statement = { ownerId: await ownerId(spendSecret), claimPayloadHash: "987654321" };
  const signals = claimOwnerPublicSignals(statement);
  assert.deepEqual(signals, [(987654321n * 987654321n).toString(), statement.ownerId, "987654321"]);
  const swapped = [signals[0], signals[2], signals[1]];
  assert.equal(claimOwnerSignalsMatch(signals, statement), true);
  assert.equal(claimOwnerSignalsMatch(swapped, statement), false);
  assert.equal(claimOwnerSignalsMatch([...signals, "0"], statement), false);

  const created = await createClaimOwnerProof({ network: "regtest", ...statement, spendSecret });
  assert.deepEqual(created.publicSignals, signals);
});
