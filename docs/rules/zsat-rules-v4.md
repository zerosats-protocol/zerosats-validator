# Zerosats rule version 4 — rules

The English text is normative. Translations are not binding.

## 1. Identity and scope

- Rule version: `4`.
- This document states the rules. The companion document "ZSAT rule version 4 — phase-one encoding" states the bytes.
  References of the form "E §n" point to it. Neither document is complete without the other.
- Encoding document SHA-256: `11ecd6842f8828d8779770cbc1caca3c61c1a26b71cdb07b334e2ca3b1ac374d`
- Rule hash: the SHA-256 of the exact bytes of this file. Because this file contains the hash of the encoding
  document, the rule hash commits to both.
- This document contains no value that belongs to one network. Each network has a parameter document (§2) with its own
  hash, the SHA-256 of the exact bytes of that file. A network is identified by the pair of rule hash and parameter
  hash. Networks with the same rule hash follow the same rules.
- Neither hash is in a block or in a state root. They name the texts an implementation claims to follow.

Rule version 4 is the version a network starts with. It is not proposed or voted on. Under it only two kinds of
transaction change the state: MINT and the registration-only CLAIM. Nothing else does, at any height.

"Invalid" always means: the transaction changes nothing in the state. Bitcoin still confirms it.

## 2. Network parameters

The parameter document of a network gives a value to each of these parameters, and to no other:

| Parameter | Kind | Used in |
|---|---|---|
| Network name | text | E §6 |
| Bitcoin chain | the chain whose blocks are processed | §9.1 |
| Asset id | integer, 0 to 2^32 − 1 | §5.2 |
| Mint start height `M` | block height | §5.1, §8, §9.1 |
| Mint duration `D` | number of blocks, at least 1 | §5.1 |
| Treasury script | script | §5.3 |
| Voucher script | script | §5.3 |
| Voucher hot script | script | protocol scripts |
| No-referrer payout script | script | protocol scripts |
| Claim-owner verification key | SHA-256 of its canonical JSON | E §6 |

The *protocol scripts* of a network are its treasury script, voucher script, voucher hot script, no-referrer payout
script and the marker script (§3). During phase one the voucher hot script and the no-referrer payout script have no
other use than being in this set.

The canonical JSON of a verification key is its JSON with object keys in ascending order and no whitespace.

## 3. Constants

| Name | Value |
|---|---|
| Atomic units per ZSAT | 100,000,000 |
| Atomic units per share | 1,000,000,000,000 (one share is 10,000 ZSAT) |
| Supply | 2,100 shares, in 21 stages of 100 shares |
| Price per ZSAT in sats, stages 1 to 21 | 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 22, 24, 26, 28, 30, 32, 34, 36, 38, 40 |
| Shares per MINT | 1 to 2,100 may be requested; at most 20 are allocated |
| Marker script | `51024e73` |
| Marker output value | 240 sats |
| Voucher payment per MINT | 25,000 sats (5 vouchers of 5,000 sats) |
| Voucher credits per MINT | 5 |
| Referral part | 1,000 / 10,000 of the payment, rounded down |
| Referral minimum | 546 sats |
| Payout script change interval | 144 blocks |
| Voucher period | 1,008 blocks |

All amounts are integers. "Sats" are satoshis. An *owner key* is a field element (E §0); as text it is its decimal
form. The *height* of a transaction is the height of its block.

## 4. Which transactions take effect

Blocks are processed in height order starting at `M`, and the transactions of a block in block order (§9.1). For each
transaction:

1. Find its transaction payload (E §1). If it has none, it changes nothing.
2. Read the header (E §2). If the rule version is not 4, the transaction is invalid.
3. If the type is MINT, apply §5 and §6.
4. If the type is CLAIM and the payload is a registration-only CLAIM (E §4), apply §7.
5. Any other payload is invalid. This includes a CLAIM that names records, and every other payload type, whatever
   else is true of it. No proof of such a payload is checked.

Each transaction is judged against the state left by the transactions before it.

## 5. MINT

### 5.1 Mint window

The state holds a *close height* (§9.2). It is `M + D` from block `M` on, and it is lowered once to the height of the
block in which the supply sells out (§5.5).

A MINT at height `h` is invalid unless `M ≤ h ≤ close height`, with the close height as it is before this transaction.

### 5.2 Payload

The payload must decode as E §3. In addition:

1. `assetId` equals the network's asset id.
2. `1 ≤ requestedShares ≤ 2100`.
3. `voucherSats` equals 25,000.

`P` is the payload's `paymentSats`.

### 5.3 Outputs

Scripts are compared as bytes. Where a rule says that exactly one output has a script, every output with that script is
counted, whatever its value. All of the following must hold:

1. The transaction has at least 3 outputs.
2. Output 0 has the marker script and a value of exactly 240 sats. No other output has the marker script.
3. Exactly one output has the treasury script. Its value `T` is `P`, or `P − r` when `r ≥ 546` (§6.1). Any other value
   makes the MINT invalid.
4. Exactly one output has the voucher script. Its value is exactly 25,000 sats.
5. The payload's `hbody` equals the value recomputed from the transaction's outputs (E §5).

### 5.4 Allocation

The buyer is allocated what the *counted payment* `Q` buys, starting at the amount sold before this transaction. `Q`
is `P` if the referral is established (§6.3). Otherwise `Q` is `T`, the value of the treasury output (§5.3). Whether
the referral is established does not depend on the allocation.

Let `sold` be the atomic units sold before this transaction, `CAP` = 2,100 × 10^12, `STAGE` = 100 × 10^12, and
`price[0..20]` the prices of §3.

```
want  = min(requestedShares, 20) × 10^12
sats  = Q
pos   = sold
alloc = 0
while want > 0 and pos < CAP:
    j          = floor(pos / STAGE)
    stage_left = (j + 1) × STAGE − pos
    affordable = floor(sats × 10^8 / price[j])
    t          = min(want, stage_left, affordable)
    if t = 0: stop
    cost       = ceil(t × price[j] / 10^8)
    sats  = sats − cost
    pos   = pos + t
    want  = want − t
    alloc = alloc + t
```

The MINT is invalid if `alloc = 0`. What `Q` pays beyond the cost of the allocation is not returned and buys nothing.

### 5.5 Effect

A valid MINT with allocation `alloc` at height `h`, with `txid` the transaction's txid and `buyer` the decimal text of
`buyerPk`:

1. **Entitlement.** A pair is added to `entitlements`: key `id` = the lowercase hexadecimal SHA-256 of
   `ASCII(txid + ":buyer")`; value `{ id, ownerId: buyer, valueAtomic: text of alloc, credits: 5, claimed: false }`.
2. **Totals.** `mintSoldAtomic`, `mintedAtomic` and `pendingClaimAtomic` each grow by `alloc`.
3. **Referrer qualification.** If `floor(alloc / 10^12) ≥ 1` and `referrers` has no pair for `buyer`, the pair
   `buyer → { payoutScriptHex: null, eligible: true, qualification: { type: "MINT", txid, shares: floor(alloc / 10^12),
   payerBindingKey } }` is added, where `payerBindingKey` is the payer key of this MINT (§6.2), or null when the payer
   script is unknown. Only one MINT that alone is allocated a whole share qualifies; allocations of several MINTs are
   not added up. A later MINT of the same owner key never changes the pair.
4. **Binding.** If the referral is established (§6.3) and the payer key has no pair in `referral-bindings`, the pair
   `payer key → referrer's owner key (decimal text)` is added. A binding is never changed or removed.
5. **Sell-out.** If `mintSoldAtomic` is now `CAP` and `h` is below the close height, the close height becomes `h`.

A MINT pays the referrer in bitcoin only. No ZSAT and no state entry is credited to a referrer.

## 6. Referral during the mint

### 6.1 The referral part

`r = floor(P × 1000 / 10000)`. A MINT can pay a referrer only if `r ≥ 546`.

### 6.2 The referrer of a MINT

The *payer script* is defined in E §1.4; it can be unknown. The *payer key* is the lowercase hexadecimal SHA-256 of
the payer script's bytes.

For an owner key `X` with a pair in `referrers`, `X` is a *self-referral* for this MINT if any of these holds:

- `X` equals the MINT's `buyerPk`;
- the payer script is known and `X`'s `qualification.payerBindingKey` equals the payer key;
- the payer script is known and equals `X`'s current payout script.

The *accepted scripts* of `X` at height `h` are its current payout script and, if it has a previous payout script and
`h < changedAtHeight + 144`, that previous script.

The referrer of a MINT at height `h` is found from the state before the transaction:

1. If the payer script is known and the payer key has a binding to `B`: the candidate is `B`, whatever the payload
   names. If `B` is a self-referral, the MINT has no referrer.
2. Otherwise, if the payload names a referrer `X`: the MINT has no referrer if the payer script is unknown, if
   `referrers` has no pair for `X`, or if `X` is a self-referral. Otherwise the candidate is `X`.
3. Otherwise the MINT has no referrer.
4. A candidate is the referrer only if it has a payout script, none of its accepted scripts is a protocol script
   (§2), and the payer script is not one of its accepted scripts. Otherwise the MINT has no referrer.

### 6.3 When a referral is established

With `T` the value of the treasury output (§5.3):

- `T = P`: the MINT is valid and no referral is established, even if an output pays the referrer.
- `T = P − r` and `r ≥ 546`: the MINT is valid. Count the outputs of the transaction whose script is one of the
  referrer's accepted scripts, whatever their values. The referral is established if and only if the MINT has a
  referrer (§6.2), that count is 1, and the value of that one output is exactly `r`. If the count is 2 or more, no
  referral is established, even if one of those outputs has the value `r`.
- any other `T`: the MINT is invalid.

A MINT without an established referral is allocated for what the treasury received (§5.4). If the treasury received
`P − r` and no referral is established, the buyer is allocated what `P − r` buys, and the `r` sats are wherever the
transaction sent them. Nothing repairs a wrong payment.

The only effect of an established referral on the state is the binding of §5.5.

## 7. Registration-only CLAIM

A registration-only CLAIM registers, confirms or changes the payout script of one owner key. It is accepted at every
height from `M` on, also after the mint has closed.

The *owner* is the `ownerId` of the payload's single proof. The owner's *sequence* is the `payoutSeq` of its pair in
`referrers`, or 0 if it has no pair or the pair has no `payoutSeq`. The owner's *current script* is the
`payoutScriptHex` of its pair, or none if it has no pair or the value is null.

### 7.1 Conditions

A registration-only CLAIM at height `h` is valid when all of the following hold:

1. The payload decodes as E §4.
2. `feeSats` equals the transaction's fee: the sum of the values of the outputs it spends minus the sum of the values
   of its outputs.
3. `feeOutputIndex` is less than the number of outputs of the transaction.
4. The script `S` (`referrerPayoutScriptHex`) is `0014` followed by 20 bytes, `0020` followed by 32 bytes, or `5120`
   followed by 32 bytes.
5. `payoutSeq` equals the owner's sequence.
6. The proof verifies for the statement of this payload and the owner (E §6).
7. If `S` is not the owner's current script: the owner has a pair in `referrers` (so it has a qualifying MINT, §5.5),
   and `S` is not a protocol script (§2).
8. If the owner has a current script and `S` differs from it: `h − L ≥ 144`, where `L` is the pair's
   `changedAtHeight` if it has one and its `registrationHeight` otherwise.

The `ticket` members of the payload are covered by the statement and have no other use here.

Two owners may register the same script.

### 7.2 Effect

With `seq` the owner's sequence and `txid` the transaction's txid, the owner's pair in `referrers` changes as follows.
Members not named keep their value.

- **Register** (no current script): `payoutScriptHex = S`, `registrationHeight = h`,
  `payoutRegistration = { type: "CLAIM", txid }`, `payoutSeq = text of (seq + 1)`.
- **Confirm** (`S` is the current script): `payoutSeq = text of (seq + 1)`.
- **Change** (`S` differs from the current script): `previousPayoutScriptHex` = the current script,
  `payoutScriptHex = S`, `changedAtHeight = h`, `payoutRegistration = { type: "CLAIM", txid }`,
  `payoutSeq = text of (seq + 1)`.

Because every accepted CLAIM raises the sequence, no CLAIM can take effect twice.

## 8. Voucher periods

For every integer `k ≥ 1`, at the end of block `M + 1008 × k`, the pair

```
k → { version: 1, period: k, sealHeight: M + 1008 × k, snapshotHeight: M + 1008 × k − 5, parts: [], excluded: [] }
```

is added to `voucher-settlements`. This continues after the mint has closed. During phase one no voucher is credited
to anyone, so `parts` and `excluded` are always empty. The pair still changes the state root.

## 9. State

### 9.1 Processing a block

Blocks below `M` are not examined and have no state root. For the block at height `h ≥ M`:

1. If `h = M`: the state is the initial state of §9.4, with `mintStartHeight = M` and `mintCloseHeight = M + D`.
2. Each transaction is processed in block order (§4).
3. If `h = M + 1008 × k` for an integer `k ≥ 1`, the pair of §8 is added.
4. The state root of block `h` is the root (E §7) of the state after step 3.

The state is a function of the chain of blocks from `M` to `h`. After a chain reorganisation it is the state of the
new chain.

### 9.2 Content

In the values below, "number" and "text" are the two different kinds of E §7.1. Heights and counts are numbers.
Amounts in atomic units, owner keys and sequences are decimal text. Scripts, txids and hashes are lowercase
hexadecimal text. An object has exactly the members listed for its situation; a member that is not listed is absent,
not null.

**`entitlements`** (sparse). Key: `id` (text). Value: `{ id, ownerId, valueAtomic, credits, claimed }` with `credits`
the number 5 and `claimed` false (§5.5).

**`referrers`** (sparse). Key: owner key (text). Value, by situation:

| Situation | Members |
|---|---|
| qualified, no script registered | `payoutScriptHex: null`, `eligible: true`, `qualification` |
| script registered | the above with `payoutScriptHex` text, plus `registrationHeight` (number), `payoutRegistration`, `payoutSeq` (text) |
| script changed at least once | the above plus `previousPayoutScriptHex` (text), `changedAtHeight` (number) |

`qualification` is `{ type: "MINT", txid, shares, payerBindingKey }` with `shares` a number and `payerBindingKey` text
or null. `payoutRegistration` is `{ type: "CLAIM", txid }`.

**`referral-bindings`** (sparse). Key: payer key (text). Value: owner key (text).

**`voucher-settlements`** (sparse). Key: `k` (number). Value: the object of §8, all of whose integers are numbers.

**`scalars`** (content). One object with exactly these 16 members:

| Member | Value |
|---|---|
| `mintedShares` | number: `floor(mintSoldAtomic / 10^12)` |
| `mintSoldAtomic` | text |
| `pendingClaimAtomic` | text |
| `mintedAtomic` | text |
| `burnedAtomic` | text `"0"` |
| `circulatingAtomic` | text `"0"` |
| `lockedAtomic` | text `"0"` |
| `shieldedPoolAtomic` | text `"0"` |
| `mintStartHeight` | number `M` |
| `mintCloseHeight` | number (§5.1) |
| `currentPrice` | null |
| `resetHeight` | null |
| `firstDigestDivergence` | null |
| `marketOpenedAtHeight` | null |
| `marketCandidateSinceHeight` | null |
| `stakeRecordCount` | number 0 |

### 9.3 Groups that do not change during phase one

| Group | Content |
|---|---|
| `lots`, `nullifiers`, `stakes`, `digest-consensus`, `deviant-stakes` | sparse, no pairs |
| `refunds`, `invalid-sales`, `digests`, and the three lists of `price` | append-only, empty |
| `notes` | the note tree root, as text: `21443572485391568159800782191812935835534334817699172242223315142338162256601` |
| `note-roots` | sparse, one pair: key = that same text, value = the number 0 |
| `upgrade` | the object `{ upgradeRequired: false, upgradeStatus: null }` |
| `upgrade-voting` | sparse, two pairs: `"latestSignals" → []` and `"failureCooldowns" → []` |

The note tree root is the root of the empty note tree of depth 32: `z[0] = 0`, `z[i+1] = Poseidon(z[i], z[i])` over
the BN254 scalar field with two inputs, and the root is `z[32]`. No note is created during phase one, so the value
does not change. Their roots are listed in E §8.

### 9.4 Initial state

At the start of block `M`: `entitlements`, `referrers`, `referral-bindings` and `voucher-settlements` have no pairs;
`mintSoldAtomic`, `mintedAtomic` and `pendingClaimAtomic` are `"0"` and `mintedShares` is 0; the other values are as
in §9.1 step 1, §9.2 and §9.3.

## 10. What version 4 does not contain

Under rule version 4 no entitlement can be claimed, and nothing can be transferred, listed, bought, staked or voted
on. An entitlement stays in the state with `claimed: false`.

Any change to these rules, including opening another payload type, is a different rule version with its own document
and its own hash. This document says nothing about it.
