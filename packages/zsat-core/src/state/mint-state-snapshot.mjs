import { compareCodePoints } from "../encoding/canonical-order.mjs";
import { createHash } from "../encoding/hash.mjs";
import { hashState } from "./state-root.mjs";
import { ATOMIC_PER_SHARE } from "../params/consensus.mjs";
export const sha = (value) => createHash("sha256").update(value).digest("hex");
export const copyState = (state) => ({
  utxos: new Map([...state.utxos].map(([k, v]) => [k, { ...v }])),
  bindings: new Map(state.bindings),
  mintedShares: state.mintedShares,
  mintSoldAtomic: String(state.mintSoldAtomic ?? BigInt(state.mintedShares ?? 0) * ATOMIC_PER_SHARE),
  mintedAtomic: state.mintedAtomic.toString(),
  burnedAtomic: state.burnedAtomic.toString(),
  circulatingAtomic: state.circulatingAtomic.toString(),
  overpaymentSats: state.overpaymentSats,
  overpaymentLedger: state.overpaymentLedger.map((item) => ({ ...item })),
  pendingRefundShares: state.pendingRefundShares,
  commitments: [...state.commitments],
  pendingEntitlements: new Map([...state.pendingEntitlements].map(([k, v]) => [k, { ...v }])),
  pendingClaimAtomic: state.pendingClaimAtomic.toString(),
  startHeight: state.startHeight,
  closeHeight: state.closeHeight,
  soldOutHeight: state.soldOutHeight,
});

export function digest(state) {
  const compact = {
    bindings: [...state.bindings].sort(([a], [b]) => compareCodePoints(a, b)),
    mintedShares: state.mintedShares,
    mintSoldAtomic: String(state.mintSoldAtomic ?? BigInt(state.mintedShares ?? 0) * ATOMIC_PER_SHARE),
    mintedAtomic: state.mintedAtomic.toString(),
    burnedAtomic: state.burnedAtomic.toString(),
    circulatingAtomic: state.circulatingAtomic.toString(),
    overpaymentSats: state.overpaymentSats,
    pendingRefundShares: state.pendingRefundShares,
    overpaymentLedger: state.overpaymentLedger,
    noteCommitments: state.commitments,
    pendingEntitlements: [...state.pendingEntitlements].sort(([a], [b]) => compareCodePoints(a, b)),
    pendingClaimAtomic: state.pendingClaimAtomic.toString(),
    startHeight: state.startHeight,
    closeHeight: state.closeHeight,
    soldOutHeight: state.soldOutHeight,
  };
  return { state: compact, stateRoot: hashState(compact) };
}
