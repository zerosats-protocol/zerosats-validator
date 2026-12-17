import { assertMainnetLaunchParameters } from "../../packages/zsat-core/src/params/mainnet-launch-guard.mjs";
import {
  assertAssetIdMatchesConsensus,
  assertMintRhoDomainsMatchConsensus,
} from "../../packages/zsat-core/src/params/market-config.mjs";

export const SIGNET_TEST_OWNER_WARNING =
  "zerosats node: signet no-referrer ZSAT owner uses a public test key; internal testing only";

/** Validate network-critical parameters before a node starts RPC or replay work. */
export function validateNodeStartupConfiguration(
  config,
  { writeWarning = (message) => process.stderr.write(`${message}\n`) } = {},
) {
  assertMainnetLaunchParameters(config);
  assertAssetIdMatchesConsensus(config, { strict: true });
  assertMintRhoDomainsMatchConsensus(config?.mint, { strict: true });
  if (config?.protocol?.network === "signet") writeWarning(SIGNET_TEST_OWNER_WARNING);
  return true;
}
