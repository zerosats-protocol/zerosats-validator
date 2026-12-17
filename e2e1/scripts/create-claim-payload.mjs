import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import { deriveBuyerOneTimeKey } from "../src/market-settlement.mjs";
import { deriveClaimNote } from "../src/claim-verifier.mjs";
import { computeClaimPayloadHash, encodeClaimPayload } from "../src/claim-payload.mjs";
import { createClaimOwnerProof } from "../src/claim-owner-proof.mjs";

const [inputPath, outputPath] = process.argv.slice(2);
if (!inputPath || !outputPath) throw new Error("usage: create-claim-payload.mjs <input.json> <output.json>");
const input = JSON.parse(await readFile(resolve(inputPath), "utf8"));
const config = JSON.parse(await readFile(new URL("../config.json", import.meta.url), "utf8"));
const key = await deriveBuyerOneTimeKey({ seedHex: input.seedHex, keyIndex: input.buyerKeyIndex });
const recordId = createHash("sha256")
  .update(`${String(input.mintTxid).toLowerCase()}:${input.role}`)
  .digest("hex");
const row = {
  recordId,
  ownerId: String(input.ownerId),
  oneTimeOwnerPk: key.buyerPk,
  valueAtomic: String(input.valueAtomic),
  credits: Number(input.credits),
};
const ticket = { ownerPk: key.buyerPk, buyerKeyIndex: input.buyerKeyIndex };
ticket.commitment = (await deriveClaimNote({ txid: input.claimTxid, sequence: 0, row, config })).commitment;
const payload = {
  type: "CLAIM",
  version: 2,
  records: [{ recordId }],
  ticket,
  fees: { feeSats: Number(input.feeSats), feeOutputIndex: Number(input.feeOutputIndex) },
  proofs: [],
};
const claimPayloadHash = computeClaimPayloadHash(payload);
payload.proofs.push({
  ownerId: row.ownerId,
  proof: await createClaimOwnerProof({
    network: "regtest",
    ownerId: row.ownerId,
    claimPayloadHash,
    spendSecret: String(input.spendSecret),
  }),
});
const bytes = encodeClaimPayload(payload);
await writeFile(
  resolve(outputPath),
  JSON.stringify({ payloadHex: bytes.toString("hex"), claimPayloadHash, recordId, ticket, row }, null, 2) + "\n",
  { mode: 0o600 },
);
process.exit(0);
