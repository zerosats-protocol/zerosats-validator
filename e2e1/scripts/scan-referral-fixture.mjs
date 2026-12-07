import { readFile } from "node:fs/promises";
import { scanReferralNote } from "../src/referral-note.mjs";
const [metadataPath, keysPath] = process.argv.slice(2);
const metadata = JSON.parse(await readFile(metadataPath, "utf8"));
const keys = JSON.parse(await readFile(keysPath, "utf8"));
const referral = metadata.referral;
if (!referral) throw new Error("fixture has no referral reward note");
const result = await scanReferralNote(
  Buffer.from(keys.viewSecretKeyHex, "hex"),
  Buffer.from(referral.rewardCiphertextHex, "hex"),
  referral.rewardCommitment,
  { referrerPk: referral.rewardOwnerPk, value: referral.rewardValueAtomic },
);
if (!result.ok) throw new Error(result.reason);
process.stdout.write(
  JSON.stringify({
    ok: true,
    shares: metadata.shares,
    valueAtomic: result.note.value,
    credits: result.note.credits,
    ciphertextBytes: referral.rewardCiphertextBytes,
  }),
);
process.exit(0);
