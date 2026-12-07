// CPFP child construction (ROADMAP "high fee" item; construction only). A stuck parent is accelerated by a child that
// spends one of its outputs: the reveal's P2A marker (anyone can spend it, with an empty witness) or the wallet's own
// change (a commit's change, or a reveal's). The child pays enough that the parent and child together reach the target
// package fee rate. The caller signs the child's wallet inputs and submits [parent, child] with Bitcoin Core's
// submitpackage (or broadcasts the child once the parent is in the mempool). Nothing here changes consensus.
import { P2A_MARKER_SCRIPT_HEX } from "../../packages/zsat-core/src/params/consensus.mjs";
import { MAX_FEE_RATE_SAT_VB, MAX_WALLET_CONSTRUCTION_FEE_SATS } from "../../packages/zsat-core/src/params/wallet.mjs";
import { feeSatsForVsize } from "../../packages/zsat-core/src/rules/fee-rate.mjs";
import { buildPsbt, estimatePsbtVsize } from "./psbt.mjs";
import { normalizeFundingUtxo, walletFundingSequence } from "./shared.mjs";

// An empty witness is one byte: the zero item count.
const P2A_WITNESS_BYTES = 1;
// Bitcoin Core's minimum relay fee rate; the child must meet it on its own as well.
const MIN_RELAY_FEE_RATE_SAT_VB = 1;
const TXID_PATTERN = /^[0-9a-f]{64}$/;

function canonicalCount(value, label) {
  const text = String(value);
  if (!/^(0|[1-9][0-9]*)$/.test(text)) throw new TypeError(`${label} must be a canonical nonnegative integer`);
  return BigInt(text);
}

function anchorInput(parentTxid, anchor) {
  if (!Number.isSafeInteger(anchor?.vout) || anchor.vout < 0)
    throw new TypeError("anchor.vout must be an output index");
  const amountSats = canonicalCount(anchor.amountSats, "anchor.amountSats").toString();
  const scriptHex = String(anchor.scriptHex ?? "").toLowerCase();
  if (anchor.kind === "p2a") {
    if (scriptHex !== P2A_MARKER_SCRIPT_HEX) throw new TypeError("a P2A anchor must be the protocol P2A marker output");
    return {
      txid: parentTxid,
      index: anchor.vout,
      witnessUtxo: { scriptHex, amountSats },
      sequence: walletFundingSequence().sequence,
      estimatedWitnessBytes: P2A_WITNESS_BYTES,
    };
  }
  if (anchor.kind === "change") {
    // The wallet's own change output, signed like any wallet funding input.
    return normalizeFundingUtxo({ ...anchor, txid: parentTxid, index: anchor.vout, scriptHex, amountSats }, "anchor");
  }
  throw new TypeError('anchor.kind must be "p2a" or "change"');
}

/**
 * Builds the CPFP child of a stuck parent.
 * - parent: { txid, vsize, feeSats } of the transaction whose output the child spends (its real vsize and fee).
 * - unconfirmedAncestors: [{ txid, vsize, feeSats }] of the parent's other unconfirmed ancestors, nearest first (a
 *   reveal's commit). The child pays enough that the parent alone, and the parent with each run of nearer ancestors,
 *   reaches the target rate together with the child.
 * - anchor: { kind: "p2a" | "change", vout, amountSats, scriptHex, ...signer fields for "change" }.
 * - fundingUtxos: further wallet UTXOs, used largest first only when the anchor alone cannot pay the child's fee.
 * - changeScriptHex: where the child's single output returns the remainder.
 * - targetFeeRateSatVb: the package fee rate (parent and child together) to reach.
 * Returns { psbt, feeSats, childVsize, packageVsize, packageFeeSats, changeSats, inputCount }.
 */
// Fable C2: a miner may take a high-fee ancestor on its own and leave the rest. So the child pays the largest shortfall
// over every chain the child can be mined with: the parent alone, the parent and its nearest ancestor, and so on up to
// every unconfirmed ancestor. Each such chain then reaches the target rate.
function largestChainShortfall(chain, childVsize, targetFeeRateSatVb) {
  let vsize = childVsize;
  let feeSats = 0n;
  let largest = null;
  for (const member of chain) {
    vsize += member.vsize;
    feeSats += member.feeSats;
    const shortfall = feeSatsForVsize(targetFeeRateSatVb, vsize) - feeSats;
    if (largest === null || shortfall > largest) largest = shortfall;
  }
  return largest;
}

// One unconfirmed transaction of the package: its txid, real vsize and fee.
function packageMember(member, label) {
  const txid = String(member?.txid ?? "").toLowerCase();
  if (!TXID_PATTERN.test(txid)) throw new TypeError(`${label}.txid must be a 32-byte hex txid`);
  if (!Number.isSafeInteger(member.vsize) || member.vsize < 1) throw new TypeError(`${label}.vsize must be positive`);
  return { txid, vsize: member.vsize, feeSats: canonicalCount(member.feeSats, `${label}.feeSats`) };
}

export function buildCpfpChild({
  parent,
  unconfirmedAncestors = [],
  anchor,
  fundingUtxos = [],
  changeScriptHex,
  targetFeeRateSatVb,
}) {
  const parentMember = packageMember(parent, "parent");
  const parentTxid = parentMember.txid;
  if (!Array.isArray(unconfirmedAncestors)) throw new TypeError("unconfirmedAncestors must be an array");
  // Fable C1: every unconfirmed ancestor (a reveal's commit, for example) counts toward the package rate.
  const ancestors = unconfirmedAncestors.map((member, index) =>
    packageMember(member, `unconfirmedAncestors[${index}]`),
  );
  const packageTxids = [parentTxid, ...ancestors.map(({ txid }) => txid)];
  if (new Set(packageTxids).size !== packageTxids.length) throw new TypeError("package transactions must be distinct");
  // The parent first, then its ancestors nearest first: the order a miner can take them from the child's side.
  const chain = [parentMember, ...ancestors];
  const ancestorsVsize = chain.reduce((sum, member) => sum + member.vsize, 0);
  const parentFeeSats = [parentMember, ...ancestors].reduce((sum, member) => sum + member.feeSats, 0n);
  if (!Number.isSafeInteger(targetFeeRateSatVb) || targetFeeRateSatVb < 1 || targetFeeRateSatVb > MAX_FEE_RATE_SAT_VB) {
    throw Object.assign(new RangeError(`targetFeeRateSatVb must be an integer from 1 to ${MAX_FEE_RATE_SAT_VB}`), {
      code: "FEE_RATE_TOO_HIGH",
    });
  }
  const changeScript = String(changeScriptHex ?? "").toLowerCase();
  if (!/^(?:[0-9a-f]{2})+$/.test(changeScript)) throw new TypeError("changeScriptHex must be a nonempty script");
  const first = anchorInput(parentTxid, anchor);
  const candidates = fundingUtxos
    .map((utxo, index) => normalizeFundingUtxo(utxo, `fundingUtxos[${index}]`))
    .sort((left, right) => {
      const difference = BigInt(right.witnessUtxo.amountSats) - BigInt(left.witnessUtxo.amountSats);
      if (difference !== 0n) return difference > 0n ? 1 : -1;
      return `${left.txid}:${left.index}` < `${right.txid}:${right.index}` ? -1 : 1;
    });
  for (let extra = 0; extra <= candidates.length; extra += 1) {
    const inputs = [first, ...candidates.slice(0, extra)];
    const childVsize = estimatePsbtVsize({ inputs, outputs: [{ scriptHex: changeScript, amountSats: "0" }] });
    const packageVsize = ancestorsVsize + childVsize;
    const packageShortfall = largestChainShortfall(chain, childVsize, targetFeeRateSatVb);
    const childMinimum = feeSatsForVsize(MIN_RELAY_FEE_RATE_SAT_VB, childVsize);
    const feeSats = packageShortfall > childMinimum ? packageShortfall : childMinimum;
    const inputSats = inputs.reduce((sum, input) => sum + BigInt(input.witnessUtxo.amountSats), 0n);
    const changeSats = inputSats - feeSats;
    if (changeSats <= 0n) continue;
    let built;
    try {
      built = buildPsbt({ inputs, outputs: [{ scriptHex: changeScript, amountSats: changeSats.toString() }] });
    } catch (error) {
      // The change is below the dust limit: the next funding UTXO is needed.
      if (error instanceof RangeError) continue;
      throw error;
    }
    if (feeSats > MAX_WALLET_CONSTRUCTION_FEE_SATS) {
      throw Object.assign(new RangeError("the CPFP child fee exceeds the wallet construction limit"), {
        code: "WALLET_FEE_LIMIT_EXCEEDED",
      });
    }
    return {
      psbt: built.psbt,
      feeSats: feeSats.toString(),
      childVsize,
      packageVsize,
      packageFeeSats: (parentFeeSats + feeSats).toString(),
      changeSats: changeSats.toString(),
      inputCount: inputs.length,
    };
  }
  throw Object.assign(new RangeError("the anchor and funding UTXOs cannot pay the CPFP child fee"), {
    code: "CPFP_INSUFFICIENT_FUNDS",
  });
}
