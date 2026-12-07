// The STAKE statement from prepared spend inputs: the staked amount leaves the note tree (vPubOut), the rest returns
// as one change note. Shared by the Node STAKE prover and the browser prover; no Buffer, no node:*.
import { Bytes } from "../../packages/zsat-core/src/encoding/bytes.mjs";
import { createStakePayload } from "../../packages/zsat-core/src/encoding/market-payload-staking.mjs";
import { encryptNote } from "./exp2/note-encryption.mjs";
import { getRandomBytes } from "./random-bytes.mjs";
import { randomNonzeroField, viewPublicKeyFromHex } from "./spend-witness.mjs";

const bytesToHex = (bytes) => Bytes.from(bytes).toString("hex");

/** `minimumStakeAtomic` is the network's MIN_STAKE; `stakeAtomic` defaults to it. */
export function buildStakeStatement({
  prepared,
  stakeAtomic,
  minimumStakeAtomic,
  changeViewPkHex,
  refundViewPkHex,
  unstakeRefundPk,
  nodePayoutScriptHex,
  nodeSignPk,
  outputs,
}) {
  const stake = BigInt(stakeAtomic ?? minimumStakeAtomic);
  if (stake < BigInt(minimumStakeAtomic) || stake > prepared.totalValueAtomic) {
    throw new RangeError("STAKE amount is below minimum or exceeds the input notes");
  }
  const changeNote = {
    assetId: 0,
    value: (prepared.totalValueAtomic - stake).toString(),
    credits: prepared.totalCredits.toString(),
    rho: prepared.outputRhos[0],
    s: randomNonzeroField(),
    memoHash: getRandomBytes(32),
  };
  const changeCiphertextHex = bytesToHex(
    encryptNote(viewPublicKeyFromHex(changeViewPkHex, "change view key"), changeNote),
  );
  // The refund identity recognizes its UNSTAKE refund through this zero-value ciphertext.
  const recognition = { assetId: 0, value: "0", credits: "0", rho: "0", s: "0", memoHash: new Uint8Array(32) };
  const unstakeRecognitionCiphertextHex = bytesToHex(
    encryptNote(viewPublicKeyFromHex(refundViewPkHex, "refund view key"), recognition),
  );
  const stakeFields = {
    stakeAtomic: stake.toString(),
    nodePayoutScriptHex,
    nodeSignPk,
    unstakeRefundPk: String(unstakeRefundPk),
    unstakeRefundViewPkHex: refundViewPkHex.toLowerCase(),
    unstakeRecognitionCiphertextHex,
    noteRoot: prepared.root,
    changeCiphertextHex,
  };
  const unsigned = createStakePayload({ ...stakeFields, outputs });
  return {
    stake: stakeFields,
    unsigned,
    changeNote,
    circuitInput: {
      ...prepared.circuitInputs,
      assetId: "0",
      vPubOut: stake.toString(),
      creditsSpent: "0",
      listingMode: "1",
      listingAmount: stake.toString(),
      hbody: unsigned.hbody,
      valueOut: [changeNote.value, "0"],
      creditsOut: [changeNote.credits, "0"],
      ownerPkOut: [prepared.ownerPk, prepared.secondInputOwnerPk],
      rhoOut: prepared.outputRhos,
      sOut: [changeNote.s, randomNonzeroField()],
    },
  };
}
