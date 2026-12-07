# Zerosats rule version 3

Status: implemented by the validator release that sets `MAX_SUPPORTED_RULE_VERSION = 3`. Decided by the project on
2026-11-22 ("v3修"): version 3 changes no number. It changes three rules about who can open an upgrade proposal, so
that no stake can permanently block an upgrade (mainnet checklist M1).

## Identity

- Rule version: `3`.
- Rule hash: the SHA-256 of the exact bytes of this file. The validator pins it in
  `packages/zsat-core/src/params/upgrade-rule-hashes.mjs`, and a unit test recomputes it from this file, so any edit
  here changes the hash and fails the test until the pinned value is updated. A proposal is version 3 of this
  software only when its signal carries this hash; the same version number with another hash is a different rule set
  and is treated like an unknown upgrade.
- Version 3 contains every rule of version 2 (`docs/rules/zsat-rules-v2.md`). It is proposed only after version 2 is
  active.

## Activation

Version 3 is proposed and decided exactly like version 2: a DIGEST signal `(V = 3, H, rule_hash)`, the normal or
emergency lane of `briefs/spec-upgrade-safety.md` v0.4 and v0.5, and during the guardian period the genesis anchor
node alone decides either lane. The proposal locks in at the end of its window and becomes active at H. Rule
version 3 applies to every transaction in block H and later; version 2 applies before H. The active version never
falls back.

The proposal that activates version 3 is itself opened and decided under the version 2 rules. The changes below
protect every proposal whose opening DIGEST is confirmed at H or later.

## What changes at H

No amount, fee, price, proof, threshold, window, cooldown or state root layout changes. The per-version tables carry
the same values under version 3 as under versions 1 and 2:

| Table | Version 1 | Version 2 | Version 3 |
| --- | --- | --- | --- |
| Minimum lot price (= referral qualifying BUY minimum) | 100,000 sats | 100,000 sats | 100,000 sats |
| Minimum stake, mainnet and regtest | 100,000 ZSAT | 100,000 ZSAT | 100,000 ZSAT |
| Minimum stake, signet | 1,000 ZSAT | 1,000 ZSAT | 1,000 ZSAT |

A DIGEST whose signal names no existing signalling proposal opens a new one when its lane is valid for its H and the
opening checks pass. The rule version active at the height of the block that confirms that DIGEST decides which
opening checks apply. From version 3 on:

1. **A failed proposal blocks only its own (V, H, rule_hash).** Before version 3, once any proposal for a
   `(V, rule_hash)` had FAILED, no new proposal for that `(V, rule_hash)` could ever be opened, so any stake could
   burn an upgrade for good by opening a proposal for it and letting it fail. From version 3 on, a FAILED proposal
   only prevents a new proposal with the same V, the same H and the same rule_hash, in either lane. The same
   `(V, rule_hash)` with another H can be proposed again. The proposer of a failed proposal still waits out its
   cooldown in that lane, as before.
2. **Only an active stake can open a proposal.** The stake that sends the opening DIGEST must still be active when
   the DIGEST is processed: no UNSTAKE of that stake confirmed before the DIGEST in chain order (in an earlier block,
   or earlier in the same block), and so no completed unstake either. An UNSTAKE later in the same block does not
   undo an opening that came before it. A DIGEST from any other stake opens nothing. Such a stake can still signal for
   a proposal that is already signalling; as before, that vote counts only if the stake is active when the proposal
   is decided.
3. **During the guardian period the lane cap does not apply to the anchor.** A lane holds at most 8 signalling
   proposals (normal and emergency counted separately). Before version 3, eight stakes could fill a lane with
   proposals carrying a far H and keep the anchor from proposing for a whole window. From version 3 on, while the
   confirming block is inside the guardian period, a DIGEST from a stake whose node signing key is the anchor key
   opens its proposal even when the lane is full, as long as no signalling proposal in that lane was opened by a
   stake with the anchor key. The exemption therefore covers one proposal per lane, however many stakes carry the
   anchor key, and a lane holds at most 9 signalling proposals during the guardian period. Every other check still
   applies to the anchor. Proposals of other stakes still count against each other exactly as before. After the
   guardian period the anchor has no privilege and the cap applies to every stake.

   The anchor is exempt from the cap instead of being given a reserved slot. The exemption is one condition at the
   one place the cap is checked, it leaves every non-anchor proposal under the same cap of 8, and it needs no record
   of which slot is reserved. It is bounded by proposal, not by stake, because the guardian rule already treats every
   stake with the anchor key as the anchor.

The upgrade mechanics of version 2 apply unchanged with version 3 in place of version 2:

1. **Payload rule version.** From H on, every protocol payload header must carry rule version 3; a payload with rule
   version 2 is invalid from H on, and a payload with rule version 3 is invalid before H. Wallets stop building LIST,
   BUY and TRANSFER in the quiet period `[H - 12, H)`.
2. **Listings made before H.** At H every lot that is still open and was confirmed before H becomes
   `upgrade_expired`, with the same CANCEL and refund rules as in version 2.
3. **Nodes still running version 2.** From H on a stake whose latest DIGEST reports `running_version` below 3 is
   OUTDATED: it is not a valid node. Version 2 software shows UPGRADE_REQUIRED once the proposal locks in and
   OUTDATED from H on.
4. **Nodes running version 3** report `running_version = 3` in their DIGESTs and keep validating earlier history
   unchanged: every state root before H is identical under version 2 and version 3 software.

## Not part of version 3

- No change to MINT, CLAIM, TRANSFER, LIST, BUY, CANCEL, STAKE, DIGEST, UNSTAKE or VOUCHER_BUY validity apart from
  the header rule version.
- No change to how a proposal is decided: thresholds, windows, the guardian period, the anchor's sole vote during it,
  cooldowns, lane order at settlement and cancellation of competing proposals stay as in version 2.
- No change to which stakes are OUTDATED while two upgrades are locked at once (the record with the highest version
  is used, as in version 2).
