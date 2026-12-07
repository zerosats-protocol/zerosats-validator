# Zerosats rule version 2

Status: implemented by the validator release that sets `MAX_SUPPORTED_RULE_VERSION = 2`. Decided by the project on
2026-11-22: version 2 changes no number and no validity rule; it only raises the rule version, so the upgrade path
itself can be rehearsed end to end.

## Identity

- Rule version: `2`.
- Rule hash: the SHA-256 of the exact bytes of this file. The validator pins it in
  `packages/zsat-core/src/params/upgrade-rule-hashes.mjs`, and a unit test recomputes it from this file, so any edit
  here changes the hash and fails the test until the pinned value is updated. A proposal is version 2 of this
  software only when its signal carries this hash; the same version number with another hash is a different rule set
  and is treated like an unknown upgrade (the node reports UPGRADE_REQUIRED, then OUTDATED).

## Activation

- Version 2 is proposed in node DIGESTs as the signal `(V = 2, H, rule_hash)` and decided by the rules of
  `briefs/spec-upgrade-safety.md` v0.4 and v0.5 (`docs/UPGRADE-GUARDIAN.md`):
  - normal lane: H at least 2,016 blocks after the first signal; signal window 1,008 blocks; 90% of active stakes;
  - emergency lane: H exactly 288 blocks after the first signal; signal window 144 blocks; 75%, and at least ten
    valid nodes;
  - during the guardian period (signet and mainnet) the genesis anchor node alone decides either lane;
  - after the guardian period a lock also needs at least ten valid nodes.
- The proposal locks in at the end of its window and becomes active at H. Rule version 2 applies to every transaction
  in block H and later; rule version 1 applies to every block before H. The active version never falls back.

## What changes at H

Nothing about amounts, fees, prices, proofs or the state root layout changes. The per-version tables carry the same
values under version 2 as under version 1:

| Table | Version 1 | Version 2 |
| --- | --- | --- |
| Minimum lot price (= referral qualifying BUY minimum) | 100,000 sats | 100,000 sats |
| Minimum stake, mainnet and regtest | 100,000 ZSAT | 100,000 ZSAT |
| Minimum stake, signet | 1,000 ZSAT | 1,000 ZSAT |

The upgrade mechanics already defined for every upgrade apply:

1. **Payload rule version.** From H on, every protocol payload header must carry rule version 2; a payload with rule
   version 1 is invalid from H on (it changes no state, exactly like any other invalid payload), and a payload with
   rule version 2 is invalid before H. Wallets stop building LIST, BUY and TRANSFER in the quiet period
   `[H - 12, H)` so no transaction is built under one version and confirmed under the other.
2. **Listings made before H.** At H every lot that is still open and was confirmed before H becomes
   `upgrade_expired`. It is no longer offered for sale. The seller can CANCEL it at any time and gets the full lot
   value back as a new note, exactly as with a version 1 CANCEL (the burn paid when listing is not returned, as
   before). Any spend of its anchor that is not a valid BUY also refunds the full lot value to the seller. A valid
   BUY that still names such a lot settles at the listed price; its referral qualification uses the version 2
   minimum, which equals the version 1 minimum.
3. **Nodes still running version 1.** From H on a stake whose latest DIGEST reports `running_version` below 2 is
   OUTDATED: it is not a valid node, so it does not count toward the market opening gate or an upgrade lock, and it is
   not assigned to new listings. Its DIGESTs built with rule version 1 headers are invalid from H on, so it also falls
   out of the recent-DIGEST requirement. Its stake is not slashed; the owner can UNSTAKE it as usual (with a version 2
   payload). Version 1 software itself shows UPGRADE_REQUIRED once the proposal locks in and OUTDATED from H on.
4. **Nodes running version 2** report `running_version = 2` in their DIGESTs and keep validating version 1 history
   unchanged: every state root before H is identical under version 1 and version 2 software.

## Not part of version 2

- No change to MINT, CLAIM, TRANSFER, LIST, BUY, CANCEL, STAKE, DIGEST, UNSTAKE or VOUCHER_BUY validity apart from
  the header rule version.
- No change to the guardian period, thresholds, windows, cooldowns or the DEVIANT and DIVERGED rules.
