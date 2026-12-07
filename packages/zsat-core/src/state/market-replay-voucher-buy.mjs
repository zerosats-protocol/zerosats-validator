import { ENVELOPE_TYPES, parseEnvelope } from "../encoding/envelope.mjs";
import { computeNoteCommitment } from "../rules/note-commitment.mjs";
import { deriveVoucherBuyRho } from "../rules/voucher-buy.mjs";
import { protocolDestinations } from "../rules/protocol-destinations.mjs";
import { isMintClosedAtHeight } from "../rules/mint-height.mjs";
import { poseidonHash } from "../rules/note-primitives.mjs";
import { appendNoteCommitments } from "./note-tree-state.mjs";
import { rememberNoteRoot, payloadHbodyMatches } from "./market-state.mjs";
import { MAX_VOUCHERS_PER_BUY, VOUCHER_PRICE_SATS } from "../params/consensus.mjs";

export async function processVoucherBuyTransaction(context) {
  const { tx, payload, block, txIndex, config, ledger, events } = context;
  if (payload?.type !== "VOUCHER_BUY") return false;
  const reject = (reason) => {
    events.push({ type: "VOUCHER_BUY", txid: tx.txid, height: block.height, txIndex, accepted: false, reason });
    return true;
  };
  if (payload.invalidReason) return reject(payload.invalidReason);
  if (!Number.isInteger(payload.count) || payload.count < 1 || payload.count > MAX_VOUCHERS_PER_BUY) {
    return reject(`VOUCHER_BUY count is outside 1..${MAX_VOUCHERS_PER_BUY}`);
  }
  const closeHeight = ledger.mintCloseHeight;
  if (!isMintClosedAtHeight(block.height, closeHeight) || block.height === closeHeight) {
    return reject("VOUCHER_BUY is before mint close");
  }
  const requiredSats = BigInt(payload.count) * VOUCHER_PRICE_SATS;
  let destinations;
  try {
    destinations = protocolDestinations(config?.protocol?.network);
  } catch (error) {
    if (error instanceof TypeError) return reject("VOUCHER_BUY payout scripts are not configured for this network");
    throw error;
  }
  const coldScript = destinations.voucherPayoutScriptHex;
  const hotScript = destinations.voucherHotPayoutScriptHex;
  const paymentOutputIndex = payload.paymentOutputIndex;
  const paymentOutput = tx.outputs?.[paymentOutputIndex];
  const paymentScript = paymentOutput?.scriptHex?.toLowerCase?.();
  if (!coldScript || !hotScript) return reject("VOUCHER_BUY payout scripts are not set for this network");
  if (!paymentOutput) return reject("VOUCHER_BUY paymentOutputIndex names no output");
  if (![coldScript, hotScript].includes(paymentScript))
    return reject("VOUCHER_BUY payment output is not a voucher payout");
  if (BigInt(paymentOutput.sats) < requiredSats)
    return reject("VOUCHER_BUY payment output is below the required amount");
  const payout = paymentOutput;
  const envelope = parseEnvelope(payload.envelope);
  if (envelope.kind !== "active" || envelope.type !== ENVELOPE_TYPES.VOUCHER_BUY || envelope.assetId !== 0) {
    return reject("VOUCHER_BUY envelope is invalid");
  }
  if (!payloadHbodyMatches(payload, tx.outputs ?? [])) return reject("VOUCHER_BUY hbody does not match transaction");
  const rho = await deriveVoucherBuyRho(tx.txid, 0);
  const note = { assetId: config.protocol.asset_id, value: "0", credits: String(payload.count), rho, s: "0" };
  const commitment = await computeNoteCommitment(note, payload.buyerPk, poseidonHash);
  await appendNoteCommitments(ledger, [commitment]);
  rememberNoteRoot(ledger, block.height);
  events.push({
    type: "VOUCHER_BUY",
    txid: tx.txid,
    height: block.height,
    txIndex,
    accepted: true,
    count: payload.count,
    paidSats: BigInt(payout.sats).toString(),
    buyerNoteCommitment: commitment,
  });
  return true;
}
