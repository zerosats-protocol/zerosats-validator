import { payloadCarrierStatus } from "../encoding/payload-rejection.mjs";

/** Resolve a transaction input from the replay UTXO index, then from an explicitly supplied prevout. */
export function resolveRawPrevout(input, rawUtxos) {
  const txid = String(input?.txid ?? "").toLowerCase();
  const outpoint = `${txid}:${input?.vout}`;
  return rawUtxos?.get(outpoint) ?? input?.prevout ?? null;
}

/** Resolve MINT carrier prevouts from one extracted chain stream using the formal replay prevout lookup. */
export function resolveMintCarrierStatuses(blocks, mintTransactions) {
  const rawUtxos = new Map();
  const statuses = new Map();
  const mintRowsByPosition = new Map(
    mintTransactions.map((transaction) => [`${transaction.height}:${transaction.tx_index}`, transaction]),
  );
  for (const block of blocks) {
    for (const [txIndex, transaction] of block.transactions.entries()) {
      const mintRow = mintRowsByPosition.get(`${block.height}:${txIndex}`);
      const inputs = mintRow?.inputs ?? transaction.inputs ?? [];
      const resolvedInputs = inputs.map((input) => ({ prevout: resolveRawPrevout(input, rawUtxos) }));
      if (mintRow) {
        statuses.set(
          `${block.height}:${txIndex}`,
          payloadCarrierStatus({ carrierInputIndex: mintRow.carrier_input_index ?? null }, resolvedInputs),
        );
      }
      for (const input of inputs) {
        rawUtxos.delete(`${String(input.txid).toLowerCase()}:${input.vout}`);
      }
      for (const [vout, output] of (transaction.outputs ?? []).entries()) {
        rawUtxos.set(`${String(transaction.txid).toLowerCase()}:${vout}`, output);
      }
    }
  }
  return statuses;
}
