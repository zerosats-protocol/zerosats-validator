import { encodeReferralCode } from "../src/consensus.mjs";
import { deriveViewPublicKey } from "../src/exp2/note-encryption.mjs";

export function createMarketBuyBuilders(dependencies) {
  const {
    rpc,
    config,
    walletScript,
    fundingCoins,
    sha256,
    secret,
    pubSchnorr,
    buildBuy,
    Transaction,
    SigHash,
    chooseUnusedBuyerKeyIndex,
    marketView,
    support,
    anchorKeyIds,
    anchorScriptForKey,
    buildAnchorPresignPsbt,
    currentReplay,
    acceptedEvent,
  } = dependencies;
  let buyerSequence = 0n;
  async function buildBuyDraft(result, selections, payerKeyId, fundingOverride = null, feeRateSatVb = 1) {
    const height = await rpc("getblockcount");
    const view = marketView(result, height);
    const buyerWallet = await walletScript(payerKeyId);
    const ensureCoins = async (wallet, count) => {
      let coins;
      try {
        coins = await fundingCoins(wallet.scriptHex, count);
      } catch (error) {
        if (!String(error.message).includes("need " + count + " confirmed funding UTXOs")) throw error;
        for (let attempt = 0; attempt < 6; attempt++) {
          const fundingTxid = await rpc("sendtoaddress", [wallet.address, 10], "z1-mini");
          const fundingTransaction = await rpc("gettransaction", [fundingTxid], "z1-mini");
          await rpc("sendrawtransaction", [fundingTransaction.hex]);
          await support.mine(1);
          try {
            coins = await fundingCoins(wallet.scriptHex, count);
            break;
          } catch (retryError) {
            if (!String(retryError.message).includes("need " + count + " confirmed funding UTXOs")) throw retryError;
          }
        }
        if (!coins)
          throw new Error("unable to replenish " + count + " confirmed BUY funding UTXOs for key " + payerKeyId);
      }
      return coins;
    };
    let buyerUtxos;
    let carrierFundingUtxo;
    if (fundingOverride) {
      buyerUtxos = fundingOverride.buyerUtxos;
      carrierFundingUtxo = fundingOverride.carrierFundingUtxo;
    } else {
      const buyerCoins = await ensureCoins(buyerWallet, payerKeyId === 19 ? 2 : 1);
      const ownerCoins = payerKeyId === 19 ? buyerCoins : await ensureCoins(await walletScript(19), 2);
      buyerUtxos = payerKeyId === 19 ? [buyerCoins[0]] : [buyerCoins[0], ownerCoins[0]];
      carrierFundingUtxo = payerKeyId === 19 ? buyerCoins[1] : ownerCoins[1];
    }
    const bindingKey = Buffer.from(sha256(Buffer.from(buyerWallet.scriptHex, "hex"))).toString("hex");
    const boundReferrerPk = view.referralBindings.get(bindingKey);
    const referralCode =
      boundReferrerPk === undefined
        ? null
        : encodeReferralCode({
            network: config.protocol.network,
            ownerPk: String(boundReferrerPk),
            viewPk: deriveViewPublicKey(Buffer.from(secret(37))),
          });
    const buyerIndex = chooseUnusedBuyerKeyIndex(() => 9000n + buyerSequence++);
    const draft = await buildBuy({
      selectedLots: selections.map((item) => ({
        listingTxid: item.listingTxid,
        lotIndex: item.lotIndex,
      })),
      buyerUtxos,
      carrierFundingUtxo,
      carrierSigningPubKeyHex: Buffer.from(pubSchnorr(secret(37))).toString("hex"),
      walletSeedHex: Buffer.from(secret(payerKeyId)).toString("hex"),
      buyerKeyIndex: buyerIndex,
      ...(referralCode ? { referralCode } : {}),
      feeRateSatVb,
      statusView: view,
    });
    const revealPsbt = Transaction.fromPSBT(Buffer.from(draft.psbts[1], "base64"));
    for (let inputIndex = 0; inputIndex < revealPsbt.inputsLength; inputIndex++) {
      revealPsbt.updateInput(inputIndex, { sequence: 0xfffffffe }, true);
    }
    for (let inputIndex = 0; inputIndex < selections.length; inputIndex++) {
      const selection = selections[inputIndex];
      const listing = result.ledger.listings.get(selection.listingTxid);
      const lot = listing.lots.find((row) => row.lotIndex === selection.lotIndex);
      const anchorKeyId = anchorKeyIds.find(
        (candidate) => anchorScriptForKey(candidate) === lot.anchorScriptHex.toLowerCase(),
      );
      if (anchorKeyId === undefined) throw new Error("BUY selection has no matching seller anchor key");
      const sellerOutput = draft.outputs.find((row) => row.role === "seller" && row.lot === inputIndex);
      if (!sellerOutput) throw new Error("BUY builder omitted seller output for an anchor input");
      const presign = buildAnchorPresignPsbt(
        {
          txid: lot.anchorOutpoint.txid,
          index: lot.anchorOutpoint.vout,
          witnessUtxo: {
            scriptHex: lot.anchorScriptHex,
            amountSats: String(config.market.anchor_refund_sats_per_share),
          },
          tapInternalKey: pubSchnorr(secret(anchorKeyId)),
          sighashType: SigHash.SINGLE_ANYONECANPAY,
          sequence: 0xfffffffe,
          estimatedWitnessBytes: 67,
        },
        {
          scriptHex: sellerOutput.scriptHex,
          amountSats: String(sellerOutput.amountSats),
        },
      );
      const signedPresign = Transaction.fromPSBT(Buffer.from(presign.psbt, "base64"));
      signedPresign.sign(secret(anchorKeyId), [SigHash.SINGLE_ANYONECANPAY]);
      const signedAnchor = signedPresign.getInput(0);
      const originalInput = revealPsbt.getInput(inputIndex);
      revealPsbt.updateInput(
        inputIndex,
        {
          ...originalInput,
          tapKeySig: Uint8Array.from(signedAnchor.tapKeySig),
          sighashType: SigHash.SINGLE_ANYONECANPAY,
          sequence: 0xfffffffe,
        },
        true,
      );
    }
    const signedReveal = Buffer.from(revealPsbt.toPSBT()).toString("base64");
    draft.psbts = [draft.psbts[0], signedReveal];
    draft.psbt = signedReveal;
    return { draft, payerKeyId, referralCode: referralCode ?? null };
  }

  async function ensureFundingCoins(wallet, count, keyId) {
    let coins;
    try {
      coins = await fundingCoins(wallet.scriptHex, count);
    } catch (error) {
      if (!String(error.message).includes("need " + count + " confirmed funding UTXOs")) throw error;
      for (let attempt = 0; attempt < 8; attempt++) {
        // Core runs with -walletbroadcast=0: relay the wallet's payment before mining it.
        const fundingTxid = await rpc("sendtoaddress", [wallet.address, 10], "z1-mini");
        const fundingTransaction = await rpc("gettransaction", [fundingTxid], "z1-mini");
        await rpc("sendrawtransaction", [fundingTransaction.hex]);
        await support.mine(1);
        try {
          coins = await fundingCoins(wallet.scriptHex, count);
          break;
        } catch (retryError) {
          if (!String(retryError.message).includes("need " + count + " confirmed funding UTXOs")) throw retryError;
        }
      }
    }
    if (!coins) throw new Error("unable to replenish " + count + " funding UTXOs for key " + keyId);
    return coins;
  }

  function signBuiltDraft(draft, keyIds) {
    return support.signPair(draft, keyIds);
  }

  async function signBroadcastAndConfirmBuys(buyRows, label, sameBlock) {
    const signedRows = buyRows.map((row) => ({
      ...row,
      signed: signBuiltDraft(row.draft, [row.payerKeyId]),
    }));
    const submittedRows = [];

    if (sameBlock) {
      for (const [index, row] of signedRows.entries()) {
        const commitTxid = await rpc("sendrawtransaction", [row.signed[0].rawTransactionHex]);
        submittedRows.push({ row, commitTxid, label: `${label} ${index + 1}` });
      }
      for (const submitted of submittedRows) {
        const revealHex = submitted.row.signed[1].rawTransactionHex;
        const mempoolResult = (await rpc("testmempoolaccept", [[revealHex]]))[0];
        if (!mempoolResult.allowed) {
          throw new Error(`${submitted.label} reveal rejected by Core: ${JSON.stringify(mempoolResult)}`);
        }
        submitted.txid = await rpc("sendrawtransaction", [revealHex]);
      }
      await support.mine(1);
    } else {
      for (const [index, row] of signedRows.entries()) {
        const commitTxid = await rpc("sendrawtransaction", [row.signed[0].rawTransactionHex]);
        await support.mine(1);
        const revealHex = row.signed[1].rawTransactionHex;
        const mempoolResult = (await rpc("testmempoolaccept", [[revealHex]]))[0];
        if (!mempoolResult.allowed) {
          throw new Error(`${label} ${index + 1} reveal rejected by Core: ${JSON.stringify(mempoolResult)}`);
        }
        const txid = await rpc("sendrawtransaction", [revealHex]);
        await support.mine(1);
        submittedRows.push({ row, commitTxid, txid, label: `${label} ${index + 1}` });
      }
    }

    const after = await currentReplay();
    for (const submitted of submittedRows) {
      submitted.event = acceptedEvent(after.result, submitted.txid, "BUY");
      if (!submitted.event.accepted) {
        throw new Error(`${submitted.label} was rejected by replay: ${submitted.event.reason}`);
      }
    }
    return {
      after,
      transactions: submittedRows,
    };
  }

  async function buyLots(result, selections, payerKeyId, label) {
    const built = await buildBuyDraft(result, selections, payerKeyId);
    const draft = built.draft;
    const referralCode = built.referralCode;
    const confirmed = await signBroadcastAndConfirmBuys([{ draft, payerKeyId }], label, false);
    const [mined] = confirmed.transactions;
    const after = confirmed.after;
    const event = mined.event;
    const payoutOutputs = draft.outputs
      .filter((row) => row.role === "seller")
      .map((row) => ({
        scriptHex: row.scriptHex.toLowerCase(),
        amountSats: String(row.amountSats),
      }));
    const expectedOutputs = selections.map(({ listingTxid, lotIndex }) => {
      const lot = after.result.ledger.listings.get(listingTxid)?.lots.find((row) => row.lotIndex === lotIndex);
      const payout = draft.outputs.find(
        (row) =>
          row.role === "seller" &&
          row.lot ===
            selections.findIndex((selected) => selected.listingTxid === listingTxid && selected.lotIndex === lotIndex),
      );
      if (!lot || !payout || payout.scriptHex.toLowerCase() !== lot.anchorScriptHex.toLowerCase())
        throw new Error("BUY seller payout script did not match the selected listing anchor");
      return {
        listingTxid,
        lotIndex,
        scriptHex: payout.scriptHex.toLowerCase(),
        amountSats: String(payout.amountSats),
      };
    });
    return {
      txid: mined.txid,
      commitTxid: mined.commitTxid,
      height: event.height,
      grossSats: String(draft.grossSats),
      accepted: event.accepted,
      payerKeyId,
      referralCode: referralCode ?? null,
      sellerPayouts: expectedOutputs,
      referrerFeeSats: String(draft.referrerFeeSats),
      outputs: payoutOutputs,
      draft,
      replay: after,
    };
  }

  async function buyLotsBatch(result, selectionRows, payerKeyId, label) {
    const buyerWallet = await walletScript(payerKeyId);
    const requiredCoins = selectionRows.length * (payerKeyId === 19 ? 2 : 1);
    const buyerCoins = await ensureFundingCoins(buyerWallet, requiredCoins, payerKeyId);
    const ownerCoins =
      payerKeyId === 19 ? buyerCoins : await ensureFundingCoins(await walletScript(19), selectionRows.length * 2, 19);
    const drafts = [];
    for (const [index, selection] of selectionRows.entries()) {
      const fundingOverride = {
        buyerUtxos: payerKeyId === 19 ? [buyerCoins[index * 2]] : [buyerCoins[index], ownerCoins[index * 2]],
        carrierFundingUtxo: payerKeyId === 19 ? buyerCoins[index * 2 + 1] : ownerCoins[index * 2 + 1],
      };
      const built = await buildBuyDraft(result, [selection], payerKeyId, fundingOverride);
      drafts.push({ ...built, payerKeyId });
    }
    const confirmed = await signBroadcastAndConfirmBuys(drafts, label, true);
    return confirmed.transactions.map((item, index) => {
      const sellerOutput = item.row.draft.outputs.find((row) => row.role === "seller" && row.lot === 0);
      const selection = selectionRows[index];
      const lot = result.ledger.listings
        .get(selection.listingTxid)
        ?.lots.find((row) => row.lotIndex === selection.lotIndex);
      if (!sellerOutput || sellerOutput.scriptHex.toLowerCase() !== lot?.anchorScriptHex.toLowerCase()) {
        throw new Error("BUY seller payout script did not match the selected listing anchor");
      }
      return {
        txid: item.txid,
        commitTxid: item.commitTxid,
        height: item.event.height,
        grossSats: String(item.row.draft.grossSats),
        accepted: item.event.accepted,
        referrerFeeSats: String(item.row.draft.referrerFeeSats),
      };
    });
  }

  return {
    buildBuyDraft,
    ensureFundingCoins,
    signBuiltDraft,
    buyLots,
    buyLotsBatch,
  };
}
