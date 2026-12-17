// The conditions of rule version 4 one by one (helpers/mainnet-rule-vectors.mjs). The fixture is fixed, like the other
// mainnet chains: a later release must replay it to the same root in every block.
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";

const run = promisify(execFile);
const REGISTER = `data:text/javascript,${encodeURIComponent(
  `import { register } from "node:module"; register(${JSON.stringify(
    new URL("./helpers/filled-mainnet-loader.mjs", import.meta.url).href,
  )});`,
)}`;

const CLAIM_SEQUENCE = "CLAIM payoutSeq does not match the current referrer sequence";
const CLAIM_FEE = "CLAIM declared fee does not match raw transaction fee";
const CLAIM_TOO_SOON = "CLAIM changes the referrer payout script within 144 blocks of the last change";
const SCRIPT_FORM = "invalid ZSAT payload: CLAIM referrer payout script must be standard-length hex";
const MARKER = "P2A marker must be exactly once at output index 0 with configured value";
const VOUCHER_AMOUNT = "voucher pool payment must cover exactly five vouchers";
const VOUCHER_ONCE = "voucher payout wallet output must appear exactly once";
const SHARES = "share count must be an integer within the configured mint cap";
const TREASURY = "treasury output does not match the declared mint payment";
const MISMATCH = "PAYOUT_OUTPUT_MISMATCH";

// A refused transaction: its reason.
const REFUSED = {
  registerWithoutWholeShare:
    "CLAIM referrer payout registration needs a qualified referrer (a MINT of at least one share)",
  claimSequenceUsed: CLAIM_SEQUENCE,
  claimSequenceAhead: CLAIM_SEQUENCE,
  claimFeeTooLow: CLAIM_FEE,
  claimFeeTooHigh: CLAIM_FEE,
  claimFeeOutputMissing: "CLAIM fee output index is invalid",
  claimProofOfOtherStatement: /^CLAIM owner proof is invalid for /,
  registerWitnessVersion2: SCRIPT_FORM,
  registerShortVersion1: SCRIPT_FORM,
  hbodyMismatch: "mint hbody does not match raw transaction outputs and note ciphertext",
  markerValue: MARKER,
  markerTwice: MARKER,
  markerMissing: MARKER,
  markerNotFirst: MARKER,
  voucherOutputLow: VOUCHER_AMOUNT,
  voucherOutputHigh: VOUCHER_AMOUNT,
  voucherDeclaredLow: "declared voucher payment is incorrect",
  voucherBothLow: VOUCHER_AMOUNT,
  voucherTwice: VOUCHER_ONCE,
  voucherPlusOtherAmount: VOUCHER_ONCE,
  voucherMissing: VOUCHER_ONCE,
  requestsNone: SHARES,
  requestsTooMany: SHARES,
  otherAsset: "mint uses unsupported asset id",
  treasuryShort: TREASURY,
  treasuryOver: TREASURY,
  treasuryShortOfPart: TREASURY,
  treasuryOverPart: TREASURY,
  treasuryTwice: "treasury output must appear exactly once",
  treasuryPlusOtherAmount: "treasury output must appear exactly once",
  treasuryMissing: "declared mint payment does not match treasury output",
  partBelowMinimum: TREASURY,
  changeTooSoon: CLAIM_TOO_SOON,
  changeAgainTooSoon: CLAIM_TOO_SOON,
  afterSelloutSameBlock: "mint exceeds remaining supply",
  afterSellout: "mint cutoff reached",
  afterReferredSellout: "mint cutoff reached",
};
// An accepted MINT that pays one share's price, whose treasury output left out the referrer's part: why no referral is
// established, or null when the referrer is paid. Only a paid referrer's part counts: the others buy 0.9 share.
const REFERRED = {
  referredRightAfterRegistration: null,
  referredBeforeRegistration: "NO_PAYOUT_SCRIPT",
  partShort: MISMATCH,
  partOver: MISMATCH,
  partTwice: MISMATCH,
  partSplit: MISMATCH,
  partPlusOtherAmount: MISMATCH,
  partAfterOtherAmount: MISMATCH,
  partMissing: MISMATCH,
  partToOtherScript: MISMATCH,
  unknownReferrer: "UNKNOWN",
  referrerWithoutScript: "NO_PAYOUT_SCRIPT",
  selfOwnerKey: "SELF",
  selfQualifyingPayer: "SELF",
  selfPayoutScript: "SELF",
  referred: null,
  boundSelf: "SELF",
  boundSelfPaid: "SELF",
  boundPaysNamed: MISMATCH,
  boundPaysNobody: MISMATCH,
  payerScriptTaken: "SELF",
  previousScriptLastBlock: null,
  partToBothScripts: MISMATCH,
  partPlusOtherToPrevious: MISMATCH,
  selfPreviousScript: "SELF",
  previousScriptTooLate: MISMATCH,
  formerScriptIsFree: null,
  previousScriptSameBlock: null,
  scriptBeforePrevious: MISMATCH,
};
// The other accepted MINTs that show an allocation, in atomic units.
const ALLOCATED = {
  partOfShare: "600000000000",
  partOfShareAgain: "600000000000",
  requestsAll: "1000000000000",
  requestsOverLimit: "20000000000000",
  shortOfShare: "900000000000",
  shortButWholeShare: "1000000000000",
  shortWithoutReferrer: "900000000000",
  partAtMinimum: "49140000000", // 4,914 sats at 10 sats
  belowMinimum: "54590000000",
  belowMinimumNamed: "54590000000",
  partWithFullTreasury: "1000000000000",
  shortOverLimit: "20000000000000",
  shortUnderLimit: "18000000000000",
};
// The other established referrals: what the referrer is paid and, unless the position decides it, the allocation.
const ESTABLISHED = {
  referredOddPayment: ["15000", "1500090000000"],
  referredShares: ["30000", "3000000000000"],
  referredOverLimit: ["205000", "20000000000000"],
  referredOverStageEnd: [],
  referredSellsOut: [],
};
const ACCEPTED_CLAIMS = [
  "registerSecondChain",
  "registerReferrer",
  "registerOther",
  "registerAfterShort",
  "registerWitnessVersion1",
  "claimConfirms",
  "change",
  "changeToPayerScript",
  "changeAgain",
];
const OTHER_MINTS = /^(qualify|fill|referredFill|overStageEnd|shortO|shortSellsOut|afterShort)/;

// The allocation of docs/rules/zsat-rules-v4.md section 5.4, written from its text alone.
const PRICES = [10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 22, 24, 26, 28, 30, 32, 34, 36, 38, 40].map(BigInt);
const SHARE = 10n ** 12n;
const least = (...values) => values.reduce((low, value) => (value < low ? value : low));
function allocationByTheText(requestedShares, counted, sold) {
  let want = least(requestedShares, 20n) * SHARE;
  let sats = counted;
  let position = sold;
  while (want > 0n && position < 2_100n * SHARE) {
    const stage = position / (100n * SHARE);
    const price = PRICES[Number(stage)];
    const part = least(want, (stage + 1n) * 100n * SHARE - position, (sats * 10n ** 8n) / price);
    if (part === 0n) break;
    sats -= (part * price + 10n ** 8n - 1n) / 10n ** 8n;
    position += part;
    want -= part;
  }
  return position - sold;
}

test("mainnet judges each condition of rule version 4 as the fixed chain has it", async () => {
  const { names, chains } = JSON.parse(
    await readFile(new URL("./fixtures/mainnet-rule-vectors.json", import.meta.url), "utf8"),
  );
  const { stdout } = await run(
    process.execPath,
    ["--import", REGISTER, new URL("./helpers/mainnet-rule-vectors.mjs", import.meta.url).pathname],
    { cwd: new URL("..", import.meta.url).pathname },
  );
  const result = JSON.parse(stdout);
  assert.deepEqual(result, Object.fromEntries(Object.entries(chains).map(([name, { expected }]) => [name, expected])));

  // What the fixture must show, so that a new one cannot pin something else.
  const allEvents = Object.values(result).flatMap(({ events }) => events);
  const eventOf = (name) => allEvents.find(({ txid }) => txid === names[name]);
  for (const [name, reason] of Object.entries(REFUSED)) {
    assert.equal(eventOf(name).accepted, false, name);
    if (typeof reason === "string") assert.equal(eventOf(name).reason, reason, name);
    else assert.match(eventOf(name).reason, reason, name);
  }
  for (const [name, ignoredReason] of Object.entries(REFERRED)) {
    const event = eventOf(name);
    assert.deepEqual(
      [event.accepted, event.referralIgnoredReason, event.referralPaidSats, event.allocatedAtomic],
      [true, ignoredReason, ...(ignoredReason === null ? ["10000", "1000000000000"] : ["0", "900000000000"])],
      name,
    );
  }
  for (const [name, allocatedAtomic] of Object.entries(ALLOCATED)) {
    const event = eventOf(name);
    assert.deepEqual(
      [event.accepted, event.allocatedAtomic, event.referralPaidSats],
      [true, allocatedAtomic, "0"],
      name,
    );
  }
  for (const [name, [paidSats, allocatedAtomic]] of Object.entries(ESTABLISHED)) {
    const event = eventOf(name);
    assert.equal(event.accepted && event.referralIgnoredReason, null, name);
    assert.notEqual(event.referralPaidSats, "0", name);
    if (paidSats) assert.deepEqual([event.referralPaidSats, event.allocatedAtomic], [paidSats, allocatedAtomic], name);
  }
  for (const name of ACCEPTED_CLAIMS) assert.equal(eventOf(name).accepted, true, name);
  const listed = [REFUSED, REFERRED, ALLOCATED, ESTABLISHED].flatMap(Object.keys).concat(ACCEPTED_CLAIMS);
  const others = Object.keys(names).filter((name) => !listed.includes(name));
  assert.deepEqual(
    others.filter((name) => !OTHER_MINTS.test(name)),
    [],
  );
  for (const name of others) assert.equal(eventOf(name).accepted, true, name);

  // Every MINT buys what the text says: with the payment if the referrer is paid, else with what the treasury got.
  const soldAfter = {};
  for (const [chainName, { blocks }] of Object.entries(chains)) {
    const transactions = new Map(blocks.flatMap((block) => block.transactions).map((tx) => [tx.txid, tx]));
    let sold = 0n;
    for (const event of result[chainName].events.filter(({ type, accepted }) => type === "MINT" && accepted)) {
      const { outputs, zsat_payload_hex: payloadHex } = transactions.get(event.txid);
      const payload = Buffer.from(payloadHex, "hex");
      const requested = BigInt(payload.readUInt32LE(13));
      const treasurySats = BigInt(outputs[1].sats);
      const counted = event.referralPaidSats === "0" ? treasurySats : payload.readBigUInt64LE(17);
      const allocated = allocationByTheText(requested, counted, sold);
      assert.equal(event.allocatedAtomic, allocated.toString(), event.txid);
      // The boundary is one only for the whole payment.
      if (chainName === "referred" && event.referralPaidSats !== "0")
        assert.ok(allocationByTheText(requested, treasurySats, sold) < allocated, event.txid);
      sold += allocated;
      soldAfter[event.txid] = sold;
    }
  }
  const soldAfterNamed = (name) => soldAfter[names[name]];
  // The end of stage 2 at 11 sats, and 50,000 sats less one, for rounding up, of stage 3 at 12.
  assert.equal(soldAfterNamed("overStageEnd") - 200n * SHARE, (49_999n * 100_000_000n) / 12n);
  assert.ok(soldAfterNamed("shortOfStageEnd") < 300n * SHARE);
  assert.ok(soldAfterNamed("afterShort") > 300n * SHARE);
  // Counted in full, the MINT before it would have left it nothing of stage 3.
  assert.notEqual(eventOf("afterShort").allocatedAtomic, allocationByTheText(2n, 125_000n, 300n * SHARE).toString());
  assert.ok(soldAfterNamed("shortOverStageEnd") > 400n * SHARE);
  // The first payment is the price of the whole rest and leaves some of it; the mint closes with the second.
  assert.ok(soldAfterNamed("shortOfSellout") < 2_100n * SHARE);
  assert.equal(soldAfterNamed("shortSellsOut"), 2_100n * SHARE);
  assert.ok(soldAfterNamed("referredOverStageEnd") > 100n * SHARE);
  assert.equal(soldAfterNamed("referredSellsOut"), 2_100n * SHARE);
  for (const [chainName, last] of [
    ["rules", "shortSellsOut"],
    ["referred", "referredSellsOut"],
  ]) {
    const block = chains[chainName].blocks.find(({ transactions }) =>
      transactions.some((tx) => tx.txid === names[last]),
    );
    assert.equal(result[chainName].mintCloseHeight, block.height);
  }
});
