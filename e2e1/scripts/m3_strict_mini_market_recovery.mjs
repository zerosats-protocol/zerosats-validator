import { NODE_FEE_BPS, REFERRER_FEE_BPS } from "../../packages/zsat-core/src/params/consensus.mjs";
import { splitLotGross } from "../../packages/zsat-core/src/rules/market-policy.mjs";

export function satsFromBtc(value) {
  const [whole, fraction = ""] = String(value).split(".");
  return (BigInt(whole) * 100000000n + BigInt((fraction + "00000000").slice(0, 8))).toString();
}

export function stateWithoutHeightFields(value, key = "") {
  if (/height|history|stateRoots|priceEvents|digestConsensusByHeight|currentPrice|roundSales|rawUtxos/i.test(key)) {
    return undefined;
  }
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Uint8Array) return Buffer.from(value).toString("hex");
  if (value instanceof Map) {
    return [...value.entries()]
      .sort(([left], [right]) => String(left).localeCompare(String(right)))
      .map(([mapKey, mapValue]) => [String(mapKey), stateWithoutHeightFields(mapValue)]);
  }
  if (value instanceof Set) return [...value].map((item) => stateWithoutHeightFields(item)).sort();
  if (Array.isArray(value)) return value.map((item) => stateWithoutHeightFields(item));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .flatMap((property) => {
        const normalized = stateWithoutHeightFields(value[property], property);
        return normalized === undefined ? [] : [[property, normalized]];
      }),
  );
}

export function differingStatePaths(left, right, path = "$", output = []) {
  if (output.length >= 30 || Object.is(left, right)) return output;
  if (
    !left ||
    !right ||
    typeof left !== "object" ||
    typeof right !== "object" ||
    Array.isArray(left) !== Array.isArray(right)
  ) {
    output.push(path);
    return output;
  }
  const keys = [...new Set([...Object.keys(left), ...Object.keys(right)])].sort();
  for (const key of keys) {
    if (!(key in left) || !(key in right)) output.push(`${path}.${key}`);
    else differingStatePaths(left[key], right[key], `${path}.${key}`, output);
    if (output.length >= 30) break;
  }
  return output;
}

export function createMarketRecovery({
  rpc,
  secret,
  pubSchnorr,
  config,
  buildAnchorPresignPsbt,
  anchorInputs,
  SigHash,
  Transaction,
}) {
  async function recoverAcceptedBuy(result, listingTxid, lotIndex) {
    const event = result.events.find(
      (row) => row.type === "BUY" && row.accepted && row.listingId === listingTxid && row.lotIndex === lotIndex,
    );
    if (!event) return null;
    const listing = result.ledger.listings.get(listingTxid);
    const lot = listing.lots.find((row) => row.lotIndex === lotIndex);
    const raw = await rpc("getrawtransaction", [event.txid, true]);
    const sellerOutput = raw.vout.find(
      (row) =>
        row.scriptPubKey.hex.toLowerCase() === lot.anchorScriptHex.toLowerCase() &&
        BigInt(satsFromBtc(row.value)) > 1000n,
    );
    if (!sellerOutput) throw new Error("recovered BUY has no matching seller payout output");
    return {
      txid: event.txid,
      height: event.height,
      grossSats: String(lot.priceSats),
      accepted: true,
      recoveredFromReplay: true,
      sellerPayouts: [
        {
          listingTxid,
          lotIndex,
          scriptHex: lot.anchorScriptHex,
          amountSats: satsFromBtc(sellerOutput.value),
        },
      ],
      referrerFeeSats: "0",
    };
  }

  async function recoverBuyBySelections(result, selections, referrerScriptHex = null) {
    const matching = selections.map(({ listingTxid, lotIndex }) =>
      result.events.find(
        (event) =>
          event.type === "BUY" && event.accepted && event.listingId === listingTxid && event.lotIndex === lotIndex,
      ),
    );
    if (matching.some((event) => !event)) return null;
    const txid = matching[0].txid;
    if (matching.some((event) => event.txid !== txid)) return null;
    const raw = await rpc("getrawtransaction", [txid, true]);
    const sellerPayouts = selections.map(({ listingTxid, lotIndex }, index) => {
      const listing = result.ledger.listings.get(listingTxid);
      const lot = listing.lots.find((row) => row.lotIndex === lotIndex);
      const output = raw.vout[index];
      if (output.scriptPubKey.hex.toLowerCase() !== lot.anchorScriptHex.toLowerCase()) {
        throw new Error("recovered BUY seller output script differs from its listing anchor");
      }
      return {
        listingTxid,
        lotIndex,
        scriptHex: lot.anchorScriptHex,
        amountSats: satsFromBtc(output.value),
      };
    });
    const grossSats = selections.reduce(
      (sum, { listingTxid, lotIndex }) =>
        sum + BigInt(result.ledger.listings.get(listingTxid).lots.find((row) => row.lotIndex === lotIndex).priceSats),
      0n,
    );
    const referrerOutput = referrerScriptHex
      ? raw.vout.find((output) => output.scriptPubKey.hex.toLowerCase() === referrerScriptHex.toLowerCase())
      : null;
    return {
      txid,
      height: matching[0].height,
      grossSats: grossSats.toString(),
      accepted: true,
      recoveredFromReplay: true,
      sellerPayouts,
      referrerFeeSats: referrerOutput ? satsFromBtc(referrerOutput.value) : "0",
    };
  }

  function recoverAnchorInput(listing, event, anchorKeyId) {
    const anchorSecret = secret(anchorKeyId);
    const anchorPubkey = Buffer.from(pubSchnorr(anchorSecret));
    for (const lot of listing.lots) {
      const { sellerSats: sellerAmount } = splitLotGross(lot.priceSats, {
        referrerFeeBps: REFERRER_FEE_BPS,
        nodeFeeBps: NODE_FEE_BPS,
      });
      const draft = buildAnchorPresignPsbt(
        {
          txid: event.txid,
          index: lot.lotIndex,
          witnessUtxo: {
            scriptHex: lot.anchorScriptHex,
            amountSats: String(config.market.anchor_refund_sats_per_share),
          },
          tapInternalKey: anchorPubkey,
          sighashType: SigHash.SINGLE_ANYONECANPAY,
          estimatedWitnessBytes: 67,
        },
        { scriptHex: lot.anchorScriptHex, amountSats: sellerAmount.toString() },
      );
      const psbt = Transaction.fromPSBT(Buffer.from(draft.psbt, "base64"));
      psbt.sign(anchorSecret, [SigHash.SINGLE_ANYONECANPAY]);
      const input = psbt.getInput(0);
      anchorInputs.set(event.txid + ":" + lot.lotIndex, {
        tapKeySig: Uint8Array.from(input.tapKeySig),
        tapInternalKey: Uint8Array.from(input.tapInternalKey),
        sighashType: SigHash.SINGLE_ANYONECANPAY,
        witnessUtxo: {
          scriptHex: lot.anchorScriptHex,
          amountSats: String(config.market.anchor_refund_sats_per_share),
        },
        estimatedWitnessBytes: 67,
      });
    }
    return anchorSecret;
  }

  return { recoverAcceptedBuy, recoverBuyBySelections, recoverAnchorInput };
}
