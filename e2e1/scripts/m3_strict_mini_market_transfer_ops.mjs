import { allocateViewKeyIndexes } from "../wallet-api/view-key-index.mjs";
import { proveWithPlannedChange } from "./helpers/proof-carrier-change.mjs";

export async function createMarketTransferOperations(context) {
  const {
    listingVkPath,
    readFile,
    marketView,
    walletScript,
    ensureFundingCoins,
    signBuiltDraft,
    rpc,
    support,
    createKnownNoteSpendProof,
    configPath,
    wasmPath,
    zkeyPath,
    buildTransfer,
    pubSchnorr,
    secret,
    currentReplay,
    config,
  } = context;
  const transferVk = JSON.parse(await readFile(listingVkPath, "utf8"));
  const testViewSeedHex = "08e2c5".padEnd(64, "0");
  // Viewing-key indexes for this phase's change notes, from the wallet's allocator.
  const usedViewKeyIndexes = [];
  const transferView = (result, height) => {
    const view = marketView(result, height);
    return { ...view, proofKeys: { ...view.proofKeys, transfer: transferVk } };
  };
  const transferFunding = async (count) => {
    const owner = await walletScript(19);
    return ensureFundingCoins(owner, count, 19);
  };
  const broadcastTransferDraft = async (draft, label, keyIds = []) => {
    const raws = signBuiltDraft(draft, keyIds);
    const commitTxid = await rpc("sendrawtransaction", [raws[0].rawTransactionHex]);
    await support.mine(1);
    const revealHex = raws[1].rawTransactionHex;
    const acceptedByCore = (await rpc("testmempoolaccept", [[revealHex], 0]))[0];
    if (!acceptedByCore.allowed) {
      throw new Error(
        `${label} rejected by Core: ${JSON.stringify({
          result: acceptedByCore,
          networkFeeSats: String(draft.networkFeeSats),
          estimatedVsize: String(draft.estimatedVsize),
        })}`,
      );
    }
    const txid = await rpc("sendrawtransaction", [revealHex, 0]);
    await support.mine(1);
    return { txid, commitTxid, networkFeeSats: String(draft.networkFeeSats) };
  };
  const makeTransfer = async ({ note, spendSecret, result, anchorRows = [], label, fundingOverride = null }) => {
    const height = await rpc("getblockcount");
    const { change: changeViewKeyIndex } = allocateViewKeyIndexes(["change"], { usedViewKeyIndexes });
    usedViewKeyIndexes.push(changeViewKeyIndex);
    const coins = fundingOverride ?? (await transferFunding(anchorRows.length > 0 ? 1 : 2));
    const prove = (extraOutputs) =>
      createKnownNoteSpendProof({
        note: {
          ...note,
          valueAtomic: String(note.valueAtomic ?? note.value),
          credits: String(note.credits),
        },
        spendSecret,
        leafCommitments: result.state.noteCommitments,
        seedHex: testViewSeedHex,
        changeViewKeyIndex,
        configPath,
        wasmPath,
        zkeyPath,
        extraOutputs,
      });
    let proof;
    if (anchorRows.length > 0) {
      // The listing anchors and the carrier pay the fee; this TRANSFER has no wallet change.
      proof = await prove([]);
    } else {
      // The outputs are bound into the proof, so the wallet change is planned by the wallet before proving.
      proof = await proveWithPlannedChange({
        prove,
        fundingUtxo: coins[0],
        marker: { sats: config.transfer.anchor_sats, scriptHex: config.mint.p2a_marker_script },
        carrierSigningPubKeyHex: Buffer.from(pubSchnorr(secret(37))).toString("hex"),
        feeRateSatVb: 1,
        changeScriptHex: coins[0].scriptHex,
        network: config.protocol.network,
      });
    }
    const anchorInputs = anchorRows.map(({ listing, lotIndex, anchorKeyId }) => {
      const lot = listing.lots.find((row) => row.lotIndex === lotIndex);
      return {
        txid: lot.anchorOutpoint.txid,
        index: lot.anchorOutpoint.vout,
        scriptHex: lot.anchorScriptHex,
        amountSats: String(config.market.anchor_refund_sats_per_share),
        tapInternalKey: pubSchnorr(secret(anchorKeyId)),
      };
    });
    const draft = await buildTransfer({
      proofResult: proof,
      outputs: proof.outputs,
      fundingUtxos: anchorInputs.length ? anchorInputs : [coins[0]],
      carrierFundingUtxo: anchorInputs.length ? coins[0] : coins[1],
      carrierSigningPubKeyHex: Buffer.from(pubSchnorr(secret(37))).toString("hex"),
      feeRateSatVb: 1,
      feeMode: "self",
      statusView: transferView(result, height),
    });
    const anchorKeyIds = anchorRows.map((row) => row.anchorKeyId);
    const sent = await broadcastTransferDraft(draft, label, anchorKeyIds);
    const after = await currentReplay();
    return { sent, proof, after, fundingCoin: coins[0] };
  };
  return { transferView, transferFunding, broadcastTransferDraft, makeTransfer };
}
