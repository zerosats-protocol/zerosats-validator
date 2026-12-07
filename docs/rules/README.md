# Rule specifications and rule hashes

An upgrade signal carries `(V, H, rule_hash)`. The `rule_hash` is the SHA-256 of the exact bytes of the rule
specification for version `V`. The validator pins the hash of every version it implements in
`packages/zsat-core/src/params/upgrade-rule-hashes.mjs`. A proposal is version `V` of this software only when its
signal carries that pinned hash.

## Rule versions 2 and 3: published copies

The files `zsat-rules-v2.md` and `zsat-rules-v3.md` in this directory are **public copies**. They carry a small
editorial change against the specification texts that were hashed on chain; no rule, number or condition differs.
Because of that change, the SHA-256 of these public copies does **not** equal the on-chain rule hash.

| Rule version | On-chain `rule_hash` (pinned in the validator) | SHA-256 of the public copy in this directory |
|---|---|---|
| 2 | `ab340f2857215892d8563613ef12e88f242587e9836cd880d20c3e9d9a851bda` | `eeedc318274847487fce52b96f3785ebd69fe09b487bd2fd2aee81934817a3cf` |
| 3 | `36fff14b61331d81742f552ec30fbcac20e95f36a0e503b7408b6ed43ae0a41d` | `3e77ccf4fdb43301f0ce2cf0693c0fd7822062e84d352741c88722da3e993c44` |

Consensus uses only the on-chain hashes. Nodes compare the `rule_hash` in a signal with the pinned constant, and they
never read these files at run time. The tests in `e2e1/test/rule-version-2.test.mjs` and
`e2e1/test/rule-version-3.test.mjs` check two things: that the pinned constants equal the on-chain hashes above, and
that the public copies match the hashes in the right-hand column.

## From rule version 4 on

From rule version 4 on, the file published here is the exact text that is hashed, and its SHA-256 equals the
on-chain `rule_hash`.
