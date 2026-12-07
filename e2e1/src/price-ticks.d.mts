export const ATOMIC_PER_ZSAT: bigint;
export const ATOMIC_PER_SHARE: bigint;
export function decadeScale(price: number): number;
export function isTick(price: number): boolean;
export function nextTick(price: number): number;
export function prevTick(price: number): number | null;
export function tickDistance(a: number, b: number): number;
export function tickOrdinal(price: number): number;
export function lotAmountSats(unitPriceSats: number, valueAtomic: string | bigint): bigint;
