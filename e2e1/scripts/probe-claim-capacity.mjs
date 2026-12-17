import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createClaimOwnerProof } from "../src/claim-owner-proof.mjs";
import { deriveBuyerOneTimeKey } from "../src/market-settlement.mjs";
import { computeClaimPayloadHash } from "../src/claim-payload.mjs";
import { compressGroth16Proof } from "../src/proof-point-compression.mjs";
import { buildPoseidon } from "circomlibjs";
import { ATOMIC_PER_SHARE } from "../../packages/zsat-core/src/params/consensus.mjs";

const canonical = (value) =>
  Array.isArray(value)
    ? `[${value.map(canonical).join(",")}]`
    : value && typeof value === "object"
      ? `{${Object.keys(value)
          .sort()
          .map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`)
          .join(",")}}`
      : JSON.stringify(value);
const encodeUncappedForProbe = (payload) => {
  const compact = {
    ...payload,
    proofs: payload.proofs.map((item) => ({
      ...item,
      proof: item.proof?.proof?.pi_a ? { ...item.proof, proof: compressGroth16Proof(item.proof.proof) } : item.proof,
    })),
  };
  const json = Buffer.from(canonical(compact));
  const length = Buffer.alloc(4);
  length.writeUInt32LE(json.length);
  return Buffer.concat([Buffer.from("ZSAT"), Buffer.from([1, 6, 1]), length, json]);
};
const poseidon = await buildPoseidon();
const ownerSecrets = ["123456789123456789", "987654321987654321", "246813579246813579", "135792468135792468"];
const owners = ownerSecrets.map((secret) => poseidon.F.toObject(poseidon([BigInt(secret)])).toString());
const config = JSON.parse(await readFile(new URL("../config.json", import.meta.url), "utf8"));
const seedHex = "73".repeat(32),
  claimTxid = "ab".repeat(32);

async function measure(count, ownerCount) {
  const records = [],
    selectedOwnerIds = [];
  let totalValue = 0n,
    totalCredits = 0;
  for (let i = 0; i < count; i++) {
    const ownerIndex = ownerCount === 1 ? 0 : i % ownerCount;
    const row = {
      recordId: createHash("sha256").update(`claim-cap-${count}-${ownerCount}-${i}`).digest("hex"),
      ownerId: owners[ownerIndex],
    };
    records.push({ recordId: row.recordId });
    selectedOwnerIds.push(row.ownerId);
    totalValue += ATOMIC_PER_SHARE;
    totalCredits += 5;
  }
  const usedOwners = [...new Set(selectedOwnerIds)];
  const receiver = await deriveBuyerOneTimeKey({ seedHex, keyIndex: 0 });
  const rho = poseidon.F.toObject(
    poseidon([
      BigInt(config.mint.claim_rho_domain),
      BigInt(`0x${claimTxid.slice(0, 32)}`),
      BigInt(`0x${claimTxid.slice(32)}`),
      0n,
    ]),
  );
  const commitment = poseidon.F.toObject(
    poseidon([
      BigInt(config.protocol.asset_id),
      totalValue,
      BigInt(totalCredits),
      BigInt(receiver.buyerPk),
      BigInt(rho),
    ]),
  ).toString();
  const payload = {
    type: "CLAIM",
    version: 2,
    records,
    ticket: { ownerPk: receiver.buyerPk, buyerKeyIndex: 0, commitment },
    fees: { feeSats: 1000, feeOutputIndex: 1 },
    proofs: [],
  };
  const claimPayloadHash = computeClaimPayloadHash(payload);
  for (const ownerId of usedOwners) {
    const ownerIndex = owners.indexOf(ownerId),
      spendSecret = ownerSecrets[ownerIndex];
    payload.proofs.push({
      ownerId,
      proof: await createClaimOwnerProof({ network: "regtest", ownerId, claimPayloadHash, spendSecret }),
    });
  }
  const bytes = encodeUncappedForProbe(payload);
  return {
    records: count,
    ownerCount: usedOwners.length,
    payloadBytes: bytes.length,
    required80ByteChunks: Math.ceil((bytes.length + 4) / 80),
    carrierLimitChunks: 200,
    carrierCapacityBytes: 200 * 80 - 4,
    fits: Math.ceil((bytes.length + 4) / 80) <= 200,
  };
}
const results = [];
for (const count of [1, 10, 30, 40, 50]) results.push(await measure(count, 1));
results.push(await measure(50, 4));
const out = new URL("../fixtures/stage-h-reorg/claim-capacity-probe.json", import.meta.url);
await mkdir(new URL("../fixtures/stage-h-reorg/", import.meta.url), { recursive: true });
await writeFile(
  out,
  JSON.stringify({ network: "offline payload sizing; no chain broadcast", results }, null, 2) + "\n",
);
console.log(JSON.stringify(results, null, 2));
