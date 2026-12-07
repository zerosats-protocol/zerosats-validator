# 05c progress

## 2b handoff

- Existing 2b evidence remains unchanged: `step-2b-report.json` and `market-trade-checkpoint.json` (height 1025, root `fcda93eac4f71981d30c23001c7713879d6963bf423aa858ed7aaa0d438cbcc3`).
- Same-anchor race and 99,999 sats/lot LIST rejection were already covered in 2b.

## 2c completion

- Evidence: `step-2c-report.json`, `step-2c-checkpoint.json` (height 1094, root `6a42bfb381669ed14552ae72fa56a40c80ea6e6ab47f0c0cb78667078913ba98`).
- Accepted events: 217. Rejected events: 19. Rejection reasons and counts are enumerated in `step-2c-report.json`; the intentional duplicate-nullifier rejection is `TRANSFER reuses a spent note nullifier` (1).
- Covered single and batch CANCEL; two distinct same-index refund tickets and both spends; TRANSFER anchor refunds; one-tick price rise and fall; low-price LIST burn; DEVIANT DIGEST followed by an accepted user TRANSFER.
- Duplicate-nullifier rejection leaves normalized ZSAT state unchanged; exact state roots and comparison method are in the report.
- `npm run check`: passed (311 tests; all golden-vector, secret, lint, format, frontend-import, replay-root and workspace-deduplication checks passed).
- `OPEN-QUESTIONS.md`: none added.
- Code-standard self-check: no core or economic parameter changes, no commit, no file deletion; amounts and tick logic use BigInt/formal modules; `git diff --check` passed.

## Step 3 · upgrade and reorganization

- Completed on Bitcoin Core regtest using `/tmp/zerosats-m3-strict-mini`.
- Evidence: `step-3-report.json`; final raw chain is `chain-000000.bin` through `chain-005130.bin` and the replay manifest covers heights 0–5130.
- Two depth-3 reorgs passed. The second forked at height 1082 and removed the descendant current-price decrease at height 1086 (trigger txid is in `step-3-report.json`). Both alternate branch roots differ; after restoring the original branch, replay roots match `6a42bfb381669ed14552ae72fa56a40c80ea6e6ab47f0c0cb78667078913ba98`.
- Normal proposal failure: txid `972eaa1b24b458adc14ccc1c2da718a85575e6c2fbc368a2beb6ff62116cf1d2`, failed at height 2103. The same proposer’s cooldown-period DIGEST `1067f539fdc75e4bb394b4958341ed5775deecbdfe29fb1ea033c640aba54fe8` was a valid Bitcoin transaction but created no proposal. Cooldown is imported from `PROPOSAL_FAILURE_COOLDOWN_BLOCKS` (1,008 blocks).
- Normal proposal locked in with three DIGEST transactions: `ddbd83114b5e4061293c58e75663983ed3d8aa8f7d87d7eb487bd8df78c2a053`, `55ba6d85094df6e10da08fc08ba09cc3840ed6745bb2fb9ed3e87f449c1f58d7`, and `575c8768f6f5101e5956e1041fe92c02954c6a3446d7097ceb50d9803ba91e0c`.
- Upgrade V=3 activated at H=5128; the v1 DIGEST `4bc18a215020856343e22bbca7464342e2ccd7c99405e1dec3b62981c37ddf5e` at height 5130 was rejected as `DIGEST rule_version 1 is below required version 3`; node status was `OUTDATED`.
- Final chain replay: 222 accepted events, 20 rejected events. Rejection counts: LIST anchor/output mismatch 7; LIST unknown note root 1; LIST invalid node payout 6; LIST price table mismatch 1; below-minimum lot 1; invalid BUY anchor spend 2; duplicate TRANSFER nullifier 1; outdated DIGEST 1.
- Final state root: `2234ec4c3a3aa567b4766ef1fddb5e7a1e066c0c1da3b911ebbcb7960cff74f6`.
- `npm run check`: passed; 311 tests passed, no test failures, and golden vectors, production-secret scan, lint, formatting, frontend imports, three-process replay roots, and workspace deduplication passed.
- Test-scale upgrade window overrides are not supported by the current test configuration. The run used the formal consensus window and cooldown constants; no core code or economic parameters changed. No new OPEN-QUESTIONS item was added.
- Code-standard self-review: no commit; no core/parameter edits; all Bitcoin Core invocations used `-datadir`; BigInt and centralized consensus constants used; generated artifacts and final diff were reviewed. Existing workflow limitations not addressed by this scoped step remain outside this progress entry.

## Step 4 handoff (incomplete)

- The raw final chain is contiguous from genesis through height 5130. The full replay configuration must include CLAIM owner proof verification and carry state across 200-block chunks; `replay_mini_market.mjs` now does this.
- Full replay evidence: `step-3-report.json`; root `2234ec4c3a3aa567b4766ef1fddb5e7a1e066c0c1da3b911ebbcb7960cff74f6`; 222 accepted and 20 rejected events.
- The 20 rejects include 15 unintended LIST construction trials (7 anchor/output, 1 note-root window, 6 node payout, 1 price table), so this chain cannot be published as final evidence. Regenerate from genesis after removing those on-chain calibration transactions.
- Accepted event types in the current replay: BUY 31, CANCEL 3, CLAIM 13, DIGEST 23, LIST 14, MINT 123, STAKE 3, TRANSFER 12. UNSTAKE coverage is absent; the stated 9-type acceptance is not met.
- `npm run check`: failed at `check:replay-roots` because the updated full replay behavior changes the old M2 root to `d3c1d255df7376e841e168415657ce011692068567c954a87a26aff9b88454e9`. The checker still points at M2 and has not yet been switched to a clean M3 chain.
- No OPEN-QUESTIONS item added. No core code or economic parameters changed; no commit or deletion. `git diff --check` passed.

## 05e continuation (2026-10-30)

- Final genesis replay fixture: `e2e1/fixtures/m3-strict-mini-final-v8`; root
  `cef784950e32ab71481c66413fea68279c98adc0ea06bba192ef60701f2c4aa6`, height 5042.
- Accepted: BUY 28, CANCEL 5, CLAIM 11, DIGEST 17, LIST 12, MINT 121, STAKE 3, TRANSFER 13,
  UNSTAKE 1. Rejections: minimum-price LIST (1), duplicate nullifier TRANSFER (1), outdated DIGEST
  (1), and two `no valid BUY envelope on anchor spend` settlement subevents for an accepted TRANSFER.
- Added `report.json`, replaced M2 with the full-coverage M3 replay in `check-replay-roots.mjs`,
  and recorded the new state root in `docs/STATE-ROOT.md`.
- BUY 12,499 sats is not present on-chain. Boundary unit coverage: `market-policy.test.mjs:26` and
  `market-listing-verifier.test.mjs:541` (rejects 12,499 and accepts 12,500). A ForTesting chain
  constructor remains outstanding.
- `npm run check` is running; initial unit tests passed (311/311), golden vectors, production
  secret scan, lint, format, frontend imports passed. Three-process replay and workspace check remain.
- Outstanding required cleanup: split `m3_strict_mini_market_trade_phase.mjs` (currently 1,950 lines)
  into modules of at most 400 lines. No core or economic parameters changed; no commits made.
- `npm run check`: completed successfully; 311/311 unit tests passed and the three-process M1/M3
  replay-root checks passed. Golden vectors, secret scan, lint, formatting, frontend imports and
  workspace deduplication passed.

## 05e continuation (2026-10-30, follow-up)

- Extracted BTC amount conversion, replay-state comparison, recovered BUY outputs and anchor PSBT
  recovery into `e2e1/scripts/m3_strict_mini_market_recovery.mjs`; market script reduced from 1,950
  to 1,807 lines. This is an intermediate split; phase orchestration still exceeds 400 lines.
- Chain-level 12,499-sat BUY remains unreachable: accepted LIST lots must meet the 100,000-sat
  minimum and BUY selects whole lots. Relevant tested boundary: `test/market-policy.test.mjs:26`;
  verifier fixture boundary: `test/market-listing-verifier.test.mjs:541`.
- Fresh `npm run check`: passed, 311/311 tests; golden vectors, secrets scan, lint, formatting,
  frontend imports, three-process replay roots and dependency deduplication passed.
- `git diff --check`: passed. No OPEN-QUESTIONS added, no core/production economic constants changed,
  no files deleted and no commit made.

## 05e market-script module split (2026-10-30)

- Split market-phase functionality into focused CLAIM/LIST, BUY, replay-recovery, preparation, race,
  transfer, refund-ticket, price/DIGEST, services, and report modules. Every `m3_strict_mini_market_*.mjs`
  file is now at most 400 lines; the phase entry point is 326 lines.
- The final chain/report remains the v8 genesis replay: root
  `cef784950e32ab71481c66413fea68279c98adc0ea06bba192ef60701f2c4aa6`; accepted counts BUY 28,
  CANCEL 5, CLAIM 11, DIGEST 17, LIST 12, MINT 121, STAKE 3, TRANSFER 13, UNSTAKE 1. Rejection
  reasons: outdated DIGEST (1), duplicate-nullifier TRANSFER (1), below-minimum LIST (1), and two
  no-valid-BUY anchor settlement events.
- 12,499-sat BUY remains unreachable on-chain because accepted listings require at least 100,000 sats
  per whole lot. Unit boundaries are covered in `market-policy.test.mjs:26` and
  `market-listing-verifier.test.mjs:541`; the report states the limitation.
- Fresh `npm run check` passed: 311/311 tests, golden vectors, production-secret scan, lint, format,
  frontend imports, M1/M3 three-process roots, and workspace deduplication. Every split module passed
  `node --check`; `git diff --check` passed.
- No core or production economic parameter edits; no OPEN-QUESTIONS additions, file deletions, or commit.
