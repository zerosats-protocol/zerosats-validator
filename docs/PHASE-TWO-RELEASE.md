# Releasing the phase two opening height (mainnet)

Mainnet starts with MINT and the registration-only CLAIM alone. A later release opens everything else at a height it
names (`phaseTwoOpeningHeight` in `packages/zsat-core/src/params/launch-phase.mjs`). The code checks some of what that
release needs. The rest is this list.

## Checked by the code

- The list `PHASE_TWO_BLOCKERS` is empty; a node with an opening height does not start before that. One entry is that
  rule version 5 is not implemented.
- Phase two types are open only under rule version 5 (`phaseTwoRuleVersion`). Under version 4 they are refused at every
  height, so an opening height without version 5 opens nothing.
- The height is an integer above the mint start height.
- The release gives both chains in `e2e1/test/fixtures/mainnet-phase-one-chain.json` the same root in every block. Never
  write that fixture anew to make the test pass. The test sets its own launch parameters, so mainnet's real ones in the
  source do not touch it.
- A node that processed a block at or above the old or the new height with the other one refuses to start (see "A
  changed phase two opening height" in `e2e1/node-api/README.md`).

## Not checked by the code: check by hand

1. **The opening height is far enough above the chain tip on the day of the release.** Nothing warns when it is not.
   Every node that is installed after the opening height has judged blocks by the old rules and has to replay. Take at
   least 2,016 blocks (about two weeks), the notice a normal upgrade gives. Write down the tip, the height and the
   difference in the release notes, and look at the tip again right before publishing: a release that was delayed needs a
   later height.
2. The height and its estimated date are announced in public together with the release, and node operators are told that
   a node without the release goes on refusing every phase two payload.
3. Some days before the height, look at every known node's `/status`: `launchPhase.phaseTwoOpeningHeight` must be the
   announced one.
4. The height may be moved only by another release that the nodes install before either height is reached. A height that
   has been reached never changes.
5. Phase two runs as rule version 5 from the opening height on, and version 4 stays the version of every block before
   it. The code cannot activate a version by height yet; the release brings that, with tests of the last block before the
   height and the first one at it, and wallets switch the payload header there.
6. `docs/rules/zsat-rules-v5.md` is final and its hash is pinned. The version 4 document and its hash do not change.
