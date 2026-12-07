# Upgrade guardian period (B1 rule v3)

Public disclosure of how Zerosats protocol upgrades are decided on chain. Confirmed as a project decision
after the Fable security review of validator `9215e2769` reported blocker B1 (vote capture: with one vote per stake and
no minimum node count, nine attacker stakes could lock in a rule change against the single official node). It replaces
the pure 90% stake vote of the upgrade-safety spec v0.4 for the signet and mainnet networks.

## Rule

Upgrade proposals are still signalled in node DIGESTs as `(V, H, rule_hash)` and still use the v0.4 lanes, signal
windows, activation delays, proposer limits and cooldowns. Only the decision taken when a window closes changes:

1. **Guardian period.** From the mint start height up to and including the guardian end height, a proposal locks in
   if and only if the genesis anchor node's stake is active and signals exactly that proposal. The anchor is the
   official node, identified by the x-only DIGEST signing key pinned per network in
   `NETWORK_UPGRADE_PARAMETERS[network].anchorNodeSignPkHex`. Other stakes' votes are recorded but do not count.
   The anchor stake must be active (not unstaking, not completed, not DEVIANT); otherwise every proposal fails.
   Both the normal and the emergency lane follow this rule, with their usual windows and delays.
2. **Guardian end height.** `min(soldOutHeight + 26,280, mintStartHeight + 78,840)`, where `soldOutHeight` is the
   height of the block that minted the last share of stage 21. 26,280 blocks is about six months. If the mint times
   out without selling out, the guardian lasts until the hard cap `mintStartHeight + 78,840` (about 18 months).
   A sell-out exactly at the timeout height counts as a timeout for this purpose, so the hard cap applies then too.
   The sold-out height is recovered from the ledger's mint close height (an early close is always a sell-out), so it
   is part of the replayed state and of block undo.
3. **After the guardian period.** The anchor has no privilege. A proposal locks in only when, at the closing height,
   the network has at least `MIN_VALID_NODES_TO_LOCK_IN = 10` valid nodes (the same valid-node definition as the
   market opening gate: staked, not OUTDATED, not DEVIANT, not unstaking, DIGEST within 144 blocks) and the lane
   threshold of all active, non-DEVIANT stakes signals yes (normal 90%, emergency 75%; the emergency lane keeps its
   ten-valid-node opening requirement).
4. **Nothing else changes.** No pause switch is added; balances, ledgers and transaction validity are untouched.
   OUTDATED status still compares `runningVersion` only and does not check `rule_hash`.

## Parameters

| Network | guardian | anchor key | after sold-out | hard cap | min valid nodes to lock in |
| --- | --- | --- | --- | --- | --- |
| regtest | off | none | 0 | 0 | 0 (v0.4 behaviour, keeps the frozen M3/M4 fixture roots) |
| signet | on | `24fbbac81b1550b91f3928140b0da887f8b8752e96c86f10e53e5177d5c7318d` (official signet node) | 26,280 | 78,840 | 10 |
| mainnet | on | FROZEN_BEFORE_MINT (launch guard refuses an empty key) | 26,280 | 78,840 | 10 |

## What this means for operators

- Before the network has ten valid nodes there is no in-protocol upgrade path other than the anchor. Early upgrades
  are released by the project as new versions with a fixed activation height and are disclosed publicly in advance.
- The anchor key is public. Losing the anchor key is out of scope by project decision: no extra recovery
  mechanism exists; until the guardian ends, no proposal can lock in without it.
- Stakers see the same proposal state as before; `votes`, `requiredVotes` and `closedHeight` are still recorded for
  every closed proposal so the tally remains auditable even when the anchor decides.

## Tests

`e2e1/test/upgrade-guardian.test.mjs` uses signet parameters only: nine attacker stakes fail while the anchor is
silent; the anchor alone locks in (normal and emergency); a stake that is not the anchor cannot lock in; an unstaking
or DEVIANT anchor fails everything; the guardian boundary and the hard cap; ten valid nodes with 90% after the
guardian, nine valid nodes or the anchor alone fail; the mint context is mandatory on signet; and undo across the
sold-out height. The v0.4 tests keep running under regtest parameters.
