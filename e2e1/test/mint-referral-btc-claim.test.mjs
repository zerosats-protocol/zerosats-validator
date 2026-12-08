// Registration-only CLAIM during the MINT window ("btc-10pct", DESIGN-MINT-REFERRAL-BTC-20261207.md section 0;
// M-7: a qualified referrer only, never a protocol script).
import test from "node:test";
import assert from "node:assert/strict";
import { processClaimTransaction } from "../../packages/zsat-core/src/state/market-replay-claim.mjs";
import { createMarketLedger } from "../../packages/zsat-core/src/state/market-ledger.mjs";
import { protocolScriptSet } from "../../packages/zsat-core/src/rules/protocol-destinations.mjs";
import { BTC, REFERRER_NOW } from "./helpers/mint-referral-btc-fixture.mjs";

async function registerDuringMint({ mode = BTC, referrer, height = 5, mintStartHeight = 1, script = REFERRER_NOW }) {
  const config = {
    protocol: { asset_id: 0, network: "regtest" },
    mint: { claim_rho_domain: "6508617716810206808", ...(mode ? { referral_mode: mode } : {}) },
  };
  const ledger = createMarketLedger();
  ledger.mintStartHeight = mintStartHeight;
  ledger.mintCloseHeight = 1_000;
  ledger.circulatingAtomic = 0n;
  ledger.shieldedPoolAtomic = 0n;
  if (referrer) ledger.referrers.set("42", referrer);
  const events = [];
  await processClaimTransaction({
    tx: { txid: "a1".repeat(32), outputs: [{}] },
    payload: {
      type: "CLAIM",
      version: 3,
      records: [],
      proofs: [{ ownerId: "42", proof: "fixture-proof" }],
      ticket: { ownerPk: "123", buyerKeyIndex: "0" },
      fees: { feeSats: 0, feeOutputIndex: 0 },
      referrerPayoutScriptHex: script,
      payoutSeq: "0",
    },
    block: { height },
    txIndex: 0,
    config,
    ledger,
    nodeLedger: { stakes: new Map() },
    verifyClaimOwnerProof: async () => true,
    claimAware: true,
    actualFeeSats: 0n,
    events,
  });
  return { event: events[0], ledger };
}

const eligible = () => ({
  eligible: true,
  qualification: { type: "MINT", txid: "cc".repeat(32), shares: 1, payerBindingKey: null },
  payoutScriptHex: null,
});

test("btc-10pct opens registration-only CLAIM at the mint start, for qualified referrers only", async () => {
  const accepted = await registerDuringMint({ referrer: eligible() });
  assert.equal(accepted.event.accepted, true, accepted.event.reason);
  assert.equal(accepted.ledger.referrers.get("42").payoutScriptHex, REFERRER_NOW);
  assert.equal(accepted.ledger.referrers.get("42").registrationHeight, 5);

  const unqualified = await registerDuringMint({ referrer: undefined });
  assert.equal(unqualified.event.accepted, false);
  assert.match(unqualified.event.reason, /qualified referrer/);
  const notEligible = await registerDuringMint({ referrer: { ...eligible(), eligible: false } });
  assert.match(notEligible.event.reason, /qualified referrer/);

  for (const script of protocolScriptSet("regtest")) {
    const protocol = await registerDuringMint({ referrer: eligible(), script });
    assert.equal(protocol.event.accepted, false, script);
    // P2A is not a payout script type at all and is refused before the protocol-script check.
    assert.match(protocol.event.reason, /protocol script|payout script is invalid/);
  }

  const beforeStart = await registerDuringMint({ referrer: eligible(), height: 5, mintStartHeight: 6 });
  assert.equal(beforeStart.event.accepted, false);
  const notStarted = await registerDuringMint({ referrer: eligible(), mintStartHeight: null });
  assert.equal(notStarted.event.accepted, false);
});

test("the original rule still opens registration-only CLAIM only at the mint close", async () => {
  const legacy = await registerDuringMint({ mode: null, referrer: eligible() });
  assert.equal(legacy.event.accepted, false);
  assert.match(legacy.event.reason, /mint close height 1000/);
});
