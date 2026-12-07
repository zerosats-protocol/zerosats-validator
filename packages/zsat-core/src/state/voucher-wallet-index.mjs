import { captureMarketUndoMap } from "./market-undo.mjs";
import { protocolDestinations } from "../rules/protocol-destinations.mjs";

// M5 R2 voucher-wallet output index (logs/m5-reserved-fields-spec.md §6 R2; ENCODING.md "Voucher-wallet output
// index"). From replay start every unspent output paying the network's voucher cold-wallet or hot-wallet script is
// kept by outpoint as { sats, scriptHex, height }. Like the origin index it rolls back through block undo and is not
// part of the state root. The future PAYOUT_RECORD check asks it whether every input comes from a voucher wallet.
const UNDO_MAP_NAME = "voucherWalletOutpoints";

// The cold and hot voucher-wallet scripts of a network; a script the network has not fixed yet is left out.
export function voucherWalletScripts(network) {
  const destinations = protocolDestinations(network);
  const scripts = [destinations.voucherPayoutScriptHex, destinations.voucherHotPayoutScriptHex];
  return Object.freeze(scripts.filter((scriptHex) => scriptHex !== null));
}

export function ensureVoucherWalletIndex(ledger) {
  ledger.voucherWalletOutpoints ??= new Map();
}

function captureUndo(ledger, outputOutpoint) {
  captureMarketUndoMap(
    ledger,
    ledger.voucherWalletOutpoints,
    outputOutpoint,
    `voucher-wallet-outpoint:${outputOutpoint}`,
    UNDO_MAP_NAME,
  );
}

export function trackVoucherWalletOutput(ledger, walletScripts, outputOutpoint, output, height) {
  if (typeof output?.scriptHex !== "string") return;
  const scriptHex = output.scriptHex.toLowerCase();
  if (!walletScripts.includes(scriptHex)) return;
  captureUndo(ledger, outputOutpoint);
  ledger.voucherWalletOutpoints.set(outputOutpoint, { sats: String(BigInt(output.sats)), scriptHex, height });
}

export function spendVoucherWalletOutput(ledger, inputOutpoint) {
  if (!ledger.voucherWalletOutpoints.has(inputOutpoint)) return;
  captureUndo(ledger, inputOutpoint);
  ledger.voucherWalletOutpoints.delete(inputOutpoint);
}

// Pure query: true only for an unspent outpoint ("txid:vout", lowercase txid) paid to a voucher wallet.
export function isVoucherWalletOutpoint(ledger, outpoint) {
  if (typeof outpoint !== "string") return false;
  return ledger?.voucherWalletOutpoints instanceof Map && ledger.voucherWalletOutpoints.has(outpoint);
}
