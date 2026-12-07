import {
  MAX_CLAIM_OWNERS,
  MAX_MINT_SHARES_PER_TX,
  MINT_STAGE_UNIT_PRICES_SATS_PER_ZSAT,
  MIN_MINT_SHARES_PER_TX,
  NETWORK_MINT_PARAMETERS,
} from "../../packages/zsat-core/src/params/consensus.mjs";
import { deriveM4MintPlan } from "./m4-mint-plan.mjs";

const DEFAULTS = Object.freeze({
  minters: 5,
  nodes: 3,
  operations: 50,
  totalSharesCap: 100,
  endBlocks: NETWORK_MINT_PARAMETERS.regtest.durationBlocks,
  marketOpenNodeGate: 3,
});

function seededRandom(seed) {
  let state = 2166136261;
  // consensus-math-allow: uses 32-bit hash mixing for deterministic test scheduling.
  for (const byte of new TextEncoder().encode(String(seed))) state = Math.imul(state ^ byte, 16777619) >>> 0;
  if (!state) state = 1;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x1_0000_0000;
  };
}

export function generateFreshChainSchedule({
  seed = "z1-mini-v1",
  minters = DEFAULTS.minters,
  nodes = DEFAULTS.nodes,
  operations = DEFAULTS.operations,
  params = {},
} = {}) {
  for (const [name, value] of Object.entries({ minters, nodes, operations }))
    if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`${name} must be a positive safe integer`);
  const smallParams = { ...DEFAULTS, ...params };
  if (params.totalSharesDivisor !== undefined) {
    if (!Number.isSafeInteger(params.totalSharesDivisor) || params.totalSharesDivisor < 1) {
      throw new RangeError("totalSharesDivisor must be a positive safe integer");
    }
    if (params.totalSharesCap !== undefined) {
      throw new TypeError("choose either totalSharesDivisor or totalSharesCap");
    }
    const fullRegtestSupply = NETWORK_MINT_PARAMETERS.regtest.totalShares;
    if (fullRegtestSupply % params.totalSharesDivisor !== 0) {
      throw new RangeError("totalSharesDivisor must divide the regtest MINT supply exactly");
    }
    smallParams.totalSharesCap = fullRegtestSupply / params.totalSharesDivisor;
  }
  for (const name of ["totalSharesCap", "endBlocks", "marketOpenNodeGate"])
    if (!Number.isSafeInteger(smallParams[name]) || smallParams[name] < 1)
      throw new RangeError(`${name} must be a positive safe integer`);
  const rng = seededRandom(seed),
    actions = [];
  const mintParameters = Object.freeze({
    totalShares: NETWORK_MINT_PARAMETERS.regtest.totalShares,
    stageShares: NETWORK_MINT_PARAMETERS.regtest.stageShares,
    stageUnitPricesSatsPerZsat: [...MINT_STAGE_UNIT_PRICES_SATS_PER_ZSAT],
    maxSharesPerTransaction: MAX_MINT_SHARES_PER_TX,
    totalSharesCap: smallParams.totalSharesCap,
  });
  const mintPlan =
    params.totalSharesDivisor === undefined
      ? null
      : deriveM4MintPlan({
          totalSharesCap: smallParams.totalSharesCap,
          nodes,
          minters,
          stageShares: NETWORK_MINT_PARAMETERS.regtest.stageShares,
          maxSharesPerTransaction: MAX_MINT_SHARES_PER_TX,
        });
  for (let i = 0; i < minters; i++)
    actions.push({
      type: "MINT",
      minter: `minter-${i}`,
      shares: mintPlan?.minterSeedShares[i] ?? MIN_MINT_SHARES_PER_TX,
      referral: i > 0 && i % 2 === 0 ? `minter-${i - 1}` : null,
      oversellCandidate: i === minters - 1,
    });
  actions.push({ type: "MINT_CLOSE", reason: "sellout-or-end-height" });
  actions.push({
    type: "CLAIM",
    records: 50,
    ownerCount: Math.min(MAX_CLAIM_OWNERS, minters),
    bulk: true,
  });
  for (let i = 0; i < nodes; i++)
    actions.push({
      type: "STAKE",
      node: `node-${i}`,
      minter: `minter-${i % minters}`,
    });
  actions.push({
    type: "MARKET_OPEN",
    minimumNodes: smallParams.marketOpenNodeGate,
  });

  const kinds = ["LIST", "LIST_SPLIT", "LIST_LOW_PRICE_BURN", "BUY_MULTI_SELLER", "CANCEL_BATCH", "TRANSFER_PRIVATE"];
  const listingIds = [];
  for (let i = 0; i < operations; i++) {
    // consensus-math-allow: selects a synthetic action by deterministic test RNG.
    const kind = kinds[Math.floor(rng() * kinds.length)];
    // consensus-math-allow: selects a synthetic actor by deterministic test RNG.
    const seller = `minter-${Math.floor(rng() * minters)}`;
    const row = { type: kind, operation: i, actor: seller };
    if (kind.startsWith("LIST")) {
      row.listingId = `listing-${i}`;
      row.lots = kind === "LIST_SPLIT" ? 3 : 1;
      row.priceMode = kind === "LIST_LOW_PRICE_BURN" ? "below-current" : "current-or-higher";
      listingIds.push(row.listingId);
    }
    // consensus-math-allow: caps synthetic test listings by array length.
    if (kind === "BUY_MULTI_SELLER") row.listings = listingIds.slice(-Math.min(3, listingIds.length));
    if (kind === "CANCEL_BATCH") row.lotIndexes = [0];
    // consensus-math-allow: selects a synthetic recipient by deterministic test RNG.
    if (kind === "TRANSFER_PRIVATE") row.recipient = `minter-${Math.floor(rng() * minters)}`;
    actions.push(row);
    // consensus-math-allow: schedules test reorg checkpoints by operation index.
    if (i === Math.floor(operations / 3) || i === Math.floor((operations * 2) / 3))
      actions.push({
        type: "REORG",
        depth: i % 2 ? 10 : 9,
        replayActiveBranch: true,
      });
  }
  return {
    seed: String(seed),
    scale: { minters, nodes, operations },
    regtestParameters: {
      ...smallParams,
      minters,
      nodes,
      operations,
      mintTotalShares: mintParameters.totalShares,
      mintDurationBlocks: NETWORK_MINT_PARAMETERS.regtest.durationBlocks,
      mintStageShares: mintParameters.stageShares,
      mintStageUnitPricesSatsPerZsat: mintParameters.stageUnitPricesSatsPerZsat,
      maxMintSharesPerTransaction: mintParameters.maxSharesPerTransaction,
      ...(params.totalSharesDivisor === undefined ? {} : { totalSharesDivisor: params.totalSharesDivisor }),
    },
    ...(mintPlan === null ? {} : { mintPlan }),
    actions,
    actionCount: actions.length,
    operationCount: operations,
  };
}

export { DEFAULTS as FRESH_CHAIN_DEFAULTS };
