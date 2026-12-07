import assert from "node:assert/strict";
import { Transaction } from "@scure/btc-signer";
import { TaprootControlBlock } from "@scure/btc-signer/psbt.js";

// Checks a draft's signingPlan against the PSBTs decoded independently: every input still to be signed is in the
// plan exactly once, every plan entry names a real unsigned input, carriers are script-path (untweaked) inputs, and
// anchor presignatures use SINGLE|ANYONECANPAY.
export function assertSigningPlanMatchesPsbts(draft) {
  assert.ok(Array.isArray(draft.signingPlan), "draft has a signingPlan");
  const expected = [];
  const mainCount = (draft.psbts ?? []).length;
  const groups = [
    ["main", draft.psbts ?? [], 0],
    ["anchor-presig", draft.anchorPresignPsbts ?? [], mainCount],
  ];
  for (const [group, psbts, offset] of groups) {
    psbts.forEach((psbt, localIndex) => {
      const psbtIndex = offset + localIndex;
      const tx = Transaction.fromPSBT(Buffer.from(psbt, "base64"));
      for (let inputIndex = 0; inputIndex < tx.inputsLength; inputIndex += 1) {
        const input = tx.getInput(inputIndex);
        const signed = input.finalScriptWitness?.length || input.tapKeySig || input.tapScriptSig?.length;
        if (signed) continue;
        expected.push({ group, psbtIndex, inputIndex, scriptPath: Boolean(input.tapLeafScript?.length) });
      }
    });
  }
  const key = (entry) => `${entry.group}:${entry.psbtIndex}:${entry.inputIndex}`;
  const planned = draft.signingPlan.map((entry) => ({
    ...entry,
    group: entry.role === "anchor-presig" ? "anchor-presig" : "main",
  }));
  assert.deepEqual(planned.map(key).sort(), expected.map(key).sort(), "plan names exactly the unsigned inputs");
  for (const entry of planned) {
    const input = expected.find((row) => key(row) === key(entry));
    assert.equal(entry.disableTweak, input.scriptPath, `${key(entry)} tweak`);
    if (entry.role === "carrier") {
      assert.ok(entry.tapLeafHashHex && entry.tapInternalKeyHex, `${key(entry)} leaf hashes`);
      const psbt = (draft.psbts ?? [])[entry.psbtIndex];
      const tx = Transaction.fromPSBT(Buffer.from(psbt, "base64"));
      const sourceInput = tx.getInput(entry.inputIndex);
      const [controlBlock, scriptWithVersion] = sourceInput.tapLeafScript[0];
      const witnessScript = sourceInput.witnessUtxo.script;
      assert.equal(entry.tapLeafScriptHex, Buffer.from(scriptWithVersion.subarray(0, -1)).toString("hex"));
      assert.equal(entry.controlBlockHex, Buffer.from(TaprootControlBlock.encode(controlBlock)).toString("hex"));
      assert.equal(entry.outputKeyHex, Buffer.from(witnessScript.subarray(2)).toString("hex"));
    }
    if (entry.role === "anchor-presig") assert.equal(entry.sighashType, 0x83, `${key(entry)} sighash`);
    assert.ok(entry.scriptHex, `${key(entry)} script`);
  }
  assert.ok(
    planned.some((entry) => entry.role === "carrier"),
    "a protocol draft signs its carrier",
  );
}
