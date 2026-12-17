import {
  replayMarketBlocks as replayFormal,
  applyMarketBlock as applyFormalBlock,
  rollbackMarketBlocks as rollbackFormalBlocks,
} from "../../src/market-chain-replay.mjs";
import * as formalChainState from "../../../packages/zsat-core/src/state/market-chain-state.mjs";
import * as testMarketReplay from "../../../packages/zsat-core/src/testing/market-replay.mjs";
import * as testChainState from "../../../packages/zsat-core/src/testing/market-chain-state.mjs";
import * as testMarketBlocks from "../../../packages/zsat-core/src/testing/market-blocks.mjs";
import * as consensusParams from "../../../packages/zsat-core/src/params/consensus.mjs";
import * as testConfigurationModule from "../../../packages/zsat-core/src/testing/test-configuration.mjs";
import configDefaults from "../../config.json" with { type: "json" };
import { withSyntheticPayloadCarriers } from "./payload-carrier-fixture.mjs";

const { createMarketChainState: createFormalChainState } = formalChainState;
const { replayMarketBlocksWithTestConfiguration } = testMarketReplay;
const { createMarketChainStateForTesting: createTestingChainState } = testChainState;
const { rollbackMarketBlocksForTesting: rollbackTestingBlocks } = testMarketBlocks;
const { MARKET_UNDO_WINDOW_BLOCKS } = consensusParams;
const { createValidatedTestConfiguration } = testConfigurationModule;

export function replayMarketBlocks(options) {
  return replayFormal({ ...options, blocks: withSyntheticPayloadCarriers(options.blocks ?? []) });
}
export const createMarketChainState = createFormalChainState;
export const applyMarketBlock = applyFormalBlock;
export const rollbackMarketBlocks = rollbackFormalBlocks;

// Testing replays run on config.json's regtest values overlaid with the test's own sections. The market-open gate is
// off unless a test passes marketGateEnabled: true, because most market tests start from an empty node set.
function prepareTestingOptions({
  marketGateEnabled = false,
  ruleVersions = undefined,
  launchPhase = undefined,
  ...options
}) {
  const config = structuredClone(configDefaults);
  for (const section of ["protocol", "mint", "market", "nodes", "referral"]) {
    if (options?.config?.[section]) config[section] = { ...config[section], ...options.config[section] };
  }
  config.protocol.network = options?.config?.protocol?.network ?? "regtest";
  const testConfiguration = createValidatedTestConfiguration(config, { marketGateEnabled, ruleVersions, launchPhase });
  return { options, config, testConfiguration };
}

export function replayMarketBlocksForTesting(testOptions) {
  const { options, config, testConfiguration } = prepareTestingOptions(testOptions);
  return replayMarketBlocksWithTestConfiguration(
    { ...options, config, blocks: withSyntheticPayloadCarriers(options.blocks ?? []) },
    testConfiguration,
  );
}

export function createMarketChainStateForTesting(testOptions) {
  const { options, config, testConfiguration } = prepareTestingOptions(testOptions);
  return createTestingChainState(
    { ...options, config, blocks: withSyntheticPayloadCarriers(options.blocks ?? []) },
    testConfiguration,
  );
}

export function applyMarketBlockForTesting({ block, ...testOptions }) {
  const { options, config, testConfiguration } = prepareTestingOptions(testOptions);
  return replayMarketBlocksWithTestConfiguration(
    { ...options, config, blocks: withSyntheticPayloadCarriers([block]) },
    testConfiguration,
  );
}

export function rollbackMarketBlocksForTesting(testOptions) {
  const { options, config, testConfiguration } = prepareTestingOptions(testOptions);
  return rollbackTestingBlocks(
    { ...options, config },
    testConfiguration,
    options.marketUndoWindowBlocks ?? MARKET_UNDO_WINDOW_BLOCKS,
  );
}
