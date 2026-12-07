type FeePreviewOperation = "MINT" | "CLAIM" | "LIST" | "BUY" | "TRANSFER" | "VOUCHER_BUY";
/** Fee preview without building a transaction; protocol values come from the wallet network, never the status view. */
export function previewFees(params: {
  readonly operation: FeePreviewOperation;
  readonly feeRateSatVb: number;
  readonly estimatedVsize: number;
  readonly statusView?: unknown;
  readonly lots?: ReadonlyArray<{ readonly valueAtomic: string | bigint; readonly unitPriceSats: number }>;
  readonly payerScriptHex?: string;
  readonly buyerPk?: string;
  readonly referralCode?: string;
  readonly requestedShares?: number;
  readonly voucherCount?: number;
  readonly privacyMode?: "semi_private" | "full_private";
  readonly availableCredits?: number;
  /** The node's /relay/quote answer for a full-private TRANSFER or LIST; without it the voucher count is an estimate. */
  readonly relayQuote?: Record<string, unknown> | null;
}): {
  readonly operation: FeePreviewOperation;
  readonly networkFeeSats: number;
  /** Full-private TRANSFER and LIST: vouchers charged, the same formula as the node's quote. */
  readonly requiredVouchers?: number;
  /** True when no relayQuote was given: requiredVouchers is computed from estimatedVsize and feeRateSatVb. */
  readonly requiredVouchersEstimated?: boolean;
  /** True when the build will still need a relay quote. */
  readonly relayQuoteRequired?: boolean;
  /** Full-private LIST: anchor sats the node pays (330 per lot), covered by the vouchers. */
  readonly nodeFundedAnchorSats?: number;
  readonly nodeFeeSats?: number;
  readonly downgraded?: false;
  readonly [field: string]: unknown;
};
