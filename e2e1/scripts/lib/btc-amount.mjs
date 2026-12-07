// Bitcoin Core RPC amounts for regtest scripts: an exact decimal BTC string from integer sats, never a float.

/** `amountSats` (bigint) as a BTC string with eight decimals. */
export function btcFromSats(amountSats) {
  const wholeBtc = amountSats / 100_000_000n;
  const fractionalSats = String(amountSats % 100_000_000n).padStart(8, "0");
  return `${wholeBtc}.${fractionalSats}`;
}
