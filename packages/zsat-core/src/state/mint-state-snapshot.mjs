import { compareCodePoints } from "../encoding/canonical-order.mjs";
import { createHash } from "../encoding/hash.mjs";
import { hashState } from "./state-root.mjs";
// The sold position is kept in atomic units; a share count alone cannot be converted without the MINT referral mode,
// so only an empty sale may omit it.
function soldAtomicText(state) {
  if (state.mintSoldAtomic !== undefined && state.mintSoldAtomic !== null) return String(state.mintSoldAtomic);
  if (!state.mintedShares) return "0";
  throw new TypeError("mint state with sold shares must carry mintSoldAtomic");
}
export const sha = (value) => createHash("sha256").update(value).digest("hex");
export const copyState = (state) => ({
  utxos: new Map([...state.utxos].map(([k, v]) => [k, { ...v }])),
  bindings: new Map(state.bindings),
  mintedShares: state.mintedShares,
  mintSoldAtomic: soldAtomicText(state),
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
    mintSoldAtomic: soldAtomicText(state),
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
