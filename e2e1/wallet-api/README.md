# Browser wallet API

## Wallet derivation signing message

Use `buildDerivationMessage({ network, purpose: "spend-key-v1" })` from `zerosats-validator/consensus/browser`.
Mainnet and regtest key-v1 messages are exactly three ASCII lines joined by `\n`, without a trailing newline:

```text
Zerosats - sign only on zerosats.com
This signature creates your ZSAT private keys. Any other website asking you to sign this text is phishing.
network: mainnet - key-v1
```

```text
Zerosats - sign only on localhost
This signature creates your ZSAT private keys. Any other website asking you to sign this text is phishing.
network: regtest - key-v1
```

Signet uses the same English text since its 2026-11-11 reset; earlier signet keys and test coins are void:

```text
Zerosats - sign only on zerosats.com
This signature creates your ZSAT private keys. Any other website asking you to sign this text is phishing.
network: signet - key-v1
```

The rehearsal signs the same text with `network: rehearsal - key-v1`.

Mainnet begins with key-v1. Any future change to the signing message must use key-v2.

This browser ESM entry point builds protocol transactions from user intent and a normalized `statusView`. It owns payload encoding, output calculation, carrier/reveal assembly, payload decoding, and local proof verification. It never accepts a spend secret. Wallet signing remains with the connected wallet; the API does not broadcast.

The `wallet-browser` and `wallet-api` entries export `resolveReferral({ statusView, payerScriptHex, referralCode?, buyerPk? })` and `referralBindingKeyFromScriptHex(payerScriptHex): string` for BUY referral binding. The key is the lowercase SHA-256 hex digest of the payer script bytes. They also export `MINT_KEY_SCAN_GAP_LIMIT` and `VOUCHER_KEY_SCAN_GAP_LIMIT` from their existing scan definitions. The `wallet-browser` entry also exports `UNSTAKE_DELAY_BLOCKS` (2016), the consensus delay between an accepted UNSTAKE and its release.

Both entries export `validNodePayoutScripts(statusView, statusView.height + 1)` for checking a relay quote's
`nodePayoutScriptHex` at its proposed inclusion height. Reject a script absent from `payoutScripts` with
`RELAY_NODE_NOT_VALID` before building the transaction. If `checkedDeviantAndOutdated` is `false`, the node served an
older status view: its deviant and outdated exclusions were not checked. Both entries also export
`RELAY_QUOTE_TTL_MILLISECONDS` from the core parameters for the relay quote expiry interval.

Both entries export `checkPayoutScriptRole({ statusView, scriptHex, role, ownerId?, height? })` for warning about a
payout script conflict before a proof is generated. `role` is `"referrer"` (CLAIM payout registration) or `"stake"`
(STAKE node payout); `ownerId` is required for the referrer role; `height` defaults to `statusView.height + 1`. It returns `{ ok, code, checked }`:

- `ok: true, code: null` — no conflict.
- `INVALID_PAYOUT_SCRIPT` — not an allowed payout script.
- `PAYOUT_SCRIPT_IN_USE_BY_STAKE` — the script is an active stake's node payout script (referrer role).
- `STAKE_PAYOUT_IS_REFERRER_SCRIPT` — the script is a registered referrer payout script (stake role).
- `REFERRER_PAYOUT_CHANGE_TOO_SOON` — the owner changed its referrer payout script within the grace window.
- `PAYOUT_ROLES_UNAVAILABLE` with `ok: null, checked: false` — the node's status view has no `referrers` or no
  `nodes.stakes` (an older node), so no conflict was checked. It is not an approval.

The CLAIM and STAKE builders apply the same rule and throw the same codes.

On mainnet and the rehearsal every builder except `buildMint`, `buildReferrerRegistration(s)` and a `buildClaim`
without records throws `PHASE_TWO_NOT_OPEN` until phase two opens: the wallet's own opening height must be set, the node's
`statusView.launchPhase` must name the same height and report `openAtNextBlock`, and `statusView.ruleVersion` must be 5
or higher. This release implements version 4 only.

On mainnet every builder throws `RULE_DOCUMENTS_MISMATCH` when `statusView.ruleDocuments` (`{ ruleHash, parameterHash }`)
is missing or has another hash than this release: the node runs other rules or other network parameters. The node
agreement check counts such a node as `OUTDATED`.

`submitAnchorPresigns` takes an optional `maxRounds` (a positive integer, default seven: one submission plus
`PRESIGN_RETRY_LIMIT` retries ten minutes apart). With `maxRounds: 1` it submits once and returns at once; a node that
has not confirmed the LIST yet answers with `error: "LISTING_NOT_YET_CONFIRMED"`, so the caller can submit again later.
Both entries export `MAX_PRESIGN_PSBT_CHARS` (4000), the longest base64 presignature PSBT a node accepts.
Both entries also export `P2A_MARKER_SATS` (a bigint, 240n), the consensus value of the P2A marker output.

```js
import {
  buildMint,
  prepareClaim,
  buildClaim,
  prepareList,
  buildList,
  prepareStake,
  buildStake,
  buildUnstake,
  planProofCarrierCommit,
  prepareTransfer,
  buildTransfer,
  buildBuy,
  buildCancel,
  finalize,
} from "zerosats-e2e1/wallet-api";

// MINT uses direct intent and returns local recognition/spend material to the caller.
const mintDraft = await buildMint({
  requestedShares,
  fundingUtxos,
  carrierFundingUtxo,
  carrierSigningPubKeyHex,
  feeRateSatVb,
  statusView,
});

// CLAIM proofs are generated locally after prepareClaim returns its exact statement hash.
const claimDraft = await buildClaim({
  recordIds,
  recipient,
  carrierFundingUtxo,
  carrierSigningPubKeyHex,
  feeRateSatVb,
  statusView,
  proofResults,
});
const signedPair = await Promise.all(
  claimDraft.psbts.map((psbt) => wallet.signPsbt(psbt, { toSignInputs, autoFinalized: false })),
);
const [claimCommit, claimReveal] = finalize(signedPair);

// LIST first exposes the exact hbody statement; the browser prover uses it locally.
const listStatement = await prepareList({
  lots,
  noteRoot,
  changeCiphertextHex,
  sellerRefundPk,
  sellerRefundViewPkHex,
  sellerRecognitionCiphertextHex,
  fundingUtxos,
  carrierFundingUtxo,
  carrierSigningPubKeyHex,
  anchorSigningPubKeyHex,
  feeRateSatVb,
  statusView,
  refHeight,
});
const listingProof = await generateListingProofLocally({ ...localSecretInputs, hbody: listStatement.hbody });
const listDraft = await buildList({
  lots,
  noteRoot,
  changeCiphertextHex,
  sellerRefundPk,
  sellerRefundViewPkHex,
  sellerRecognitionCiphertextHex,
  listingProof,
  fundingUtxos,
  carrierFundingUtxo,
  carrierSigningPubKeyHex,
  anchorSigningPubKeyHex,
  feeRateSatVb,
  statusView,
  refHeight,
});

// BUY/CANCEL intents are selected outpoints only. Terms and payouts come from statusView.
const buyDraft = await buildBuy({
  selectedLots,
  buyerUtxos,
  carrierFundingUtxo,
  carrierSigningPubKeyHex,
  walletSeedHex,
  buyerKeyIndex,
  referralCode,
  feeRateSatVb,
  statusView,
});
// buildBuy derives buyerPk from walletSeedHex and buyerKeyIndex. If supplied, buyerPk must match that key.
// A single-UTXO wallet passes buyerUtxos: [] and revealFromCommitChange: true to buildBuy, or fundingUtxos: [] and
// revealFromCommitChange: true to prepareList/buildList: carrierFundingUtxo (SegWit) funds the commit, and the reveal
// pays from the commit change (commit:1) when it needs more than the carrier. A LIST reveal is normally covered by the
// carrier alone, so its commit change stays in the wallet. The builder computes the exact reveal change in both cases.
const cancelDraft = buildCancel({ selectedLots, fundingUtxo, carrierSigningPubKeyHex, anchorSigningPubKeyHex, feeRateSatVb, statusView });

// STAKE and TRANSFER proof inputs stay local; builders accept public statements and proofs.
// For STAKE, UNSTAKE, or a self-funded TRANSFER with one SegWit UTXO, plan the commit before proving.
const commitPlan = planProofCarrierCommit({
  carrierFundingUtxo,
  feeRateSatVb,
  network: statusView.config.protocol.network,
});
const revealFunding = {
  amountSats: commitPlan.commitChangeSats,
  scriptHex: commitPlan.commitChangeScriptHex,
};
// Use revealFunding in the reveal fee/change calculation, then put that exact change output in the proof statement.
// After generating the proof, pass fundingUtxos: [] and revealFromCommitChange: true to the builder.
// Sign both returned PSBTs in order. The commit input must be SegWit so its txid is fixed before signing.
// The reveal spends the whole commit change, so an undercounted proof-bound change would be burned as fee. In this
// mode the builder throws REVEAL_FEE_EXCEEDS_ESTIMATE when the reveal fee exceeds its own estimate by more than the
// estimate itself (or MARKET_DUST_THRESHOLD_SATS, if larger); use an accurate reveal fee estimate. Without
// revealFromCommitChange, an empty fundingUtxos keeps its previous meaning (the carrier pays the reveal) and no cap applies.
// estimateProofCarrierRevealFee({ operation, outputs, feeRateSatVb, fundingScriptHex, network }) returns the
// { estimatedVsize, feeSats } the builder will use for that reveal (fundingScriptHex is the commit change script).
// Compute the proof-bound change as commitChangeSats + carrierSats - other outputs - feeSats; for STAKE the estimate
// assumes the longest payout script, so it is at most three vbytes high.
const stakeStatement = prepareStake({ stake: stakeIntent, outputs: proofBoundStakeOutputs });
const stakeProof = await proveStakeLocally({ ...localStakeSecrets, hbody: stakeStatement.hbody });
const stakeDraft = await buildStake({
  stake: stakeIntent,
  stakeProof,
  outputs: proofBoundStakeOutputs,
  fundingUtxos: [],
  revealFromCommitChange: true,
  carrierFundingUtxo,
  carrierSigningPubKeyHex,
  feeRateSatVb,
  statusView,
});
const unstakeDraft = buildUnstake({
  stakeTxid,
  sig: unstakeSignature,
  outputs: proofBoundUnstakeOutputs,
  fundingUtxos: [],
  revealFromCommitChange: true,
  carrierFundingUtxo,
  carrierSigningPubKeyHex,
  feeRateSatVb,
  statusView,
});
const transferStatement = prepareTransfer({ proofResult: localTransferProof, outputs: transferOutputs });
const transferDraft = await buildTransfer({
  proofResult: localTransferProof,
  outputs: transferOutputs,
  fundingUtxos: [],
  revealFromCommitChange: true,
  carrierFundingUtxo,
  carrierSigningPubKeyHex,
  feeRateSatVb,
  statusView,
  feeMode: "self",
});
```

`prepareClaim` derives the aggregate ticket, commitment, and exact proof statement from entitlement IDs. Pass optional `referrerPayoutScriptHex` to `buildClaim` to include the standard payout script in that owner proof statement, together with `confirmedPayoutSeq` from `readAgreedReferrerPayoutSeq` (up to three nodes, at least one, must agree on the referrer's payoutSeq); the CLAIM must then cover records of exactly one owner, and a successful CLAIM registers the script under that proven owner (its referral code), never under `recipient.ownerPk`, if the owner has no payout script yet; the owner may later change it with another CLAIM no sooner than 144 blocks (`REFERRER_REGISTRATION_GRACE_BLOCKS`) after its registration or last change (`REFERRER_PAYOUT_CHANGE_TOO_SOON` otherwise). The browser runs the owner proof and passes only proof results to `buildClaim`; CLAIM verifies them against a trusted key in `statusView`, never a caller-selected key. The CLAIM witness reserves 88 fixed 80-byte chunks, matching the measured maximum of 7,025 bytes for 50 records and four owners. `prepareList` returns the exact LIST hbody and fee/output plan without exposing a broadcastable PSBT; the browser generates the Groth16 proof locally for that hbody, then `buildList` reassembles and verifies it. Before returning PSBTs it checks proof public signals against the root, vPub, listing mode and hbody using only a trusted key from `statusView`; callers cannot select the verification key. RefHeight and reference price are resolved from the status view's current/previous evaluation checkpoints and history. The seller does not choose a market node: replay assigns one when the LIST confirms (ENCODING.md "LIST node assignment"), so the LIST payload has no `nodePayoutScriptHex` and `prepareList` needs no staked node in the status view. A node-funded LIST (`relayQuote`) names the relay node in `relayNodePayoutScriptHex`, taken from the quote's `nodePayoutScriptHex`, exactly as TRANSFER does; that field only receives the voucher credits. The selected lot tick, per-lot burn, anchor outputs, and binary LIST payload are constructed inside the API. LIST also returns one anchor presign PSBT per lot using `SIGHASH_SINGLE|ANYONECANPAY`; sign and store these off-chain against the reveal txid and lot index so BUY can spend each key-path anchor later.

`buildMint` constructs the canonical MINT v3 payload from share count and `statusView.config`, computes treasury/voucher/change outputs and commit/reveal fees, and decodes the payload before returning PSBTs. Treasury price follows `mint.stage_shares` and `mint.stage_unit_prices`, starting from `statusView.mint.mintedShares`; the draft reports the exact quote and one next-stage buffered quote. `useNextStageBuffer: true` selects that buffered amount. The 25,000-sat voucher payment is sent to `mint.voucher_payout_script`. Pass `buyerSpendSecret` from `deriveMintOneTimeKeyFromSeed({ seedHex, keyIndex })`; the MINT payload builder rejects a missing secret. Keep the seed and secret in browser memory only. A referrer is given as `referrerAddress`, a referral code with HRP `rzref`, `tzref`, or `zref`; it is decoded against `statusView.config.protocol.network` and rejected with an `ADDRESS_*` error code if it is a ZSAT payment address, Bitcoin address, another network, or otherwise invalid. The payer never handles the referrer's secrets. No-referral rewards are issued to `referral.no_referrer_reward_owner_id` and remain claim-locked like referral rewards.

MINT and VOUCHER_BUY can use the user's SegWit commit change output as a reveal payment input when the supplied `fundingUtxos` do not cover the outputs and fee; `fundingUtxos: []` is valid when that change covers the reveal. `INSUFFICIENT_FUNDS` means the aggregate cannot cover outputs and the minimum fee; `FUNDING_SPLIT_REQUIRED` means the aggregate covers both but deterministic selection could not build the transaction. Frontends should let the user add/split funding inputs and retry on `FUNDING_SPLIT_REQUIRED`.

Mint stage configuration is checked against the core schedule. A supplied `stage_shares` or `stage_unit_prices` value that differs from consensus is rejected.

BUY uses only buyable lots in `statusView`: open lots, and `upgrade_expired` lots only when the caller passes `allowUpgradeExpired: true` (consensus still settles them at the listed price, but the rules no longer offer them for sale; without the opt-in `buildBuy` throws `BUY_LOT_UPGRADE_EXPIRED`, and `provenLeavesToBuyView` / `buyValidationContextFromProof` take the same option). It derives each seller/refund/referrer/node output from the current market rules and registered payout scripts (the node output pays each listing's `nodePayoutScriptHex` as the node's status view reports it, the script of the stake assigned at LIST confirmation, or the no-referrer script when `assignedStakeTxid` is null; the wallet never chooses a node), and refuses a transaction unless the paid-output sum and per-recipient amounts match policy. For an unbound buyer without a referral code, it sends 3% to the listing's node and 5% to `market.no_referrer_payout_script`; the script comes from `statusView.config` and is never accepted from the caller. A payer with an existing referral binding still pays that bound referrer. `previewFees` reports the no-referrer payout separately. CANCEL accepts open and `upgrade_expired` lots from one listing (consensus refunds both in full; sold and refunded lots throw `CANCEL_LOT_NOT_OPEN`) and builds the batch carrier and refund outputs itself.

`buildTransfer` accepts `recipientCredits` when the first output is the recipient note and checks it against the locally generated proof result's `creditsOut`; credits remaining after `creditsSpent` go to the change note. The circuit permits a zero-ZSAT note carrying credits, provided the two-output credit conservation equation holds. A recipient note carries either ZSAT or credits, never both (08b2): `createKnownNoteSpendProof` refuses to build such a note and marks recipient transfers with `recipientOutputIndex: 0`; `buildTransfer` enforces the rule whenever that mark or `recipientCredits` is present, on the first output note after recomputing its commitment against the proof. To send both, make two transfers. The recipient note itself is created by the browser-local prover, never by wallet-api from secrets.

Call `await prepareTransferQuoteRequest({ inputs, extraOutputs = [] })` before requesting a TRANSFER relay quote, then generate the proof. `inputs` contains one or two `{ note, spendSecret }` pairs; `extraOutputs` contains ordered `{ sats, scriptHex }` carrier outputs after the P2A marker. It returns `{ operation: "TRANSFER", nullifiers: [nf0, nf1], outputs: [{ sats, scriptHex }, ...] }` for `requestRelayQuote`, without a note tree or proof. The nullifiers must match the final proof exactly, including the padding slot for a single real input, so use this export rather than calculating them independently.

All build methods return PSBT v0. CLAIM/LIST/BUY/CANCEL return ordered commit/reveal PSBTs where required. Wallets sign them in order. `finalize(signedPsbtOrArray)` uses the signed PSBT's Taproot leaf and signatures to assemble each transaction witness; protocol payload bytes are already embedded in the leaf. Callers broadcast the resulting raw transactions and refresh `statusView` after confirmation. `buildPsbt` remains exported for lower-level wallet integration, but it is not an operation builder.

Wallet-owned funding inputs in commit and reveal PSBTs use nSequence `0xfffffffd` for opt-in RBF, except a LIST's, which use `0xffffffff`. Carrier reveal inputs and seller anchor inputs keep `0xffffffff`. `normalizeFundingUtxo` sets the sequence from the operation and ignores a `sequence` the caller put on the UTXO.

A wallet's "speed up" of a commit (UniSat, OKX and others replace it) voids the prepared reveal: the reveal spends the commit's carrier output by txid, and its payload binds all of its outputs. The application can accelerate in only two ways: a CPFP child spending the reveal's P2A output or the commit's change, or rebuilding both phases from the same funding input. **Do not RBF a LIST at all:** its seller anchor presignatures bind the LIST reveal txid. A stuck LIST commit is accelerated by a CPFP child of the commit change, a stuck LIST reveal by a CPFP child of the reveal's P2A output. `buildCpfpChild({ parent: { txid, vsize, feeSats }, anchor, fundingUtxos, changeScriptHex, targetFeeRateSatVb })` builds the child: `anchor` is `{ kind: "p2a", vout, amountSats, scriptHex }` for the reveal's P2A marker (spent with an empty witness, nothing to sign) or `{ kind: "change", vout, amountSats, scriptHex, ...signer fields }` for the wallet's change. It adds wallet UTXOs largest first only when the anchor cannot pay, and pays `targetFeeRateSatVb` on the parent and child together (at least 1 sat/vB on the child alone). Sign the wallet inputs, `finalize`, and submit `[parent, child]` with Bitcoin Core's `submitpackage`, or broadcast the child once the parent is in the mempool. Errors: `CPFP_INSUFFICIENT_FUNDS`, `FEE_RATE_TOO_HIGH`, `WALLET_FEE_LIMIT_EXCEEDED`.

Pass the parent's other unconfirmed ancestors (a reveal's commit) as `unconfirmedAncestors`, nearest first; the child
pays enough that the parent alone, and the parent with each run of nearer ancestors, reaches the target with the child.
When the parent is already in the mempool, broadcast the child normally. Only a parent the mempool refuses needs
`submitpackage`, and Bitcoin Core takes one child with its direct parents only: a stuck commit → reveal → child chain
(three generations) is refused as a package (`check:cpfp-regtest`), so accelerate the commit first. Anyone may spend a
P2A output, so a third party can pin or take it; a LIST reveal without change has the P2A as its only CPFP exit. When
the child cannot be broadcast, tell the user so plainly. Version 3 (TRUC) transactions are not used.

`assessDeadlineFeeRisk({ operation, tipHeight, deadlineHeight, feeRateSatVb, feeEstimates })` is a pure advisory for a caller-supplied last valid confirmation height. Pass the node's `/fees` response as `feeEstimates`; the result is `{ blocksLeft, recommendedFeeRateSatVb, estimated, risk }`, with `risk` equal to `"ok"`, `"tight"`, or `"likely_late"`. `estimated` is `false` when the node had no fee estimate and used its relay minimum. A rate that meets only a slower fee target is `"tight"` while at most `DEADLINE_SLOWER_TARGET_TIGHT_BLOCKS` (12) blocks remain. An expired deadline gives `recommendedFeeRateSatVb: null`, `estimated: null` and `blocksLeft <= 0`. `deadlineHeight` is the last height at which the operation may confirm: MINT `mintCloseHeight − 1` (an earlier sell-out close cannot be foreseen); LIST with the latest checkpoint R, the height of the second checkpoint after R; a referrer's previous payout script `changedAtHeight + 143`; a BUY that omits its bound referrer `registrationHeight + 143`. It does not choose an operation deadline from chain state.

BUY notes returned by `scanNotesForViewKeys` carry `listingTxid` and `lotIndex` (bound by the recomputed note
commitment) and, when the node provides it, `unitPriceSats` (decimal string). `unitPriceSats` is untrusted display
metadata: with several nodes it is kept only if every scanned node reported the same value, it is absent from older
nodes, and it never affects how a note is recognized or spent. Show "—" when it is missing.

To register several referral identities to one payout script in one signing step, call
`prepareReferrerRegistrations({ registrationOwnerIds, confirmedPayoutSeqs, referrerPayoutScriptHex, carrierFundingUtxo,
carrierSigningPubKeyHex, feeRateSatVb, statusView })`, generate each owner's claim_owner proof for its
`claimPayloadHash`, then call `buildReferrerRegistrations({ ...sameOptions, proofResults })`. It returns one zero-record
registration CLAIM per owner as a chain of commit/reveal PSBTs in signing order (`psbts`, `signingPlan`): the first
commit spends `carrierFundingUtxo` (SegWit) and each later commit spends the previous commit's change. At most
`MAX_REFERRER_REGISTRATIONS_PER_BATCH` (8) owners; every owner's checks run before anything is built, and a failure
builds none. Registering several identities to one script links them publicly on chain.

When the funding UTXOs cannot pay a transaction's outputs and network fee, the builders throw `INSUFFICIENT_FUNDS`
with `shortfallSats`: a conservative, safe-integer estimate of how many more sats are needed (sized as if a change
output were added). Funding that much more is enough. `FUNDING_SPLIT_REQUIRED` (the total suffices but no input
combination can be built) carries no shortfall.

## Rule version and upgrade quiet period

Every builder (`buildList`, `buildBuy`, `buildTransfer`, `buildCancel`, `buildMint`, `buildClaim`,
`buildReferrerRegistration`, `buildStake`, `buildUnstake`, `buildVoucherBuy`) writes the payload header rule version
from `statusView.ruleVersion`, the version active at the next block as the node's `/status-view` reports it, and fails
with `STATUS_RULE_VERSION_MISSING` when it is absent. LIST, BUY and TRANSFER also need `statusView.upgrade`: they fail
with `UPGRADE_QUIET_PERIOD` while `upgrade.quietPeriod` is true (the next block is in `[H - 12, H)` of a locked
upgrade) and with `NODE_NOT_CURRENT` unless `upgrade.status` is `CURRENT`. CANCEL and the other builders are never
paused, so a seller can always cancel a lot that expired at H. `verifyNodeEndpointAgreement` requires the asked nodes
to agree on `ruleVersion` and `upgrade.quietPeriod` (`NODE_RULE_VERSION_MISMATCH`), refuses nodes without the upgrade
view (`NODE_RULE_STATE_MISSING`), and returns `ruleVersion`, `quietPeriod` and `allCurrent`.

LIST, BUY, TRANSFER, MINT and VOUCHER_BUY also take the `verifyNodeEndpointAgreement` result, as the builder's
`agreement` argument or as `statusView.agreement`, and fail with `NODE_AGREEMENT_NOT_TRADEABLE` when its `tradeable` is
false (several nodes were
asked, only one could be compared). The builders cannot ask the nodes themselves, so a caller that omits the
agreement must check `tradeable` and `allCurrent` itself before building a trade. `readAgreedReferrerPayoutSeq` and
`fetchAgreedNoteScans` report `askedNodes`, `comparedNodes` and `tradeable` too, so a single-node read is visible.
