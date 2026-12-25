// Step 5a (coordinator, after an outside contribution is verified; before sealing at the latest): record what the
// participant said in public about it. Sealing needs this for 3 outside contributions.
// Signed: the participant's attestation.txt from the round's directory, which must be byte for byte the text that
// contribute.mjs wrote for the round on record (statements.mjs), its signature made with
//   ssh-keygen -Y sign -f <private key> -n zsat-ceremony attestation.txt
// and the public key, with the address where the participant published that key.
// Usage: node ceremony/record-statement.mjs --ceremony=<dir> --round=<NNNN> --signature=<file> --public-key=<file>
//          --public-key-url=<https address>
// Posted: the address of the participant's own public post with both contribution hashes.
// Usage: node ceremony/record-statement.mjs --ceremony=<dir> --round=<NNNN> --url=<https address>
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { CIRCUITS, parseArgs } from "./lib.mjs";
import { appendToRecord, readRecord } from "./record.mjs";
import { normalizePublicKey, verifyStatement } from "./statements.mjs";

const args = parseArgs(process.argv.slice(2), ["ceremony", "round"]);
const { entries, state } = await readRecord(args.ceremony);
const row = state.rounds.find((entry) => entry.round === args.round);
if (row?.external !== true) throw new Error(`round ${args.round} is not an outside contribution`);

const signed = ["signature", "public-key", "public-key-url"].filter((name) => typeof args[name] === "string");
const isPost = typeof args.url === "string";
if (isPost ? signed.length > 0 : signed.length < 3) {
  throw new TypeError("give either --url, or --signature, --public-key and --public-key-url");
}
const statement = isPost
  ? { kind: "public-post", url: args.url }
  : {
      kind: "ssh-signature",
      message: await readFile(resolve(args.ceremony, "rounds", args.round, "attestation.txt"), "utf8"),
      signature: await readFile(args.signature, "utf8"),
      publicKey: normalizePublicKey(await readFile(args["public-key"], "utf8")),
      publicKeyUrl: args["public-key-url"],
    };
verifyStatement(row, statement);
if (isPost) {
  console.log("Open the post yourself. It must be the participant's own and have both hashes:");
  for (const { id } of CIRCUITS) console.log(`  ${id}: ${row.contributionHashes[id]}`);
}
await appendToRecord(args.ceremony, entries, [{ type: "statement", round: args.round, statement }]);
// lib.mjs loads snarkjs, which keeps curve worker threads alive; exit explicitly once the work is done.
process.exit(0);
