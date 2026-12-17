import type { ZsatNetwork } from "./consensus-params.mjs";

/**
 * Directory of a circuit's verification key and proving files for one network, under the validator's build directory
 * unless `buildRoot` names another. For Node.js only: a website's build copies the files from there.
 */
export function proofFilesDir(
  circuit: "transfer2x2-referral" | "claim-owner" | "hold",
  network: ZsatNetwork,
  buildRoot?: string,
): string;
export function verificationKeyPathFor(
  circuit: "transfer2x2-referral" | "claim-owner" | "hold",
  network: ZsatNetwork,
): string;
