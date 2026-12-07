export const DEFAULT_MINT_STAGE_UNIT_PRICES: readonly number[];
export type MintPricingConfig = {
  /** Required explicit network parameter. */
  stage_shares: number;
  /** Required explicit network parameter. */
  max_shares: number;
  /** Optional for defaulting; supplied prices must match the core consensus schedule. */
  stage_unit_prices?: readonly number[];
};
export function unitPriceAtShare(soldShares: number, mintConfig: MintPricingConfig): number;
export function quoteMintPayment(shares: number, soldShares: number, mintConfig: MintPricingConfig): bigint;
export function allocateMintPayment(
  paymentSats: bigint | number | string,
  requestedAtomic: bigint | number | string,
  mintSoldAtomic: bigint | number | string,
  mintConfig: MintPricingConfig,
): Readonly<{ allocatedAtomic: bigint; chargedSats: bigint; overpaymentSats: bigint; mintSoldAtomic: bigint }>;
export function quoteMintAtomicPayment(
  requestedAtomic: bigint | number | string,
  mintSoldAtomic: bigint | number | string,
  mintConfig: MintPricingConfig,
): bigint;
export function quoteMintAtomicPaymentAtNextStage(
  requestedAtomic: bigint | number | string,
  mintSoldAtomic: bigint | number | string,
  mintConfig: MintPricingConfig,
): bigint;
export function getMintAtomicStageQuote(
  requestedAtomic: bigint | number | string,
  mintSoldAtomic: bigint | number | string,
  mintConfig: MintPricingConfig,
): Readonly<{ currentPaymentSats: bigint; nextStagePaymentSats: bigint; crossingAtomic: bigint }>;
export function affordableMintShares(
  paymentSats: bigint | number | string,
  requestedShares: number,
  soldShares: number,
  mintConfig: MintPricingConfig,
): number;
export function getMintStageView(
  soldShares: number,
  mintConfig: MintPricingConfig,
): Readonly<{
  stages: readonly Readonly<{
    stage: number;
    priceSatsPerZsat: number;
    priceSatsPerShare: number;
  }>[];
  currentStage: number;
  soldInCurrentStage: number;
  totalSold: number;
}>;
