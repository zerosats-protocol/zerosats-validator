# ZSAT payload encoding (format v1, rule v1)

## Revision record

- 2026-12-13, the `rehearsal` network: the public rehearsal of the mainnet launch, on Bitcoin signet. See "The rehearsal
  network". Regtest, signet and mainnet keep every value.
- 2026-12-13, the asset id is a parameter of each network (`NETWORK_MINT_PARAMETERS.<network>.assetId`), and a node,
  a replay and a wallet refuse a config with another one. It is 0 on every network, because the TRANSFER and hold circuits
  fix it. No payload, event or state root changes.
- 2026-12-13, launch phases (`packages/zsat-core/src/params/launch-phase.mjs`). Mainnet launches with MINT and the
  registration-only CLAIM alone; every other type is refused until phase two opens. Regtest and signet have no phases,
  so no test-network payload, event or state root changes. See "Launch phases (mainnet and its rehearsal)".
- 2026-12-13, the genesis rule version is per network (`packages/zsat-core/src/params/rule-versions.mjs`). Regtest and
  signet still start at version 1 and support versions 1 to 3; they read a version 4 header as undecodable, exactly as
  before. Mainnet starts at version 4, which contains every rule of version 3, so the version 3 proposal checks apply
  there from the first block. No test-network payload, event or state root changes.
- 2026-11-23, rule version 3 implemented (project decision: "v3修"; mainnet checklist M1). The validator supports
  rule versions 1 to 3 (`MAX_SUPPORTED_RULE_VERSION = 3`); every per-version table repeats the version 1 values.
  Version 3 is `docs/rules/zsat-rules-v3.md`; it changes only who can open an upgrade proposal, from its H on (see
  "Upgrade proposal opening under rule version 3"). Without a version 3 activation, every payload and state root is
  unchanged.
- 2026-11-22, rule version 2 implemented without a rule change (project decision: "v2 不改数字，只升级版本号"). The
  validator supports rule versions 1 and 2 (`MAX_SUPPORTED_RULE_VERSION = 2`); every per-version table repeats the
  version 1 values. The header decoder accepts every implemented version, and replay accepts only the version active
  at the transaction's height (version 1 before a version 2 upgrade activates, version 2 from its H). Version 2 is
  `docs/rules/zsat-rules-v2.md`, rule hash `ab340f28…51bda`. Without a version 2 activation, every payload and state
  root is unchanged.
- 2026-11-21, refactor without a rule change (project decision): the STAKE minimum is read from a per-network table
  keyed by the rule version active at the STAKE's height. Rule version 1 keeps 100,000 ZSAT on mainnet and regtest
  and 1,000 ZSAT on signet; no payload, validity rule or state root changes. See "Minimum stake by rule version" in
  the revision log.
- 2026-11-21, refactor without a rule change (project decision): the LIST minimum lot price and the BUY referral
  qualifying minimum are read from one table keyed by the rule version active at the transaction's height. Rule
  version 1 keeps 100,000 sats for both, `MAX_SUPPORTED_RULE_VERSION` stays 1, and no payload, validity rule or state
  root changes. See "Market minimums by rule version" in the revision log.
- 2026-11-12, signet reset rule (state root): the `scalars` group gains `stakeRecordCount`, appended after
  `marketCandidateSinceHeight`. Every v2 root changes, including the empty-state root, because the scalars projection
  has one more field. No payload, transaction-validity or economic rule changes. See "stakeRecordCount" below.
- 2026-11-12, signet reset rule (M5 ③): the PAYOUT_RECORD (type 13) OP_RETURN carrier and 45-byte format are frozen;
  before payout activation a recognized record only produces a rejected event and changes no state or root. Replay
  keeps a voucher-wallet output index outside the root. The signet voucher cold wallet is replaced by a 2-of-3 P2WSH
  (`tb1q4cem8nq7dpd00txr8u54q69ne3jgayeh33zy9slhxscgzwxwu5vsm6nlk0`). No state root changes on any chain. See "PAYOUT_RECORD carrier and format", "Voucher-wallet output index" and
  "Signet voucher cold wallet" in the revision log.
- 2026-11-12, signet reset rule: voucher settlement periods are sealed in replay and committed in the new
  `voucher-settlements` state-root group, appended after `scalars`. Every v2 root changes (the top-level root lists
  one more group). Payout execution stays disabled. See "M5 voucher settlement sealing" in the revision log.
- 2026-11-12, signet reset rule (fresh signet chain, no old-LIST compatibility and no activation height): LIST no
  longer carries `nodePayoutScriptHex`; a LIST that does is invalid. LIST may carry the optional
  `relayNodePayoutScriptHex` with the TRANSFER meaning (relay voucher credit only). Replay assigns each accepted LIST a
  market node when it confirms in block H and records `assignedStakeTxid` and `nodePayoutScriptHex` on the listing;
  with no valid node the LIST stays valid and records the network no-referrer script. Payload type ids are
  unchanged. See "LIST node assignment" below. The M3 v20 and M4 v27 fixture chains carry old-format LISTs and no
  longer replay to their recorded roots.
- 2026-11-08, pre-signet rule v1 (Plan X, project decision): on every network one share is 9,000 ZSAT to
  the buyer plus exactly 1,000 ZSAT of referral reward. Mainnet and regtest stages have 100 shares, so the 2,100
  shares issue exactly 21,000,000 ZSAT. Fractional MINT rewards use the difference of cumulative sold amounts divided
  by nine. Signet keeps two shares per stage (42 shares) and is reset with a new MINT start (project decision); its
  earlier test coins are void.
- 2026-11-09, wallet key-v1 before mainnet mint: mainnet and regtest derivation signing messages use the exact English
  text below. Signet retained its original Chinese message (superseded 2026-11-11: signet uses the English text). Payload
  encoding, consensus rules, and state roots are unchanged.
- 2026-11-03, pre-signet rule v1: set one share to 10,000 ZSAT, derive atomic units and the one-ninth referral reward
  from that amount, use 90 shares per stage on mainnet/regtest and 2 on signet, and retain the 21-stage ZSAT price
  schedule. The transaction share cap, per-ZSAT prices, voucher terms, and mint windows are unchanged.

All multibyte integers are fixed-width little-endian. Encodings are canonical: fields are emitted in the order defined by the body encoder, arrays retain order, object keys use assigned numeric field ids, and trailing or noncanonical bytes are rejected. Formal transaction bodies have per-type allowlists, required fields, and declared value types; unknown fields and free-form strings are rejected. JSON proof objects are not accepted on production binary paths. Groth16 proof bytes and point validation are specified in [GROTH16-PROOF-ENCODING.md](./GROTH16-PROOF-ENCODING.md).

## Common 8-byte header

| Offset | Width | Field                | Values              |
| -----: | ----: | -------------------- | ------------------- |
|      0 |     4 | ASCII protocol id    | `ZSAT` (`5a534154`) |
|      4 |     1 | format version       | `1`                 |
|      5 |     2 | rule version, u16 LE | active version      |
|      7 |     1 | type id              | table below         |

The rule version must equal the rule version active at the transaction's height: the network's genesis version (`1` on
regtest and signet, `4` on mainnet and the rehearsal) until an implemented upgrade activates, then that upgrade's version (`2` for `docs/rules/zsat-rules-v2.md`, `3` for `docs/rules/zsat-rules-v3.md`).
The decoder rejects versions the software does not implement; replay rejects an implemented version that is not the
active one.

| Type          |  ID | Status                                 |
| ------------- | --: | -------------------------------------- |
| MINT          |   1 | active                                 |
| TRANSFER      |   2 | active                                 |
| LIST          |   3 | active                                 |
| BUY           |   4 | active                                 |
| CANCEL        |   5 | active                                 |
| CLAIM         |   6 | active                                 |
| STAKE         |   7 | active                                 |
| PAY           |   8 | reserved legacy slot                   |
| DEPLOY        |   9 | reserved legacy slot                   |
| DIGEST        |  10 | active                                 |
| UNSTAKE       |  11 | active                                 |
| REDEEM        |  12 | deprecated, reserved and disabled (M5) |
| PAYOUT_RECORD |  13 | reserved, not yet active (M5)          |

Header decoders reject wrong magic, unsupported versions, unknown ids, and reserved ids (with `reserved, not yet active`). Payload decoders additionally reject wrong body version/type, unknown or missing per-type fields, wrong field types, oversized payloads, nesting deeper than four, arrays above their documented limits, malformed or out-of-range fields, noncanonical encodings, truncated fields, and trailing bytes.

## Bodies

Body formats are versioned per type. The body starts at byte offset 8; the first body byte is its encoding version. In canonical binary v2, each value begins with a tag: null `00`; boolean `01` then `00` or `01`; UTF-8 string `03` + u16 LE byte length + bytes (only for fields whose schema permits strings); array `04` + u16 LE count + values; object `05` + u16 LE entry count + entries sorted by numeric field id; unknown keys have no wire representation and are rejected (`ffff` is never emitted or decoded); fixed-width integer `06` (safe JS number) or `07` (decimal string), then width byte and little-endian bytes; byte string `09` + u16 LE length + bytes; Groth16 proof `0a` + exactly 256 bytes. Tag `02` is a 32-byte canonical BN254 scalar field element, accepted only for fields defined as field elements. Integer widths are determined by the field: field element 32 bytes, u64 8, u32/index 4, u16 2; signed widths use two's complement and unsigned widths admit `[0, 2^width)`. Length/count values are 0..65535. Duplicate keys, unknown numeric field ids, noncanonical widths/values, truncated values, trailing bytes and invalid proof points are rejected. The proof tag is valid only for a fixed-width binary Groth16 proof.

| Transaction   | Body layout / fields                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| MINT          | body v4; assetId u32 LE, requestedShares u32 LE, paymentSats u64 LE, voucherSats u64 LE, buyerPk field (32), buyerViewPk (32), buyerCiphertext (176), referralPresent u8 (0 or 1); if 1, referrerPk field (32), referrerViewPk (32), referrerCiphertext (176); hbody field (32), envelope (38). Ciphertext sizes are fixed by this version and carry no length prefix. Presence 0 omits every referral field and decodes to referrerPk=0; presence 1 requires canonical nonzero referrerPk. Body v5 (mint referral mode `btc-10pct` only) is identical except that presence 1 carries only referrerPk field (32): no referrerViewPk or referrerCiphertext, and the hbody note-ciphertext section shortens the same way. The original rule accepts only v4 and `btc-10pct` only v5 (see "MINT referral paid in BTC and body v5"). Legacy body v3 is rejected by the formal decoder. Integers use unsigned fixed widths; fields must be canonical BN254 scalars; presence/length mismatch, invalid envelope, truncation or trailing bytes are rejected.                                                                                        |
| TRANSFER      | canonical tagged body v2: root, creditsSpent, ownerPk, value/credit inputs and outputs, nullifiers and outputCommitments, proof, hbody, encrypted notes and carrier output data; optional relayNodePayoutScriptHex must pass `isStandardScriptHex` and is included in the hbody. Field elements are canonical integers `[0, r)` for BN254 scalar modulus; exactly two nullifiers and two output commitments are used by the transfer proof statement.                                                                                                                                                                                                                                                                                                                                                      |
| LIST          | canonical binary v2 tagged record: shareTableAtomic, sharePricesSats, unitPriceSats, lotGrossPricesSats, refHeight, burnsAtomic, sellerBurnAtomic, vPubOutAtomic, buyerLotValuesAtomic, optional noteRoot/changeCiphertextHex/listingProof/creditsSpent, shareTableHash, anchorOutputIndexes, sellerRefundPk, sellerRefundViewPkHex, sellerRecognitionCiphertextHex, rulesVersion, optional relayNodePayoutScriptHex, envelopeHex and hbody. A LIST carrying `nodePayoutScriptHex` is invalid (2026-11-12). `creditsSpent` is proof-bound through public signal 8; old records omit it and mean zero. One to 20 lots; one unique anchor index and positive unit price per lot; each integer uses its declared u64/u32/u32-index width.                                                                     |
| BUY           | The sole formal format is body v3 with 1–20 ordered anchors, buyerPk, u64 little-endian buyerKeyIndex, referrerPk and optional referrerScriptHex, rulesVersion, buyer payment/referrer/node fee indexes, fixed fee merged into the first node-fee output, envelopeHex and hbody. Single-listing body v2, recognition ciphertexts and standalone S1/S2/S3 variants are rejected. Lot indexes are unique in `[0,19]`.                                                                                                                                                                                                                                                                                                                                                    |
| CANCEL        | canonical binary v2 tagged record: listingTxid (32-byte hex), lotIndexes (1..20 unique indexes in `[0,19]`), envelopeHex and hbody.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| CLAIM         | canonical tagged body v3: records, proofs, ticket owner/key index (no commitment), fees, and optional `referrerPayoutScriptHex` (key id 96; byte-string tag 9, u16 byte length, script bytes). Every proof element uses the binary 256-byte form; JSON-shaped proofs are rejected. Record/proof/ticket bounds are enforced by CLAIM encoder and verifier. The optional standard script is included in `claimPayloadHash`, so each `claim_owner` proof binds it. Registration-only form allows empty records only with a payout script and exactly one proof; no note or entitlement is created. The carrier is the canonical multi-push payload in the Taproot leaf script. After the reveal txid is known, wallet and verifier derive rho and commitment with `deriveClaimNote`; v2 is rejected. |
| STAKE         | canonical binary v2 tagged record: stakeAtomic (positive u64), nodePayoutScriptHex (22..100 bytes), nodeSignPk, unstakeRefundPk, unstakeRefundViewPkHex, unstakeRecognitionCiphertextHex, noteRoot, changeCiphertextHex, optional stakeProof, envelopeHex, hbody and vPubOutAtomic.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| DIGEST        | canonical binary v2 tagged record: stakeTxid (32 bytes), height u32, running_version u16, signal `{V:u16,H:u32,rule_hash:32 bytes}`, state_root (32 bytes), sig (64 bytes), envelopeHex and hbody. An absent signal is all zero.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| UNSTAKE       | canonical binary v2 tagged record: stakeTxid (32 bytes), sig (64 bytes), envelopeHex and hbody.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| REDEEM        | Deprecated reserved slot. No body is accepted; decoder rejects it as reserved.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| PAYOUT_RECORD | Not a Taproot-carrier body: a frozen 45-byte record carried only in an OP_RETURN output (see "PAYOUT_RECORD carrier and format" in the revision log). Not active yet; as a Taproot payload the header decoder rejects it with `reserved, not yet active`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |

Type-specific constructors enforce their semantic constraints (for example fixed-size hashes, keys, ciphertexts and signatures); binary decoders reject any value that violates them. Unknown body versions are rejected. For complete proof coordinate order, field ranges, curve/subgroup checks and point lengths see the linked proof specification.

BUY node-fee outputs are direct BTC payments selected and broadcast by the buyer. Consensus checks their encoded amount
and payout script, but cannot prevent a payment that was already broadcast if that node later becomes DEVIANT. Per
spec-upgrade-safety R6b/M7, wallet node selection must avoid nodes currently marked DEVIANT; consensus does not make
LIST, BUY or CANCEL invalid based on DEVIANT status.

The hbody preimage packs LIST `anchorOutputIndexes`, each BUY `anchor.lotIndex`, and CANCEL `lotIndexes` as
single bytes. Every such value must be in `[0,255]`; values outside this range are rejected by both formal payload
validation and hbody construction. This keeps the byte representation injective: distinct indexes cannot alias
through truncation or modulo conversion. Transaction-specific lot limits still apply separately.

## Receiving address (address version 0x00)

A ZSAT receiving address is bech32m (BIP-350 checksum constant `0x2bc830a3`) with no 90-character limit.

- HRP: `zsat` (mainnet), `tzsat` (signet), `rzsat` (regtest), `pzsat` (rehearsal). Defined once as `ADDRESS_HRP` in
  `packages/zsat-core/src/params/address.mjs`.
- Data (65 bytes, converted to 5-bit words with zero padding): `version` (1 byte, `ADDRESS_VERSION_V1 = 0x00`) ‖
  `ownerPk` (32 bytes) ‖ `viewPk` (32 bytes).
- `ownerPk` is the note owner key `Poseidon(spendSecret)` used as `ownerPkOut` in the transfer circuit: a BN254 scalar
  field element, encoded little-endian like payload field elements. It must be non-zero and below the BN254 scalar
  modulus.
- `viewPk` is the X25519 note-encryption public key (`deriveViewPublicKey`), 32 raw bytes. It must be a canonical
  u-coordinate (below 2^255 − 19) of a point on Curve25519, not its twist, in the prime-order subgroup; the identity
  and every small-order or mixed-order point are rejected.
- Length: 115 characters on mainnet, 116 on the other networks. The BIP-173 90-character limit does not apply; a decoder
  refuses any input longer than 116 characters (longest HRP + separator + longest payload + checksum) before parsing.
- Decoding rejects, each with its own error code: a non-string; mixed case; a Bitcoin address (`bc1`, `tb1`, `bcrt1`,
  or a leading `1`/`3`) as `ADDRESS_IS_BITCOIN_ADDRESS`; a missing separator, invalid character or short checksum;
  a bad bech32m checksum (including bech32 strings); an unknown HRP; another network's ZSAT HRP; padding longer than 4 bits or not zero; an
  unknown version; a payload length other than the exact length for that version; an invalid `ownerPk`; an invalid
  `viewPk`.
- The address is wallet encoding only. It is not part of any payload, state root or consensus rule.

Golden vectors (view secret for row _i_ is 32 bytes of value _i_, _i_ = 1, 2, 3; the third `ownerPk` is r − 1):

| Network | ownerPk                                                                       | viewPk                                                             | Address                                                                                                                |
| ------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| mainnet | 1                                                                             | `a4e09292b651c278b9772c569f5fa9bb13d906b46ab68c9df9dc2b4409f8a209` | `zsat1qqqsqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqpf8qj2ftv5wz0zuhwtzkna06nwcnmyrtg64k3jwlnhptgsyl3gsfp958d7`  |
| mainnet | 12345678901234567890123456789012345678901234567890                            | `ce8d3ad1ccb633ec7b70c17814a5c76ecd029685050d344745ba05870e587d59` | `zsat1qrfq507wjmcu07r6wsn9pgfulz4xjcmlwgyqqqqqqqqqqqqqqqqqpn5d8tgued3na3ahpstczjjuwmkdq2tg2pgdx3r5tws9su89sl2eaujyag`  |
| mainnet | 21888242871839275222246405745257275088548364400416034343698204186575808495616 | `5dfedd3b6bd47f6fa28ee15d969d5bb0ea53774d488bdaf9df1c6e0124b3ef22` | `zsat1qqqqqq8sj067zsu3wzuhjj8gxv596kypsxmy259c9xsrrctjfejrqh07m5akh4rld73gac2aj6w4hv822dm56jytmtua78rwqyjt8mez2h45hj`  |
| signet  | 1                                                                             | `a4e09292b651c278b9772c569f5fa9bb13d906b46ab68c9df9dc2b4409f8a209` | `tzsat1qqqsqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqpf8qj2ftv5wz0zuhwtzkna06nwcnmyrtg64k3jwlnhptgsyl3gsfapmnxc` |
| signet  | 12345678901234567890123456789012345678901234567890                            | `ce8d3ad1ccb633ec7b70c17814a5c76ecd029685050d344745ba05870e587d59` | `tzsat1qrfq507wjmcu07r6wsn9pgfulz4xjcmlwgyqqqqqqqqqqqqqqqqqpn5d8tgued3na3ahpstczjjuwmkdq2tg2pgdx3r5tws9su89sl2epcaskw` |
| signet  | 21888242871839275222246405745257275088548364400416034343698204186575808495616 | `5dfedd3b6bd47f6fa28ee15d969d5bb0ea53774d488bdaf9df1c6e0124b3ef22` | `tzsat1qqqqqq8sj067zsu3wzuhjj8gxv596kypsxmy259c9xsrrctjfejrqh07m5akh4rld73gac2aj6w4hv822dm56jytmtua78rwqyjt8mezkn6qu5` |
| regtest | 1                                                                             | `a4e09292b651c278b9772c569f5fa9bb13d906b46ab68c9df9dc2b4409f8a209` | `rzsat1qqqsqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqpf8qj2ftv5wz0zuhwtzkna06nwcnmyrtg64k3jwlnhptgsyl3gsfxmvw39` |
| regtest | 12345678901234567890123456789012345678901234567890                            | `ce8d3ad1ccb633ec7b70c17814a5c76ecd029685050d344745ba05870e587d59` | `rzsat1qrfq507wjmcu07r6wsn9pgfulz4xjcmlwgyqqqqqqqqqqqqqqqqqpn5d8tgued3na3ahpstczjjuwmkdq2tg2pgdx3r5tws9su89sl2e6z2dpn` |
| regtest | 21888242871839275222246405745257275088548364400416034343698204186575808495616 | `5dfedd3b6bd47f6fa28ee15d969d5bb0ea53774d488bdaf9df1c6e0124b3ef22` | `rzsat1qqqqqq8sj067zsu3wzuhjj8gxv596kypsxmy259c9xsrrctjfejrqh07m5akh4rld73gac2aj6w4hv822dm56jytmtua78rwqyjt8mezdfdatf` |

## Wallet signature key derivation (08e1, v1 pre-launch)

Only purpose `spend-key-v1` is accepted. Sign the exact network-specific text using ECDSA and require two invocations
to return identical signature bytes. Mainnet key-v1 (three lines joined by `\n`, without a trailing newline):

```text
Zerosats - sign only on zerosats.com
This signature creates your ZSAT private keys. Any other website asking you to sign this text is phishing.
network: mainnet - key-v1
```

Regtest key-v1:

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

The rehearsal signs the same text with `network: rehearsal - key-v1`, so its keys differ from every other network's.

**Whose signature it is (2026-12-13, mainnet and rehearsal).** `signDerivationMessageTwice` takes the connected
account's Taproot address and 33-byte public key Q. Before it asks for a signature, the address's output key must be the
BIP-341 key-path key of Q without a script tree, `lift_x(Q.x) + tagged_hash("TapTweak", Q.x)·G`. The signature must then
be a valid ECDSA signature by Q, with r and s in [1, n - 1], of
`SHA256(SHA256(0x18 || "Bitcoin Signed Message:\n" || len || text))`. Refusals are `WALLET_PUBLIC_KEY_UNAVAILABLE`,
`WALLET_PUBLIC_KEY_NOT_FOR_ADDRESS` and `WALLET_SIGNATURE_NOT_BY_ACCOUNT`. Before the two signatures are compared and
`sigKey` is computed, an s above (n - 1) / 2 is replaced by n - s (low-S), so both valid signatures of one key and text
give one wallet. On signet and regtest a failed check is only named in `accountWarning` and s is used as it came: wallets
already in use there keep their keys. Vectors of an independent RFC 6979 signer are in
`fixtures/wallet-root-signature-v1.json`.

The frozen signing domains are mainnet `zerosats.com`, signet `zerosats.com`, and regtest `localhost`. The message
purpose and text are wallet recovery rules: changing them changes every signature-derived key. Any later change to
the mainnet message must use key-v2. `sigKey` is
`SHA-256("ZSAT-SIG-v1" || r || s)`: the 64 bytes after the header of the 65-byte compact signature. The header must
be 27 to 42 but is not hashed: it holds the recovery id and an address-type flag, and different wallets may set it
differently for the same private key. With no passphrase, seed is
`HMAC-SHA-256(sigKey, "ZSAT-SEED-v1")`. With a passphrase, NFKC-normalize it, compute scrypt with salt `sigKey`,
N=32768, r=8, p=4, dkLen=32, then compute
`HMAC-SHA-256(sigKey, "ZSAT-SEED-PW-scrypt-v1" || scryptOutput)`. The KDF identifier is `scrypt-v1`.
The wallet key derivation golden vectors, including intermediate values, are in
`fixtures/wallet-key-derivation-v1.json`. Every wallet key follows from this one seed (`seedHexFromSignature` returns
it): the long-term spend secret is `HMAC-SHA-256(seed, "ZSAT-WALLET-IDENTITY-v1\0" || u64le(0))` reduced into
[1, p-1] like the MINT and BUY one-time keys, which use their own domains at each index; the viewing secret at index
i is `HMAC-SHA-256(seed, "ZSAT-VIEW-v1" || u32le(i))`. This wallet derivation does not change consensus state or the
state root. A referral code on a network with mint referral mode `btc-10pct` (mainnet, rehearsal) carries its own viewing
key, the X25519 public key of `HMAC-SHA-256(seed, "ZSAT-REFERRAL-VIEW-v1\0" || source || u64le(i))`: source 0x01 for the
MINT key and 0x02 for the BUY key at index i. Nothing is encrypted to it there. On `zsat-note-v1` networks the referrer's
note is, so their codes carry the identity viewing key. MINT notes are found by scanning the MINT one-time keys (`scanMintKeys`), each with its own viewing key, so
the identity viewing key does not need to decrypt them.

## Revision log

### MINT referral paid in BTC and body v5 (2026-12-07, mint referral mode `btc-10pct`)

- **Decision (project decision, 2026-12-07).** A network's mint referral mode is fixed in
  `NETWORK_MINT_PARAMETERS`: signet keeps `zsat-note-v1` (9,000 ZSAT per share plus a 1,000 ZSAT referrer note),
  mainnet is fixed at `btc-10pct` (10,000 ZSAT per share; the referrer receives r = floor(P x 1000 / 10000) sats from
  the MINT itself), and regtest defaults to `zsat-note-v1` but may select `btc-10pct` with `mint.referral_mode`.
- **Body.** Under `btc-10pct` a MINT uses body v5: its referral section is the presence byte and, if 1, referrerPk
  only. The referrer earns no note, so there is nothing to encrypt to it. The original rule accepts only body v4,
  `btc-10pct` only body v5; the other body is an invalid MINT (`MINT body vN is not accepted under mint referral mode
  ...`), never a decoder error. Signet payloads, golden vectors and replay roots are unchanged.
- **Verdict.** The treasury output alone decides validity: exactly P, or exactly P - r when r >= 546. The
  referral is established only when the resolved referrer is valid and the outputs to its accepted payout scripts
  (current, or the previous one within 144 blocks of a change) are exactly one, of exactly r; only then is the payer
  address bound (design section 1.2).
- **Allocation (changed 2026-12-13).** The buyer is allocated for P when the treasury received P or the
  referral is established. Otherwise it is allocated for the P - r the treasury received; until then it was the full
  P. This changes no chain: no network that runs uses `btc-10pct`.

### Market minimums by rule version (2026-11-21, no rule change)

- **Rule (project decision).** `MIN_LOT_PRICE_SATS` may change only through a protocol upgrade, and the referral
  qualifying BUY minimum follows it in the same upgrade, so every valid BUY keeps qualifying its buyer (project
  decision). Both values therefore come from one table in core `params/consensus.mjs`, read with
  `minLotPriceSatsForRuleVersion(ruleVersion)`:

  | Rule version | Minimum lot price = referral qualifying BUY minimum |
  | -----------: | --------------------------------------------------: |
  |            1 |                                        100,000 sats |

  A version without an entry throws a `RangeError`; module load fails if any version from `GENESIS_RULE_VERSION` to
  `MAX_SUPPORTED_RULE_VERSION` lacks an entry, so replay can never reach that error from chain data.
- **Which version applies.** `activeRuleVersionAt(nodeLedger, height)` (core `state/upgrade-enforcement.mjs`) returns
  the version of the latest known upgrade whose activation height is at most `height`, else the genesis version. It
  uses the same activation rule that expires older listings, so a transaction in the activation block already runs
  under the new version. Replay passes this version to the LIST verifier as `context.ruleVersion`
  (`validateListingTerms` → `quoteCurrentPriceListingBurn`) and to `qualifyReferrerFromBuy` for each accepted BUY.
  Eligibility recorded under an earlier version is state and is never re-evaluated, so an upgrade does not revoke it.
- **Exports.** `MIN_LOT_PRICE_SATS` and `MIN_REFERRAL_QUALIFYING_BUY_SATS` remain exported with the rule version 1
  value for wallets and the front end. Wallet quotes and payload builders that do not pass a version get the genesis
  entry; this is correct while `MAX_SUPPORTED_RULE_VERSION` is 1.
- **Changing the value in an upgrade.** The release that implements rule version V adds the entry `V → new minimum`
  to the table and keeps the existing entries. Raising `MAX_SUPPORTED_RULE_VERSION` alone does not keep old chains
  replaying unchanged: today `PAYLOAD_RULE_VERSION = MAX_SUPPORTED_RULE_VERSION` (core
  `encoding/payload-envelope.mjs`), and `decodePayloadHeader` and the payload builder accept only a header rule
  version equal to it. Setting `MAX_SUPPORTED_RULE_VERSION` to 2 without other changes would reject every rule
  version 1 payload already on chain and change every historical state root. Before any rule version 2 work, the set
  of header rule versions a node accepts must be decoupled from `MAX_SUPPORTED_RULE_VERSION`, so that version 1
  payloads stay valid (at least at heights before the activation). This revision changes only the tables, not the
  header check. (Done 2026-11-22: the decoder accepts every implemented version and replay checks the version active
  at the height; see the 2026-11-22 revision record.) The release must also make wallet quotes, the wallet `market.min_lot_price_sats` config and the front end use the active
  version. Note for a raise: a lot listed under the old minimum becomes `upgrade_expired` at activation and may
  still settle a valid BUY at its original price; that BUY is checked against the new, higher referral minimum and
  may not qualify its buyer. Project decision: consensus keeps this behavior, and the upgrade announcement
  must state it before activation.
- **No consensus change.** Every check reads 100,000 sats exactly as before; state roots are unchanged.

### Minimum stake by rule version (2026-11-21, no rule change)

- **Rule (project decision).** The minimum stake is a fixed ZSAT amount per network. It changes only through a
  protocol upgrade, never through a price feed or the market's current price, so it cannot be pushed down by trading.
  The project's target is an entry cost of at most about 0.1 BTC: 100,000 ZSAT is about 0.01–0.04 BTC at the mint
  prices (10–40 sats/ZSAT) and reaches 0.1 BTC only at 100 sats/ZSAT, when an upgrade can lower it. Core
  `params/consensus.mjs` reads the value with `minimumStakeAtomicForRuleVersion(network, ruleVersion)`:

  | Rule version | mainnet | regtest | signet |
  | -----------: | ------: | ------: | -----: |
  |            1 | 100,000 ZSAT | 100,000 ZSAT | 1,000 ZSAT |

  The rule version 1 entries are `NETWORK_MARKET_PARAMETERS[network].minimumStakeAtomic`. An unknown network or a
  version without an entry throws a `RangeError`; module load fails if a supported version lacks an entry on any
  network.
- **Which version applies.** Replay passes `activeRuleVersionAt(nodeLedger, block.height)` and the configured network
  to `registerStakedNode`. Under the genesis version the check reads the ledger's own `params.minimumStakeAtomic`
  exactly as before (the genesis entry on strict networks, a test configuration's value otherwise). Direct ledger
  callers that pass no version get the genesis version.
- **Adding a version.** Adding an entry has the same precondition as the market table: the accepted payload header
  rule versions must first be decoupled from `MAX_SUPPORTED_RULE_VERSION` (see "Market minimums by rule version").
- **Existing stakes.** Node validity never re-reads the minimum, so a stake registered under an earlier version stays
  valid after a change. An upgrade that wants different treatment must say so in its own rule.
- **Status view.** Node `/status` reports `stats.minimumStakeAtomic` and `stats.minimumStakeZsat` for the version
  active at the next block (`height + 1`). Wallets still read `NETWORK_MARKET_PARAMETERS` (`minimumStakeAtomicForStatus`);
  the release that adds a version must make them use the active version too.
- **No consensus change.** Every STAKE is checked against the same amount as before; state roots are unchanged.

### PAYOUT_RECORD carrier and format (frozen, signet reset rule, 2026-11-12)

- **Carrier.** A PAYOUT_RECORD is carried only by an OP_RETURN output whose script is exactly `6a 2d` followed by the
  45 record bytes (47 script bytes): OP_RETURN and one direct 45-byte push. PUSHDATA1/2/4 forms, any other push
  length, extra pushes or trailing bytes are not a PAYOUT_RECORD carrier; such an output is an ordinary output.
  Constants (core `params/consensus.mjs`): `PAYOUT_RECORD_SCRIPT_PREFIX_HEX` = `6a2d`, `PAYOUT_RECORD_PAYLOAD_LENGTH`
  = 45, `PAYOUT_RECORD_BODY_VERSION` = 1. Codec: core `encoding/payout-record.mjs`.
- **Record (45 bytes).**

  | Offset | Width | Field                                                                            |
  | -----: | ----: | -------------------------------------------------------------------------------- |
  |      0 |     8 | common header: `ZSAT`, format version 1, rule version u16 LE 1, type 13 (`0d`)    |
  |      8 |     1 | bodyVersion u8 = 1                                                               |
  |      9 |     4 | period `k`, u32 LE, `1 <= k <= 2^32 - 1`                                         |
  |     13 |    32 | listHash of one settlement part (see "M5 voucher settlement sealing")            |

  The decoder rejects a wrong length, a header other than exactly `5a5341540101000d`, bodyVersion other than 1 and
  period 0. Vector: period 2 with listHash `e88093cd...e717a9` (the settlement vector) is
  `5a5341540101000d0102000000e88093cdcc28db131e5fc19bca4aad7cef41da92e6b650a21df8061722e717a9`.
- **Recognition before activation.** Payout is not active. Replay recognizes an output with the exact carrier form and
  the PAYOUT_RECORD header (the body is not examined before activation) and records one non-root event per
  transaction for the first such output: `{ type: "PAYOUT_RECORD", txid, height, txIndex, accepted: false, reason:
  "PAYOUT_RECORD: reserved, not yet active", outputIndex }`. Nothing else changes: the transaction is processed
  exactly as a transaction without a payload (its inputs and outputs still update the UTXO and origin views and may
  settle a market anchor spend), and no state-root group changes. Rejected events never enter the root.
- **Taproot carrier wins.** When a transaction carries a Taproot carrier payload (valid, invalid or rejected by the
  extractor), only that payload is processed and any PAYOUT_RECORD OP_RETURN in the same transaction is ignored; no
  PAYOUT_RECORD event is recorded.
- **Transaction shape at activation (frozen future rule, Q4; not enforced yet).** A payout transaction has exactly one
  PAYOUT_RECORD output, at vout 0; the list outputs of the referenced part follow at vout 1.. in list order (one per
  entry, paying its `scriptHex` exactly `amountSats`); at most one further output, the change, which pays the
  network voucher cold-wallet or hot-wallet script; no other outputs. Every input must spend an output in the
  voucher-wallet output index. These checks, the period/part match and marking the part paid take effect only at a
  future activation height.

### Voucher-wallet output index (M5 R2, 2026-11-12)

- From the replay start, replay keeps `voucherWalletOutpoints`: every unspent output paying the network voucher
  cold-wallet script (`voucherPoolAddress`) or hot-wallet script (`voucherHotPayoutAddress`), keyed by outpoint
  `txid:vout` with `{ sats (decimal string), scriptHex, height }`. A spend in a later transaction removes the entry.
  The scripts come from `protocolDestinations(network)`; a script the network has not set (mainnet) is not indexed.
- It is maintained in both prevout modes, goes through block undo like the origin index and rolls back on a reorg.
  It is not part of the state root. `isVoucherWalletOutpoint(ledger, outpoint)` (core
  `state/voucher-wallet-index.mjs`) is the query for the future PAYOUT_RECORD input check. A checkpoint created
  before this index has no entries for earlier outputs; nodes build it by replaying from the MINT start.
- Consensus role. The index is outside the state root today, but after payout activation it decides PAYOUT_RECORD
  validity (whether the record's inputs spend voucher-wallet outputs). Two nodes with different indexes would then
  disagree on validity, so every node must build it from the same start height: the network `mintStartHeight`, which
  is the replay start. A node that starts from a later height without the index cannot validate PAYOUT_RECORDs.
- Snapshots. Ledger snapshots and checkpoints must include `voucherWalletOutpoints`; a node resumed from a snapshot
  without it would miss every earlier voucher-wallet output.
- Root commitment. When payouts are activated, a digest of the index is committed into the state root through the
  upgrade channel at the activation height, so nodes that built different indexes produce different roots and the
  divergence shows up in DIGESTs.

### Signet voucher cold wallet (Q7, 2026-11-12)

- Signet `voucherPoolAddress` is the 2-of-3 P2WSH `tb1q4cem8nq7dpd00txr8u54q69ne3jgayeh33zy9slhxscgzwxwu5vsm6nlk0`
  (script `0020ae33b3cc1e685af7acc33f295068b3cc648e93378c4442c3f734308138cee519`), replacing the single-key P2WPKH
  `tb1qhk798el6pqqwtf33xqky4yugrh6wt5gggavpdc`. It takes effect with the signet reset, before any VOUCHER_BUY on the
  new chain. The hot wallet, mainnet and regtest are unchanged.

### M5 voucher settlement sealing (signet reset rule, 2026-11-12)

- **Heights.** `M` = the network `mintStartHeight` (regtest 0; a test configuration may override it), `P` = 1,008,
  `S_k = M + k x P`, `T_k = S_k - 5`, `k >= 1`. No snapshot or seal happens below `T_1`, so none below `M`.
- **End-of-block order.** After every transaction of the block and after the existing block steps (matured UNSTAKE
  completion at block start, the market gate, upgrade voting and price evaluation), replay runs the settlement step
  (`applyVoucherSettlementBlockEnd` in core `state/voucher-settlement-seal.mjs`), then checks supply and computes the
  state root. A credit confirmed in block `T_k` is in period `k`; one in block `T_k + 1` is in period `k + 1`.
  1. At `h = T_k`, every stake record (valid or not, unstaking or unstaked) sets `vouchersSnapshot = vouchersOwed`.
  2. At `h = S_k`, every stake with `delta = vouchersSnapshot - vouchersSettled > 0` sets
     `vouchersSettled = vouchersSnapshot`, and the period record `k` is written. Stakes are visited in stakeTxid order;
     a key is marked changed only when its value changes. All writes go through block undo and roll back on a reorg.
- **Record (version 1).** Sparse key: the period `k` as a number (u32 range). Value, encoded with `serializeState`:
  `{ version: 1, period, sealHeight: S_k, snapshotHeight: T_k, parts: [{ partIndex, listHash, entries: [{ scriptHex,
  vouchers, amountSats, stakes: [{ stakeTxid, vouchers }] }], paid: false, paidTxid: null, paidHeight: null }],
  excluded: [{ scriptHex, vouchers, reason }] }`. `vouchers` and `amountSats` are decimal strings. A period with no
  new vouchers still gets a record with `parts: []` and `excluded: []`, so periods are contiguous.
- **Entries.** Deltas are summed per stake `nodePayoutScriptHex` (`N`); `stakes` lists each contributing stake sorted
  by stakeTxid. Only `N >= VOUCHER_SETTLEMENT_MIN_VOUCHERS` (1) is listed, with `amountSats = N x 5,000 - 300`
  (BigInt). Entries and `excluded` are sorted by raw script bytes (on an equal prefix the shorter script first);
  parts by `partIndex`. Entries are split in that order into parts of at most `VOUCHER_SETTLEMENT_MAX_LIST_ENTRIES`
  (200).
- **listHash** of a part = SHA-256(`ZSAT-VOUCHER-SETTLEMENT-LIST-v1\0` || u32le `k` || u32le `partIndex` || u32le
  entry count || for each entry: u16le script length || script bytes || u32le `N` || u64le `amountSats`), lowercase
  hex. Vector: period 2, part 0, entries (`0014` + 20 x `11`, 3, 14,700) and (`5120` + 32 x `22`, 1, 4,700) hash to
  `e88093cdcc28db131e5fc19bca4aad7cef41da92e6b650a21df8061722e717a9`. Functions: core
  `rules/voucher-settlement-list.mjs`.
- **Excluded rule.** A script with `N >= 1` that is not an allowed payout script (P2WPKH, P2WSH, P2TR) is listed in
  `excluded` with reason `PAYOUT_SCRIPT_NOT_ALLOWED`; an `N` above u32 with `VOUCHER_COUNT_EXCEEDS_U32`. Excluded
  vouchers still advance `vouchersSettled`: they are never paid and the matching BTC stays in the voucher wallet.
  STAKE already requires an allowed payout script, so `excluded` is empty in practice; the field is defensive.
- **Payout disabled.** `paid`, `paidTxid`, `paidHeight` and the stake `vouchersPaid` never change until payout
  (PAYOUT_RECORD checks and marking parts paid) is enabled at a future activation height.
- **Group.** `voucher-settlements` is a sparse group appended at the end of the group list (labels
  `ZSAT-STATE-v2/voucher-settlements/{path,leaf,node,empty}\0`); its empty root is in the table below. Full and
  incremental root paths read the same records.

### M5 voucher settlement schedule and stake leaf counters (v1 pre-signet, 2026-11-12)

- **Stakes leaf.** STAKE registration initializes four decimal-string counters, so every `stakes` sparse leaf has one
  shape from registration on: `vouchersOwed` (vouchers credited to the stake), `vouchersSnapshot` (`vouchersOwed` at
  the latest settlement snapshot), `vouchersSettled` (vouchers already included in some period list) and
  `vouchersPaid` (vouchers paid; fixed at `"0"` until payout is enabled). All start at `"0"`. Relay crediting of a
  LIST or TRANSFER only increments `vouchersOwed`. The leaf is the whole stake record minus DIGEST history on both the
  full and the incremental root path. Every root with a registered stake changes; roots without stakes do not.
- **Schedule.** With `M` = the network's `mintStartHeight`, `P` = `VOUCHER_SETTLEMENT_PERIOD_BLOCKS` (1,008) and
  `C` = `VOUCHER_SETTLEMENT_CONFIRMATIONS` (6), period `k >= 1` seals at `S_k = M + k x P` and snapshots at
  `T_k = S_k - (C - 1)`; a voucher credited at or before `T_k` has at least six confirmations at `S_k`. Regtest
  period 1 snapshots at 1,003 and seals at 1,008; signet (`M` = 330,580) at 331,583 and 331,588. Each period list
  holds only the vouchers newly matured in it (snapshot `k` minus snapshot `k-1`); nothing rolls over. The heights are
  computed by `voucherSettlementSealHeight`, `voucherSettlementSnapshotHeight` and `voucherSettlementEventsAtHeight`
  in `rules/voucher-settlement-schedule.mjs`. Snapshot, seal and the settlement record group are not applied yet.
- **Constants** (core `params/consensus.mjs`): `VOUCHER_SETTLEMENT_CONFIRMATIONS` = 6,
  `VOUCHER_SETTLEMENT_MIN_VOUCHERS` = 1, `VOUCHER_SETTLEMENT_MAX_LIST_ENTRIES` = 200,
  `VOUCHER_SETTLEMENT_LIST_DOMAIN` = `ZSAT-VOUCHER-SETTLEMENT-LIST-v1\0`, `VOUCHER_SETTLEMENT_RECORD_VERSION` = 1.

### Freeze signet MINT start height (v1 pre-signet, 2026-11-03)

- Signet `mintStartHeight` is 329,320, supplied by the coordinator from VPS signet tip 329,248 plus a 72-block margin.
  The value may only change by coordinator decision. Mainnet remains unfrozen.
- This changes only the signet parameter; regtest parameters and M3 v19f / M4 v26 roots remain unchanged.

### Fix MINT start and close heights (v1 pre-signet, 2026-11-02)

- Each public network freezes its `mintStartHeight` before launch; MINT is rejected below that height before other MINT
  payload checks. The mint close height is committed at the start block even if no MINT is accepted in the window.
- Replay starts at the MINT start block, with the follower checkpoint at the preceding block. Wallets only build MINT
  when the next block reaches the start height; an unofficial earlier commit can still be spent, but has no referral
  binding because replay cannot recover its payer.
- M3 v14 and M4 v16 roots remain unchanged.

### Require segwit v1 prevouts for payload carriers (v1 pre-signet, 2026-11-02)

- Market and MINT extraction records the input index that supplied the unique inline payload. Replay resolves that
  input's prevout and accepts it only when the scriptPubKey is exactly `5120` followed by 32 bytes (segwit v1).
  Missing or out-of-range indexes and other witness versions reject the whole transaction with the fixed reason
  `payload carrier input must spend a segwit v1 output`. Python extraction reports the index without interpreting
  prevouts; both replay paths apply the same JS script predicate.
- Shared carrier vectors now include prevout scripts and cover a forged inline payload on a segwit v2 output. The
  M3 v14 and M4 v16 replay roots remain unchanged.

### Remove pre-v1 historical replay paths (v1 pre-signet, 2026-11-02)

- Formal replay accepts only current payload versions and current verification keys. Historical payload decoders,
  replay switches, pre-08b1/pre-08c key selection, and witness/annex payload carriers are removed.
- M1 closeout-e, M3 v9/v10, and the earlier M4 chain remain archived as vectors and fixtures; automated replay
  evidence now covers only M3 v14 and M4 v15. Their expected roots are unchanged.


### M5 voucher settlement 1/3 (v1 pre-signet, 2026-11-01)

- TRANSFER may include `relayNodePayoutScriptHex`. Its canonical script bytes are appended to the TRANSFER hbody
  preimage under the fixed `ZSAT-TRANSFER-RELAY-v1` tag. Existing transactions without the field keep their old hbody.
  The circuit and verification key are unchanged because hbody remains the existing public input.
  From 2026-11-12, a TRANSFER with `creditsSpent > 0` and no `relayNodePayoutScriptHex` is invalid with the fixed
  reason `TRANSFER spends voucher credits without a relay node` (the same single rule as LIST); a self-paid TRANSFER
  spends zero vouchers.
- REDEEM (type 12) remains reserved and disabled. `redeemVouchers` is removed. Voucher batches no longer expire;
  `voucher_expiry_blocks`, batch `expired` values, and expired-voucher counters are removed.
- Voucher debit is wallet policy: `requiredVouchers(vsize, feeRateSatPerVb)` rounds up using the 4,000-sat
  `VOUCHER_FEE_COVER_SATS` constant, with a minimum of one. TRANSFER and LIST wallet builders bind the actual
  `creditsSpent` into their proof statement. The validator records that value against the active, non-DEVIANT node
  named by the bound relay payout script (TRANSFER, and LIST from 2026-11-12; before that LIST used
  `nodePayoutScriptHex`); absent/inactive/DEVIANT nodes
  receive no voucher accounting although the proven debit remains spent.
- No existing replay-root vector changes because the historical vectors contain no relay payout accounting fields.
  A confirmed TRANSFER or LIST that credits a node changes that node's `stakes` sparse leaf in state root v2; market
  undo restores the prior leaf. Tests assert TRANSFER root change and exact restoration.

### M5 voucher settlement 2/3 (v1 pre-signet, 2026-11-01)

- `VOUCHER_BUY` is payload type 14, the next unused type after `PAYOUT_RECORD` 13. Its canonical body encoding is 2;
  fields are count (u32), paymentSats (u64 informational minimum), paymentOutputIndex (u32), buyerPk (field), buyerViewPkHex (32 bytes), and buyerCiphertextHex
  (176 bytes), followed by the shared hbody and envelope metadata. The hbody commits every output, the envelope,
  and all buyer note fields. The proof circuit and verification key are unchanged.
- Counts are 1 through `MAX_VOUCHERS_PER_BUY` (100). A purchase is rejected at or before the recorded mint close height;
  after close, only the output at `paymentOutputIndex` is checked; it must pay at least count x `VOUCHER_PRICE_SATS` to either pinned voucher payout script. `paymentSats` is retained for compatibility and is not matched to the output amount.
  The actual payment may exceed the minimum and the excess is not refunded.
- The voucher note has value zero and credits equal to count. Its rho uses the shared MINT rho derivation with the fixed
  `ZSAT-VOUCHER-BUY-RHO-v1\0` domain, transaction id, and output index zero. Wallet scanning uses the chain transaction id. The buyer spend secret uses the separate
  `ZSAT-VOUCHER-BUY-v1\0` seed derivation domain; the viewing key index comes from `allocateViewKeyIndexes`.
- A confirmed buy appends its note commitment to the note tree, which changes state root v2. Existing replay-root
  vectors do not change because they contain no VOUCHER_BUY transactions. Market undo removes the appended note;
  the reorg-boundary test checks restoration to the exact pre-block root.
- Regtest hot payout uses a test-only key in `fixtures/m5-voucher-buy`; signet uses the fixed operator address and its
  private key remains outside the repository. Mainnet hot payout parameters are empty until set offline.

### CLAIM referral payout registration and digest adjudication (v1 pre-launch)

CLAIM v3 may include the optional `referrerPayoutScriptHex` standard Bitcoin script. It is encoded as field key id
96 whose value uses the hex byte-string encoding (tag 9, u16 little-endian byte length, then script bytes). The
field is part of `claimPayloadHash`. A CLAIM that carries it must claim records of exactly one owner; successful
replay registers the script under that **proven owner** (the claim_owner `ownerId`), never under the caller-chosen
`ticket.ownerPk`. An owner with no payout script registers one. An owner that already has one may change it, but
not within `REFERRER_REGISTRATION_GRACE_BLOCKS` (144) blocks of its registration or its last change; a CLAIM that
tries is invalid as a whole. After a change, a BUY may still pay the previous script for the same number of blocks.
Naming the script already registered changes nothing but the sequence below. A script that an active stake uses
as its node payout script is refused in every case. Each accepted CLAIM of this kind advances `payoutSeq` (see
"CLAIM payout registration sequence").
The registration-only form has empty `records`, exactly one `claim_owner` proof, and a standard payout script. It
uses the v3 ticket and fee fields; those fields create no note or entitlement. The following v2 statement hash is
archive evidence only, not a current golden vector: records `[]`, ticket `{ownerPk:"25",buyerKeyIndex:"4",commitment:"101"}`,
fees `{feeSats:2200,feeOutputIndex:2}`, and script `0014` followed by `ab` × 20 is
`4636617354838991173026590354156152711327688164426617606520041840866965058407`.
Referral eligibility (option R, coordinator 2026-10-30): an accepted MINT records its buyer ownerPk as eligible with no
payout script. A MINT referral to an eligible ownerPk mints the reward note to that ownerPk, so MINT-time referrals work
before any CLAIM and only the key holder can spend the reward; naming one's own ownerPk is SELF. A BUY pays the referral
share only to an eligible referrer with a registered payout script; otherwise it uses the no-referrer payout and stays
valid. A successful BUY also makes its buyer ownerPk eligible when the gross price of all lots that one BUY
transaction buys reaches at least 100,000 sats. The buyer may then register a payout script through the
registration-only CLAIM form; the BUY itself does not register a payout script. Separate BUY transactions do not
combine to meet the threshold.

For each digest height, DEVIANT is determined by comparing each accepted node root with this validator's
`computedStateRootHistory`. Root majorities do not adjudicate correctness. Digest disagreement never pauses
trading; wallets may use `getDigestWarnings` to report when every reported root disagrees with the local root.
Active-node opening counts exclude stakes marked DEVIANT by this comparison. A payout script may be staked again
after its earlier stake's UNSTAKE has completed.

### BUY satoshi allocation (v1 pre-launch)

For each BUY, calculate the node percentage and the referrer (or configured no-referrer wallet) percentage
independently using integer division, rounding each down to whole satoshis. A formal network must configure its
designated no-referrer wallet; without one, formal config validation and BUY construction fail. The seller receives the remainder of the
trade gross, so seller + node + referral/designated-wallet outputs equal gross exactly. If a referral output is
below dust, its amount is merged into the node output and the seller remainder is calculated after that merge.
The fixed buyer fee and anchor refunds are additional payments outside gross; they do not reduce the seller's
remainder. Wallet quotes and consensus validation use the same core quote function.

### Note-root reference window (v1 pre-launch)

The state includes the known note-root history and drops roots older than 2,016 blocks. The 2,016-block limit is
the existing consensus unstake-delay horizon; it bounds accepted proof history to the same maximum reorg horizon.
The current note-tree root remains valid for as long as it remains current, even if no new note commitment is added
for more than 2,016 blocks. On a root transition, the prior current root's last-current height is recorded; it expires
after the same 2,016-block window. This prevents a quiet chain from losing its only usable root.
This state addition changed the replay roots:

| Replay                      | Before root-history revision                                       | After root-history revision                                        |
| --------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------ |
| M1 `fixtures/h2/closeout-e` | `b98d22ac3675eb2cec87e6a12153da2b3115d8b1afc638bd8f41cc11ac2846f8` | `baf53d431505c51a5852622cfc33582dc638503757b74bdb20e6edde660642e4` |
| M2 final mini-chain         | `8a66a488b83e708fab8cb0962433b10909a4bdfaa5de0513efb8382e3442b7e7` | `b24ecb97b7aa7e34b726b70f7904242e4358182e6406dadd55f5936ee32a9a2a` |

Full roots are recorded in [STATE-ROOT.md](../../docs/STATE-ROOT.md), and `check-replay-roots` asserts all three
fresh-process replays per chain.

### Supply-accounting revision (v1 pre-launch)

Replay now records locked atomic value, moves LIST seller burns from circulating to burned, and moves STAKE/UNSTAKE
amounts between circulating and locked. Each block asserts that minted atomic value equals pending claims, circulating,
burned, and locked balances. The additional `shieldedPoolAtomic` is a subset of circulating supply and is checked to
remain between zero and circulating value. Verified note issuance adds to it; LIST and STAKE public outputs debit it
before accepting those transactions. It is committed to both state-root projections. This changed the state roots from M1 `baf53d431505c51a5852622cfc33582dc638503757b74bdb20e6edde660642e4`
to `eba9b2a17ab298a2982131ee96c82d237300efaa6372710022343c000b2d145a`, and M2
`b24ecb97b7aa7e34b726b70f7904242e4358182e6406dadd55f5936ee32a9a2a` to
`70f771baebc8c17757a5e3761ae191dc8e50975c05d74c72b5465069bc0a96a3`. See [STATE-ROOT.md](../../docs/STATE-ROOT.md).

### Note-root current-age correction (v1 pre-launch)

The current note-tree root remains valid while it remains current. When a root is replaced, its last-current block
height starts its 2,016-block expiry window; this prevents a quiet chain from expiring its only usable root. The
state-root history therefore changes at root transitions. M1 changed from
`eba9b2a17ab298a2982131ee96c82d237300efaa6372710022343c000b2d145a` to
`9ee18915ba5ca55f332104bb31d4dfdf975ad252ae592305e5752d38c03c4a98`; M2 remains
`70f771baebc8c17757a5e3761ae191dc8e50975c05d74c72b5465069bc0a96a3`. See [STATE-ROOT.md](../../docs/STATE-ROOT.md).

### Canonical BUY and buyer key index

The only formal v1 BUY is body v3 with an ordered `anchors` list of 1–20 lots, including single-seller purchases.
S1 semantics merge the fixed buyer fee into the node-fee output; S3 uses `buyerKeyIndex` instead of buyer recognition
ciphertext. Legacy single-listing/body-v2 and standalone S1/S2/S3 variants are history-only.

`buyerKeyIndex` is a uniformly random u64 little-endian value generated by the wallet CSPRNG. The index is a public
per-transaction derivation input; the public one-time key is visible on chain. Neither value alone identifies the
wallet or reveals its seed. Reusing an index with the same seed would link those outputs, so wallets must never reuse
an index; this is a wallet rule, not a consensus uniqueness rule. For `n` generated values, collision probability is
approximately `n²/2⁶⁵`; wallets detect a local collision and redraw. Recovery scans public transaction records,
derives `pk = derive(seed, index)`, compares it with the on-chain public key, and reconstructs the used-index set.

The u32 index was changed to u64 before signet, with `rule_version` remaining `1`. The wider index has 64 random
bits, reducing collision probability while not adding global uniqueness state or a consensus rejection rule.

### Buyer-index vsize reference

For the CLAIM u64 upgrade, each M2 payload was measured again by widening only its ticket index from u32 to
little-endian u64 in the recorded Core regtest transaction, retaining its fixed witness carrier capacity. The four
bytes of payload growth stayed inside the existing padded carrier, so Core vsize did not change:

| CLAIM records | Payload bytes u32 → u64 | Carrier capacity | Reveal vsize | Package vsize |
| ------------: | ----------------------: | ---------------: | -----------: | ------------: |
|             1 |               507 → 511 |      1,440 bytes |       499 vB |        652 vB |
|             5 |               795 → 799 |      2,560 bytes |       786 vB |        939 vB |
|            20 |           2,766 → 2,770 |      5,120 bytes |     1,442 vB |      1,595 vB |
|            50 |           4,035 → 4,039 |      7,040 bytes |     1,934 vB |      2,087 vB |

The source M2 package values are from
`fixtures/m2-encoding-freeze/run-2026-10-29-m2-json-binary/json-binary-vsize-results.json`; post-upgrade reveal
sizes were rechecked with Core `decoderawtransaction` on the same transaction shells.

BUY sizes were remeasured with Bitcoin Core `decoderawtransaction`, replacing only the carrier payload in the
recorded M2 transaction shells. The M2 one-seller baseline was 501-vB reveal / 654-vB package, including its
153-vB commitment. Current canonical BUY payloads on that exact shell are:

| BUY case   | Payload bytes | Reveal vsize | Package vsize | M2 comparison                      |
| ---------- | ------------: | -----------: | ------------: | ---------------------------------- |
| 1 anchor   |           253 |       492 vB |        645 vB | M2 501 / 654 vB; −9 vB             |
| 5 anchors  |           565 |       571 vB |        724 vB | No matching M2 anchor-count sample |
| 20 anchors |         1,735 |       865 vB |      1,018 vB | No matching M2 anchor-count sample |
| 50 anchors |             — |     rejected |      rejected | Exceeds `MAX_BUY_LOTS = 20`        |

These are carrier-size probes on the same 1-seller shell; the 5- and 20-anchor probe shells retain the M2 outputs
and are not broadcastable transactions. A 3-anchor multi-seller vector (409 payload bytes) on the recorded M2
two-seller shell measured 663-vB reveal / 816-vB package; its M2 baseline was 658 / 811 vB. The probe uses a
different anchor count from that shell, so it is a size comparison rather than a same-intent fee comparison.

Before the first public network (signet) starts, rule revisions are made within v1 and recorded here. After signet
starts, any encoding or rule change must bump the format version or `rule_version`.

### v1 pre-launch revision (2026-10-28)

`rule_version` stays `1`. No public network had launched and no production data was on chain, so no prior v1 data
needed compatibility handling. The following rules were tightened:

- Every formal transaction body has a per-type field allowlist with required fields and declared value types.
  Unknown fields, the `ffff` unknown-key escape and free-form strings are rejected.
- Decoders cap payload size, nesting depth (four levels) and array lengths. A payload over any cap is invalid.
- Formal paths reject MINT body v3. Historical MINT v3 records are retained only in archived fixtures and are not decoded or replayed.
- One protocol type table covers all payloads. Reserved ids (PAY, DEPLOY, REDEEM, PAYOUT_RECORD) are rejected.
- The state root uses the canonical `ZSAT-STATE-v1` serializer ([STATE-ROOT.md](../../docs/STATE-ROOT.md)) instead of
  `JSON.stringify` with locale-sorted keys.

### 08a3 review revision (2026-10-30, pre-signet)

- Q2: only BUY transactions whose gross amount passes `validateMinimumBuyTotal` count toward the three-sale price
  evaluation threshold and weighted median. The 100,000-sat per-lot minimum remains a defensive LIST rule.
- Q3: at an exact half-weight boundary, the weighted median selects the adjacent price closest to the current price;
  if both sides are equally distant, the current price remains unchanged. Price movement remains capped at one tick.

State roots before and after the revision (baseline commit `3061e2c`):

| Chain                                                      | Old root         | New root          |
| ---------------------------------------------------------- | ---------------- | ----------------- |
| M1 `fixtures/h2/closeout-e`, 1,043 blocks, archived  | `6820df06…25e5`  | `b98d22ac…2846f8` |
| M2 final mini-chain, 589 blocks, strict mode               | `27729e6b…d7373` | `8a66a488…42b7e7` |

The full roots are listed in [STATE-ROOT.md](../../docs/STATE-ROOT.md).

### Market opening threshold, fallback and divergence pause (project decision, v1 pre-launch)

- `MIN_VALID_NODES_TO_OPEN` is lowered from 20 to 10 valid staked nodes (still followed by `OPEN_WARMUP_BLOCKS` = 144).
- Fallback: from `mintCloseHeight + MARKET_OPEN_FALLBACK_DELAY_BLOCKS` (1,008 blocks, about one week) on, a market that
  is still closed needs only `MIN_VALID_NODES_TO_OPEN_AFTER_FALLBACK` = 1 valid staked node, again followed by the
  144-block warmup. Before the mint closes there is no fallback. An opened market never closes.
- `MIN_ACTIVE_STAKES_FOR_DIVERGENCE_PAUSE` = 4: a DIVERGED digest height (no two-thirds root) pauses trading only when
  at least 4 stakes are active; with fewer it is advisory. The rule is exposed as `divergencePausesTrading(record)` and
  reads the digest record; it does not change the digest record or the state root.
- Archived M1 and M3 roots and accepted counts are unchanged; current replay checks cover M3 v14 and M4 v15.

### Transfer output rho bound to input nullifiers (audit M1, 08b1, v1 pre-launch)

The transfer circuit (also used by LIST and STAKE) now constrains each output rho:
`rhoOut[i] = Poseidon(TRANSFER_RHO_OUT_DOMAIN, nf0, nf1, i)` with `TRANSFER_RHO_OUT_DOMAIN = 6508617716810206809`
(the next value after the five note rho domains above) and `nf = Poseidon(sk, rho, 7)`. Because nullifiers are unique,
two transfer outputs can never share a rho, so a spender can no longer create two notes that collide on one nullifier.
Provers derive the rhos with `deriveTransferOutputRhosForInputs`. Wallets still keep only the larger of two owned notes
with the same rho (`selectSpendableNotesByRho`), which covers notes from older proofs. This changes the circuit and its
verification key; proofs made with the previous key no longer verify.

## Golden vectors and checks

`test/payload-envelope.test.mjs`, `test/groth16-proof-binary.test.mjs`, and the payload-specific tests exercise validator/browser byte equality, round-trip parse equivalence, malformed headers, truncation, trailing bytes, and invalid proof encodings. The current fixtures under `fixtures/` are the canonical transaction inputs used by these tests.

### BUY body v3 and random u64 buyer indexes (v1 pre-launch)

Formal BUY has one encoding: body v3, ordered `anchors` (1–20, including one seller), S1 fixed-fee merge, and S3
`buyerKeyIndex`. The variant selector and older single-listing/body-v2 or standalone S1/S2/S3 encodings are removed
from formal paths; only the history adapter may decode legacy bytes. `buyerKeyIndex` and CLAIM ticket indexes are
u64 little-endian. Wallets draw uniformly with CSPRNG, redraw local collisions, and reconstruct used indexes during
seed recovery; consensus does not enforce global index uniqueness or keep index state. See “Canonical BUY and buyer
key index” above for privacy details. `rule_version` remains `1`.

The clarified expiry boundary keeps a replaced root valid through the 2,016th block and expires it on the 2,017th.
The M1 root changed from `9ee18915ba5ca55f332104bb31d4dfdf975ad252ae592305e5752d38c03c4a98` to
`ff1b25935fa29f2bdbfea7f8e9bfdb3b68d0ca4be2167aad9e2ee9037bdf50f2`; M2 remains
`70f771baebc8c17757a5e3761ae191dc8e50975c05d74c72b5465069bc0a96a3`. This changes only the boundary at the
existing 2,016-block root-history window; economic parameters and BUY/CLAIM index uniqueness consensus rules do not
change.

### DIGEST signature revision (M3 T1, 2026-10-29)

`rule_version` remains `1`. DIGEST signatures now use domain `ZSAT-DIGEST-v2` and cover the complete signed
checkpoint, serialized as `stakeTxid || height:u32le || running_version:u16le || signal.V:u16le ||
signal.H:u32le || signal.rule_hash:32 bytes || state_root:32 bytes`; SHA-256 of that preimage is signed with BIP340.
Changing any checkpoint or signal field invalidates the signature. The DIGEST golden vector was re-signed and its
encoded bytes updated. This does not change M1 or M2 state roots.

### Refund note rho listing binding (M3 closeout H2, 2026-10-29)

Refund-note `rho` now binds `(spendingTxid, listingTxid, lotIndex)`, using the existing
`market.refund_rho_domain`. Previously, two lots with the same index refunded by the same spending transaction
could derive the same `rho` when they belonged to different listings. The domain label is unchanged. Neither
checked replay chain contains a refund, so this change does not affect either existing chain root.

### DIGEST height containment (v1 pre-launch)

`rule_version` remains `1`. A DIGEST must name a state-root height strictly less than its containing block height.
The containing block's state root does not exist until block processing finishes, so an equal-height claim cannot be
verified and is rejected. M1 and M2 roots below are archived vectors; current three-process replay checks cover M3 v14 and M4 v15.

### Upgrade signaling and wallet quiet period (M3, v1 pre-launch)

`rule_version` remains `1`. Upgrade signals are the complete DIGEST tuple `(V, H, rule_hash)`; the all-zero tuple
does not signal. Normal proposals use a 1,008-block window and 1,008-block activation delay, with `H >= first
signal height + 2,016` and a 9,000-bps threshold. Emergency proposals use a 144-block window and 144-block delay;
`H` equals the first signal height plus 144 window blocks plus 144 activation-delay blocks (`+288`), with a
7,500-bps threshold. Multiple proposals may signal concurrently in each channel; a stake's latest signal counts
for only one proposal. A lock cancels other signaling proposals in its channel with `CANCELLED_BY_LOCK`; an
emergency lock cancels all signaling normal proposals with `CANCELLED_BY_EMERGENCY`. Each channel permits at most
eight signaling proposals. A proposer may have only one signaling proposal per channel at a time, so a node with
a normal proposal can still initiate an emergency repair. After failure, it cannot propose again in that channel
until 1,008 blocks after the failure height; the proposer may still vote during cooldown. Failed `(V, rule_hash)`
pairs cannot be proposed again. Final votes count the active stake set at the
window end and use integer ceiling division for the threshold. Proposal states, proposer stake, latest signals,
and cooldown records are committed to the state root and reconstructed by replay after a reorganization. Due
proposals settle emergency first, then normal, with proposal ids ordered by UTF-8 bytes within each channel.

### Concurrent upgrade proposals and proposer cooldown (M3 H6, v1 pre-launch)

`rule_version` remains `1`. This supersedes the prior one-proposal-per-channel rule. Proposals are keyed by
`(channel, V, H, rule_hash)` and each has its own first-signal window. One stake's newest signal is the only one
counted, across all proposals. The first valid signaling stake is recorded as proposer; it can have only one
signaling proposal per channel at a time. This lets a normal proposer initiate an emergency repair (coordinator
decision, 2026-10-29; v0.4 item 5 applies the same rule independently to each channel). A failed proposal starts a
1,008-block channel cooldown: failure height `F` prohibits
new proposals through `F+1,007`, and permits one at `F+1,008`. Each channel has an eight-proposal signaling cap.
Locks cancel other signaling proposals in the same channel; emergency locks also cancel all signaling normal
proposals. At a shared settlement height, emergency proposals settle before normal proposals, then proposal ids
are ordered by UTF-8 bytes. Proposer, proposal status, latest vote, and cooldown state are state-rooted for replay.

### Launch phases (mainnet and its rehearsal)

In block `h` a decodable payload that is neither a MINT nor a registration-only CLAIM (no records) is refused with
`<TYPE>: not open before phase two` unless the rule version active at `h` is 5 or higher, the opening height is set, `h`
is at or above it, and `h` is above the mint close height. The last mint block, by sell-out or by timeout, therefore
never holds an accepted phase two payload. The check runs before the rule version check and every proof check. A refused
payload changes no state.

The opening height is a parameter of each of the two networks (`phaseTwoOpeningHeight`, unset at launch: phase two never
opens). It is not in the state root; nodes report it in `/status` and `/status-view` as `launchPhase`. Rule version 5
(`phaseTwoRuleVersion`) is not implemented yet. Version 4 is phase one alone and refuses every phase two type, whatever
the opening height.

### The rehearsal network

`rehearsal` runs mainnet's launch rules on Bitcoin signet, where coins have no value: genesis rule version 4, the launch
phases, the `btc-10pct` mint referral and every amount. Its parameter tables are mainnet's with these differences, and no
others (`test/rehearsal-network.test.mjs`):

- the MINT lasts 1,008 blocks (about 7 days) instead of 12,096;
- its MINT start height (336,130), treasury, voucher pool, voucher hot payout, no-referrer payout and anchor signing key
  are its own. Mainnet and the rehearsal each refuse a value that belongs to any other network;
- its proof keys are its own. The project made them alone and could forge proofs with them; mainnet refuses them;
- its HRPs are `pzsat`, `pzref` and `pzsnodesecret`, and its Bitcoin addresses start with `tb1`.

The rehearsal and the signet network read the same Bitcoin blocks. A transaction made for one is refused on the other:

| Type                       | What ties it to its network                                     |
| -------------------------- | --------------------------------------------------------------- |
| MINT                       | the treasury script, and the MINT body version                  |
| CLAIM                      | the network name in the statement hash the owner proof is for   |
| VOUCHER_BUY                | the voucher pool and hot payout scripts, and nothing else       |
| TRANSFER, LIST, STAKE      | the note root, and the proof keys                               |
| BUY, CANCEL                | the spent listing anchor                                        |
| DIGEST, UNSTAKE            | the stake's transaction id                                      |

None of this relies on the two networks' rule versions being different (`test/rehearsal-isolation.test.mjs`). For
VOUCHER_BUY the two networks must therefore never share a payout script.

### Proposal version floor (rule version 4)

From rule version 4 on, a DIGEST opens a new proposal only when its V is above the rule version active at the confirming
block. A DIGEST with a lower or equal V stays valid, removes the stake's previous vote and opens nothing. Voting for a
proposal that is already signalling is not affected. Versions 1 to 3 have no such check.

### Upgrade proposal opening under rule version 3

From the H of rule version 3 (`docs/rules/zsat-rules-v3.md`; project decision), a DIGEST whose signal matches
no signalling proposal opens one only when:

- its stake is still active when the DIGEST is processed: no UNSTAKE of that stake confirmed before the DIGEST in
  chain order (in an earlier block, or earlier in the same block); an UNSTAKE later in the same block does not undo
  the opening;
- no FAILED proposal has the same V, H and rule_hash (in either lane); before version 3 any FAILED proposal with the
  same V and rule_hash blocked it;
- the stake has no other signalling proposal in the lane and is past its cooldown in the lane, as before;
- the lane has fewer than eight signalling proposals, except that during the guardian period a stake whose node
  signing key is the anchor key is not held to this cap while no signalling proposal in the lane was opened by a
  stake with the anchor key. A lane therefore holds at most nine signalling proposals during the guardian period.

The rule version active at the confirming block decides which checks apply, so every proposal opened before version
3's H, including the one that activates version 3, was opened under the earlier checks. A refused DIGEST is still a
valid DIGEST: it removes the stake's previous vote and records nothing else, as before.

### Emergency activation height clarification (M3, v1 pre-launch)

`rule_version` remains `1`. Emergency activation now uses the same first-signal-based formula as the normal
channel: `H = first signal height + EMERGENCY_SIGNAL_BLOCKS + EMERGENCY_ACTIVATION_DELAY = +288`. The signal
window occupies the first 144 blocks (`first` through `first + 143`); the next 144 blocks are the complete
activation delay, and `H` is the first block after that delay. Therefore `+287` and `+289` are invalid, while
`+288` is valid. This corrects the previous last-window-block-based `+287` wording; M1 and M2 roots are checked
by the replay verification in `npm run check`.

The 12-block quiet period is a wallet rule only: wallet construction of LIST, BUY, and TRANSFER is paused in the
half-open interval `[H - 12, H)`. Consensus does not reject transactions because of this interval. MINT, CLAIM,
and CANCEL are not paused. Wallet API enforcement is deferred to M7.

### Market opening price decision (project decision)

The opening price is the price of the stage containing the last minted share. When the entire schedule is sold,
the last stage price is 40 sats/ZSAT. If no share was minted, opening price is
`OPENING_PRICE_FALLBACK_SATS_PER_ZSAT = 10` sats/ZSAT.

### Note rho domains and commitment separation

The note commitment has the canonical Poseidon shape `Poseidon(asset, value, credits, owner, rho)`. Its `rho` is
derived using the following distinct consensus domains from `config.json`:

| Use                            | Config field               |          Domain value |
| ------------------------------ | -------------------------- | --------------------: |
| MINT buyer and referral reward | `mint.rho_domain`          | `6508617716810206804` |
| Market refund note             | `market.refund_rho_domain` | `6508617716810206805` |
| BUY note                       | `market.buy_rho_domain`    | `6508617716810206806` |
| UNSTAKE refund note            | `nodes.unstake_rho_domain` | `6508617716810206807` |
| CLAIM merged ticket            | `mint.claim_rho_domain`    | `6508617716810206808` |

All five values are distinct and the test suite asserts both their assignments and uniqueness. MINT buyer and
referral rho values share the MINT domain but use different output indexes. The rho derivation is already
domain-separated before rho enters the fixed commitment input tuple, so adding a second tag to the commitment
would not distinguish these sources further; it would change the commitment format and circuit statement.

### MINT lifetime referral (v1 pre-launch)

MINT referral rewards are private ZSAT entitlements, not BTC outputs. The first valid MINT binds the payer script to
its eligible referrer. On later MINTs, the bound referrer receives `REFERRAL_REWARD_ATOMIC_PER_SHARE` per allocated
share whether the payload omits a referrer, repeats the same referrer, or supplies a different referrer; later input
is ignored and cannot change the binding. Unbound payers continue to use the existing first-write binding rule.

### Listing node payout commitment (v1 pre-launch, superseded 2026-11-12)

Superseded by "LIST node assignment" below: the seller no longer commits a node. BUY still pays each node-fee output
to the script recorded on its listing, now the script fixed by assignment when the LIST confirmed.

### LIST node assignment (signet reset rule, 2026-11-12)

**Payload.** LIST has no `nodePayoutScriptHex`. Validation rejects a LIST record that carries the key with the fixed
reason `LIST must not carry nodePayoutScriptHex; the market node is assigned when the LIST confirms` (replay reports
it as an invalid ZSAT payload). The optional `relayNodePayoutScriptHex` has exactly the TRANSFER rule: an allowed
payout script (P2WPKH, P2WSH or P2TR) in canonical lowercase hex, appended to the hbody preimage under the same
`ZSAT-TRANSFER-RELAY-v1` tag and length prefix, after the LIST note-ciphertext section (which no longer contains a
node script). It only names the node credited with the LIST's `creditsSpent` vouchers, as for TRANSFER; it has no
effect on node assignment or on BUY. A LIST with `creditsSpent > 0` and no `relayNodePayoutScriptHex` is invalid
with the fixed reason `LIST spends voucher credits without a relay node`, so LIST vouchers are never consumed without
a node to credit (TRANSFER has the same rule with the reason `TRANSFER spends voucher credits without a relay node`). LIST terms no longer check any node.

**Candidates.** When a LIST is accepted in block H, the candidates are `getValidMarketNodes(nodeLedger, H-1)`: one
entry per stake record (two stakes with the same payout script are two candidates), each with its `stakeTxid` and
payout script. Replay takes this snapshot before any transaction of block H, so a STAKE, DIGEST, UNSTAKE or DEVIANT
change inside block H does not change the candidates of a LIST in block H. A stake that first becomes valid at
height H is a candidate only for LISTs from block H+1. Voucher crediting judges the relay node's validity with block H's
in-block state at the LIST's position, while assignment uses the H-1 snapshot; the two deliberately use different
reference points.

**Selection.** `assignListingNode` sorts candidates by `stakeTxid` (lowercase 32-byte hex, byte order ascending,
which equals lexicographic order of the fixed-length strings); each candidate has equal weight and duplicate
identifiers are invalid input. The domain tag is the UTF-8 bytes of `ZSAT-NODE-ASSIGN-v1` followed by one NUL byte
(`00`), defined as `NODE_ASSIGNMENT_DOMAIN` in core consensus parameters. Compute SHA-256 over exactly
`domain || blockHashInternal[32] || listingTxidInternal[32]`, with no lengths, separators, or trailing bytes. The two
hash inputs are canonical lowercase 64-character hex strings in Bitcoin RPC/display order; decode each to 32 bytes,
then reverse those bytes for Bitcoin's internal hash byte order before appending them. The block hash is the
block-header hash of the confirming block H (never a merkle root, timestamp, coinbase or other field). Interpret the
32 output bytes as one unsigned 256-bit **big-endian** integer; its remainder modulo the candidate count `n` is the
zero-based index into the sorted array. Integer remainder is exact; no rounding occurs. A LIST in a block whose
hash is unavailable is a chain sync error, never a rejected LIST.

**No candidate.** For `n = 0` the function returns `{ index: null, node: null }`. The LIST stays valid and records
`assignedStakeTxid = null` with `nodePayoutScriptHex = NETWORK_MARKET_PARAMETERS[network].noReferrerPayoutScriptHex`
(the project's 5% no-referrer script), so its BUY node fee goes there.

**Recorded fields.** The listing stores `assignedStakeTxid` (the selected `stakeTxid`, or null) and
`nodePayoutScriptHex` (that stake's payout script at assignment time, or the fallback). Both are fields of the
`["listing", listingId]` leaf of the `lots` state-root group, in the full and the incremental projection alike, and
roll back with the listing on reorg; re-applying a different block H reassigns from that block's hash. BUY reads
`listing.nodePayoutScriptHex` exactly as before and does not re-check whether the assigned node is still valid, so a
node that unstakes or becomes DEVIANT after the LIST is still paid by BUY.

**Manipulability.** The seed uses block H's own header hash, not an earlier block's: an earlier hash is known before
broadcast and would let a seller grind LIST txids offline to choose a node. A seller cannot know H's hash when
signing, so changing the outcome requires a CANCEL and a new LIST after confirmation, paying fees each time, with
about `n` attempts expected to reach one chosen node among `n`. A seller may CANCEL and relist to redraw the
assignment; the cost is the LIST's burn (if any) plus miner fees, which is accepted. A miner can influence the result
only by withholding or re-mining a found block, which forfeits that block's reward. Collusion between a seller and a
miner is the residual risk.

### Input prevout availability and replay start (v1)

Input amounts must come from the replayed UTXO view or chain-supplied prevout data. If any non-coinbase input has no
known prevout amount, replay stops with a chain synchronization error; it does not treat the transaction as valid,
invalid, or zero-fee. A v1 node must replay from genesis to build this UTXO view. Checkpoint format and checkpoint
validation are deferred to M5.

Every transaction carrying a protocol payload must also identify its payload carrier input with
`carrierInputIndex` (or extractor field `carrier_input_index`). Replay requires that index to exist and its resolved
prevout script to match the segwit v1 form `5120` plus 32 bytes. This check binds the tapscript reveal to a spendable
Taproot output; the witness's control block alone does not establish that the output used witness version 1.

### BUY referral binding mismatch

BUY is invalid when its declared referral differs from the payer address's existing binding. Bitcoin outputs already
paid by an invalid BUY are not returned by consensus; the buyer's BTC may be unrecoverable, while the listing's lots
are refunded to the seller through the invalid-anchor-spend settlement rule.

### v1 pre-launch replay corrections (G1–G10, archival history)

The review fixes settled anchors spent by rejected LIST transactions and, at that stage, made historical MINT decoding require explicit opt-in,
identify payer addresses from the ZSAT carrier witness when present (and otherwise use the spending input's own script),
account BUY payment outputs with BigInt and reject duplicate indexes, require DIGEST height to precede its block, record
payments for expired lots as invalid sales, and restrict test-scale parameters to the explicit test replay entry point.
Corrected input attribution changes payer referral bindings in the checked historical fixtures. The M1 closeout-e root
changed from `583559ca503906fb8f4847de42dc43df17e5056bec1016bba2b70fc8b0abb1d4` to
`40764b3b7e08a12452dad9cc07ed3ac29804655054df23a38f3161f83a09267a`. The M2 final mini-chain root changed from
`f9e86f416e93cd6afe34929222d077a88d300a2d98f928f210e7c3e5a4161fc4` to
`bd29e41827c7a65a026e48b61227a5cef9c9673f9804aab9740290a8b8bf65e7`. `check:replay-roots` requires three independent
processes to agree on each updated root.

### M3 closeout E: invalid MINT referral handling (v1 pre-launch)

An invalid MINT referral is ignored while the MINT remains valid. SELF, UNKNOWN, INELIGIBLE, and PAYER_UNRESOLVED
all derive the reward note through the no-referrer branch, do not establish a payer binding, and record the specific
ignored reason in the replay event. A valid or absent referral records `null`. BUY referral rules are unchanged.
The rule change updates the archived HOLLOW replay expectations: M1 now accepts 229 MINTs and M2 accepts 95 MINTs;
their remaining rejection counts are pinned in `scripts/check-replay-roots.mjs`. The updated state roots are recorded
in `docs/STATE-ROOT.md`. This is a pre-signet v1 correction; `rule_version` remains `1`.

### v2 state-root revision (2026-10-30, pre-signet)

`rule_version` remains `1`. Market replay now commits the fixed v2 group-root layout specified in
[`STATE-ROOT.md`](../../docs/STATE-ROOT.md). It uses canonical `serializeState` bytes for keys and values, group-specific
SHA-256 domains, 256-level sparse Merkle maps, append-frontier MMRs, and the existing incremental note-tree root.
`rawUtxos` remains outside the root by the approved design; formal replay rejects historical MINT txid seed arguments.
The v1 serializer and roots are retained as historical vectors. The acceptance event counts did not change.

| Chain                               | v1 root                                                            | v2 root                                                            |
| ----------------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------ |
| M1 historical archive (1,043 blocks) | `5af6872ad3e4cea2ec3e6ced8171a12865c81ebb3a79e319e907de5b3a3dae64` | `b27b36a818388c05ab937b61ca08bca92b962e86f40791132083292a35353688` |
| M3 strict mini-chain (5,043 blocks) | `cef784950e32ab71481c66413fea68279c98adc0ea06bba192ef60701f2c4aa6` | `55325ec78c80777ae347c00818f655f1597f2494a9543912dc938db87f79edee` |

The M3 v1 table value is the retained root from its v8 historical v1 replay. The v9 test cross-check also evaluates the v1
projection on the state produced by v2 replay; it is `9779724f66f8a9457b6a22c25bc4305a2b0308d9257f94fbfb9bd612b1eaddec`.
Accepted DIGEST divergence tracking consults the prior computed-root history, so the v2 replay's state differs in
that field. This projection is test-only and does not replace the historical v1 vector.

The v2 root first changed from `d8ce494dd97b866022ba7c82e14c5dc324f4e29409d2172374aa5e05c1cf5759` to
`f472c6964c48d6da6f4ad8bd10207dc91ec463fb79260175b51b04faa534ac8d` after listing records gained dedicated SMT
entries. The subsequent regtest regeneration changed it to `55325ec78c80777ae347c00818f655f1597f2494a9543912dc938db87f79edee` because honest DIGEST transactions now report their computed v2 roots; M3 transaction IDs and committed digest history consequently changed. The 5,043-block v9 chain accepts BUY 28, CANCEL 5, CLAIM 11, DIGEST 17, LIST 12, MINT 121, STAKE 3, TRANSFER 13, and UNSTAKE 1, with the existing rejection reasons unchanged. The intentional first DIGEST divergence is at height 996 for stake `1f35a3319bee51d234636c5fd737982fbee2ce01f52120706f1c761d5c5d0ec6`, the only deviant stake.

### v2 state-root encoding freeze

The v2 root uses SHA-256 and UTF-8 domain labels terminated by one zero byte. The top-level prefix is
`ZSAT-STATE-v2/root\0`. It is followed by the groups in this fixed order: `lots`, `entitlements`, `price`, `notes`,
`note-roots`, `referral-bindings`, `referrers`, `refunds`, `invalid-sales`, `nullifiers`, `stakes`, `digests`,
`digest-consensus`, `deviant-stakes`, `upgrade`, `upgrade-voting`, `scalars`, `voucher-settlements` (appended
2026-11-12). Each group is encoded as u32 LE byte
length, UTF-8 name, then its 32-byte root. This is the complete top-level byte layout.

For every sparse group the labels are `ZSAT-STATE-v2/<group>/path\0`, `/leaf\0`, `/node\0`, and `/empty\0`.
Path input is the SHA-256 of path label plus canonical `serializeState(key)`; its 32 bytes are interpreted as a
big-endian 256-bit path. A leaf hashes leaf label, canonical key bytes, then canonical value bytes. A branch hashes
node label plus 32-byte left and right child hashes. The depth-zero empty hash is SHA-256 of the empty label; for
depth 1 through 256, the next zero hash is SHA-256(node label plus the prior zero twice). An absent subtree at
depth `d` uses zero hash `d`. The frozen depth-256 empty roots are:

| SMT group         | Empty root (depth 256)                                             |
| ----------------- | ------------------------------------------------------------------ |
| lots              | `76fa0ca2be43a0ebb260514c6cd7e9bf7fbd860cec98f39ad19c003ba64937d5` |
| entitlements      | `39652b7318791e6c37f6bdcd06a11c5e701128dbbbf1b77dec4921a5ccfa1380` |
| note-roots        | `6e7a91f50d64cb5c4982bef4c0b3128fef231dc3205a93aba33dae0422238736` |
| referral-bindings | `c75f358ca0cbd41c0bf17388adf2cda571bf0f6c7c24f9ca0b1f731b897499c1` |
| referrers         | `08dbd9c1419addbe371af647a2314b1c623a7e132630b69e782c787ca23f71d7` |
| nullifiers        | `d99d3855f1b80a96dc1f696276a3a54e3c67c017a7ae888a0bf20f83351fb407` |
| stakes            | `39f0ddcd5b70d7061fd027948b877d3b9db71c54521c44bf1d465e1409f7bf5b` |
| digest-consensus  | `83a109f95df0e50ab2f35ac92187fc391bfaf8c2e788e77b8ce157d89167ccbf` |
| deviant-stakes    | `564c645391e0f5f784246905d875bb5220ca8dc7d56d20b6a02034642ab32e04` |
| upgrade-voting    | `e2ee0bbeff83351c362bb153598de95c1fc2cb1d473a4cdbe561643d4e91b9f7` |
| voucher-settlements | `c52c0d5461606ee37551bb90a3247b9bcfbe1526ea633331ef1325039546c43e` |

`lots` uses two key namespaces: `["listing", listingId]` commits listing metadata even for an empty listing, and
`["lot", listingId, lotIndex]` commits each lot. Duplicate canonical keys and path collisions are fatal. Other SMT
keys are entitlement owner, note root, payer, referrer, stake txid, nullifier, digest height, deviant stake txid,
the fixed upgrade-voting record keys, and the voucher settlement period number.

MMR labels are `ZSAT-STATE-v2/<list>/leaf\0`, `/node\0`, `/bag\0`, and `/empty\0`. Leaf input is u32 LE index
followed by canonical value bytes; a merge node includes u32 LE child height followed by left and right hashes; bag
input includes u32 LE peak height and the previous bag and peak hashes. MMR groups are
`price/round-sales`, `price/history`, `price/events`, `refunds`, `invalid-sales`, and `digests`. Notes commit the
existing note-tree root under `ZSAT-STATE-v2/notes/root\0`. `price` hashes the three MMR roots in that order under
`ZSAT-STATE-v2/price\0`; remaining non-map groups hash their canonical projection under their group label.

#### `scalars` group and `stakeRecordCount`

`scalars` hashes, under `ZSAT-STATE-v2/scalars\0`, the canonical object `{mintedShares, mintSoldAtomic,
pendingClaimAtomic, mintedAtomic, burnedAtomic, circulatingAtomic, lockedAtomic, shieldedPoolAtomic,
mintStartHeight, mintCloseHeight, currentPrice, resetHeight, firstDigestDivergence, marketOpenedAtHeight,
marketCandidateSinceHeight, stakeRecordCount}`.

`stakeRecordCount` is the number of STAKE records registered in the node ledger whose UNSTAKE has not completed. It
is a non-negative safe integer encoded as a canonical number. It increases by one when a STAKE is accepted and
decreases by one when `completeMaturedUnstakes` marks a stake `unstakeCompleted` at its unlock height. An UNSTAKE
request alone does not change it. Two STAKE records count twice even if they reuse one payout script (possible only
after the earlier stake's UNSTAKE has completed, since a payout script backs one active stake at a time). The
counter is a node-ledger field, so block undo restores it with the other node-ledger scalars on a reorg. A node
ledger restored from a checkpoint written before the field existed derives it once at replay start as the count of
stakes with `unstakeCompleted = false`; a checkpoint that stores a different value is rejected.

Wallet use: a wallet that receives n `stakes` membership proofs for distinct stake txids whose leaves show
`unstakeCompleted = false`, plus the `scalars` preimage with `stakeRecordCount = n`, knows the stake list is
complete. The count proves completeness of stake records only. Node validity still needs the per-stake checks: the
latest DIGEST height in the `stakes` leaf, absence from `deviant-stakes`, and the `upgrade` / `upgrade-voting`
groups for OUTDATED status.

The empty MMR roots are SHA-256 of the group's `/empty\0` label:

| MMR list            | Empty root                                                         |
| ------------------- | ------------------------------------------------------------------ |
| `price/round-sales` | `c52e93d18e77c95c0d3092a95b2133ce43e074d48043a0474783d4bbadb68b66` |
| `price/history`     | `46a78e0a7caa4e982a13ab0e338aced1a35d6a264dababf43cf6bea7ac6741fb` |
| `price/events`      | `61b636c912b36b4a7ff0ac1a8ff25f43b6d00287d8f0d0e8d21c7c9cf48ef37a` |
| `refunds`           | `7a40630bd946b321f307bfe255c1dc2cb5a17497ef1c0c8114972a73e4cf2fa9` |
| `invalid-sales`     | `2372adb6b79d0800845d264682fde78e80fac9bc0cd064b507f1b7e61c2b600c` |
| `digests`           | `65b3b5badf722431066945b684361fa6afd733e9c05487f39ccfc9ecea50e476` |

Golden full-root vectors (unspecified fields use canonical empty/null values, `stakeRecordCount = 0`; values as of
the 2026-11-12 `stakeRecordCount` change and pinned in `test/state-root-v2.test.mjs`):

| Vector                 | State changes                                                                                                                                                                  | v2 root                                                            |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------ |
| Empty state            | No entries                                                                                                                                                                     | `bd76c748cfb3aaf10d51ec0982193615118f64e58d8bd3c359177443294d56af` |
| One SMT entry          | `pendingEntitlements = [["a", "10"]]`                                                                                                                                          | `88a51fd88b224fdde6047eb26c5da6fd5247a48750adf6cea383d9a4ba13bf6d` |
| Two SMT entries        | `pendingEntitlements = [["a", "10"], ["b", "20"]]`                                                                                                                             | `2dd0d0a2021b8141681def6eb0919949bf64deb6f04d04f3f106947b45046e08` |
| SMT insert then delete | Insert `entitlements["owner-a"] = "10"`, then delete it; the entitlements subtree returns to its empty root `39652b7318791e6c37f6bdcd06a11c5e701128dbbbf1b77dec4921a5ccfa1380` | `bd76c748cfb3aaf10d51ec0982193615118f64e58d8bd3c359177443294d56af` |
| One MMR leaf           | One refund record `(1, 0, 1)`                                                                                                                                                  | `8049421ab88e429fa35fd08ac6bc755e32a275767fc40bca18f0286fc4457b27` |
| Two MMR leaves         | Refund records `(1, 0, 1)`, `(2, 1, 2)`                                                                                                                                        | `cb58a12aa81617fbb8bba1e709ce235bc17c3eedd31e146b3200e671890fa0cc` |
| Three MMR leaves       | Refund records `(1, 0, 1)`, `(2, 1, 2)`, `(3, 2, 3)`                                                                                                                           | `0bc01c5b7c7bc7f7c85a389cdab2aa060dad9f4dda47152a14b19bd66e13d6a7` |

08a2 single-process archived replay roots (superseded by regenerated current-chain checks):

| Replay                          | v1 root                                                            | v2 root                                                            | Accepted transaction counts                       |
| ------------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------ | ------------------------------------------------- |
| M1 historical (1,043 blocks)    | `8a99cbdded56c0fcb2826c4d33acf24a286be7e6607718c21035cc17b20500d7` | `578197e40f52514399886bab1339061aa42c880f2f35714167b5b20315d485b0` | MINT 229                                          |
| M3 mini-chain v9 (5,043 blocks) | `a620f3564a1ddd20a610a3a982b37946c563771d544afa16477a137fcd4dc9b8` | `5daf913b74de57401224775df5b3242c446a1c5f4fbf4152ca86f65d3d5ae430` | CLAIM 11, DIGEST 18, MINT 121, STAKE 3, UNSTAKE 1 |

These are pre-signet state-root vectors; the transaction payload format remains v1. M1/M3 chain vectors and revisions
are recorded in `../../docs/STATE-ROOT.md`.

#### State proofs (W1, 2026-11-12; read-only, no consensus change)

A node proves state at its tip only. A response is `{ version: 1, height, blockHash, stateRoot, groupRoots, items }`.
`groupRoots` names all 18 groups with 32-byte hex roots; a verifier recomputes `stateRoot` from them with the
top-level layout above and rejects any extra or missing group. Each sparse-group item is `{ group, keyHex, present,
valueHex, siblingBitmap, siblings }`. `keyHex` and `valueHex` are the canonical `serializeState` bytes, so BigInt,
number and string values keep their type; a decoder accepts only bytes that re-encode identically. Levels count up
from the leaf: the sibling at level 0 is the other leaf under the same depth-255 branch, the sibling at level 255
is the other child of the root. `siblingBitmap` is 32 bytes in hex; bit `level mod 8` (least significant first) of
byte `floor(level / 8)` is set when the sibling at that level is a non-empty subtree. `siblings` lists exactly those
hashes in increasing level order; every other sibling is the frozen zero hash of its height, and a listed sibling
equal to that zero hash is malformed. The leaf is the leaf hash for `present: true` and the depth-256 zero hash
(the empty label hash) with `valueHex: null` for an exclusion proof. Folding from level 0 to 255 uses path bit
`255 − level` (bit 0 is the most significant path bit) to place the running hash right (bit 1) or left (bit 0).

The `upgrade` and `scalars` groups are proved whole: `{ group, contentHex }`, where the group root is the SHA-256 of
the group label followed by `contentHex` bytes. Other non-map groups (`price`, `notes`, `refunds`, `invalid-sales`,
`digests`) are not provable through this interface. A request names at most 32 items, each `<group>:<canonical JSON
key>` or `<group>:*` for a content group; `lots` keys are `["listing", txid]` and `["lot", txid, lotIndex]`,
`referral-bindings` keys are the SHA-256 hex of the payer script. A proof shows that one key is or is not present; it
cannot show that a list is complete, and the state root is still the answering node's until it is compared with other
nodes or anchored.

### Upgrade quorum, unknown-version behavior, expired BUY, pool accounting and registration-only CLAIM (08a2)

Emergency activation requires at least `MIN_VALID_NODES_TO_OPEN` locally valid active stakes; DEVIANT stakes do not
count toward the quorum or vote total. Unknown locked upgrades set an upgrade-needed status for wallet display, while
this validator continues applying its known v1 rules and leaves listings unexpired. An anchored lot already marked
`upgrade_expired` may settle a fully valid BUY at its original price; invalid BUY and other spends still refund it.
The consensus root now commits `shieldedPoolAtomic`, which is a subset of circulating value: verified note issuance
adds to the pool, and LIST/STAKE public outputs must debit it without underflow. The archived CLAIM v2 rule allowed
registration-only records `[]` with one owner proof and a payout script; ticket and fee fields stayed mandatory and hashed, but no note is
issued. For this form ticket fields are canonical zero placeholders (`ownerPk=0`, `buyerKeyIndex=0`,
`commitment=0`), while fee fields retain the normal carrier fee and output index. Wallet API adds
`buildReferrerRegistration`; it needs no recipient and consumes no buyer key.

08a2 rework (2026-10-30): emergency quorum counts only `countValidMarketNodes`, including its recent-DIGEST rule.
Known upgrades expire older listings when the rooted upgrade proposal is ACTIVE at its activation height. Unknown
upgrades remain warning-only. Replay checkpoints must provide `shieldedPoolAtomic`; there is no safe default for a
continuation ledger. The pool remains an explicit counter because circulating supply alone cannot identify which
value is shielded; each block checks `0 <= shieldedPoolAtomic <= circulatingAtomic`.

This changed the M1 root from `8db9e177610889d5396817dda9e88a0e1bcfcdb17206f0269863976c755a154f` to
`578197e40f52514399886bab1339061aa42c880f2f35714167b5b20315d485b0`, and M3 from
`9f89d2ebc0da947b13688d5a25da0375579df87aead2b01e499803bac6ae1e4a` to
`5daf913b74de57401224775df5b3242c446a1c5f4fbf4152ca86f65d3d5ae430`. M1 accepted counts are unchanged at MINT 229.
M3 retains DIGEST 18 and the local root at first divergence height 744 is now
`4553653a46a3d181eba1f450fca5246685cb6bdc2d0222d20f6601d7782a5c99` after compact stake leaves.

### Mint price allocation, market repricing, and compact stake leaves (08a3)

Mint stage boundaries are read only from `CONSENSUS_MINT_ECONOMICS.stageShares`; supplied wallet or test config fields
cannot override that boundary. `quoteMintPayment` and `affordableMintShares` validate the same canonical stage-price
table. A MINT payment covers each whole share in ordered stage-price sequence; any remainder smaller than the next
whole share's price remains recorded as overpayment. Market price is evaluated every six blocks. Fewer than three
distinct confirmed sale transactions leave price unchanged; otherwise the transaction-amount weighted median sale
price may move the current price by at most one tick. Weight accumulation uses exact rounded-up satoshi lot amounts
and selects the first ordered price reaching `ceil(totalAmountSats / 2)`. Stake sparse leaves omit DIGEST history; the separate `digests`
MMR remains the committed source for node freshness and is included in undo snapshots.

08a3 is a pre-signet consensus and state-root revision. Single-process replay keeps M1 at v1
`e8db2eb2c03ef02301a67b81a62896c3bf74f330e502d61a20ef506a4a7cf4dd` / v2
`13bb8844ccc907de9b44427c37a0c93f6b1215a3b67444e1468e9f3ddb417e7a` (MINT 229). M3 v9 now yields v1
`36852be6809c056917aa796523f695a4b1b7d8697f17db0653791f3a7aed9fd5` / v2
`c4aa1a29f0a157882e35ce28303ade899ada942707dc788aee822e5decb1b076` (CLAIM 11, DIGEST 18, MINT 121,
STAKE 3, UNSTAKE 1). The first divergence remains at height 744; its locally computed root is
`3b8ce82772f2299d237e5f38d36e0f292e7262ddf9029031aedb4ffe5be4e4e0`. Earlier tables remain as historical vectors.

### Fractional mint allocation addendum (08a3-A6)

Mint supply is counted by `mintSoldAtomic`, which is committed in the state root. The compatibility field
`mintedShares` is the floor of that value divided by `ATOMIC_PER_SHARE`. MINT payload `requestedShares` remains an
integer cap. Allocation crosses stage boundaries in atomic units, charges each tranche with ceiling division, and
records leftover treasury sats as overpayment. Referral rewards are floored to atomic units; voucher credits remain
five per accepted MINT. This pre-signet change supersedes the earlier 08a3 note that allocation was limited to whole
shares.

Relative to the immediately preceding 08a3 root vectors, M1 changed from v1
`8a99cbdded56c0fcb2826c4d33acf24a286be7e6607718c21035cc17b20500d7` / v2
`578197e40f52514399886bab1339061aa42c880f2f35714167b5b20315d485b0` to the roots above; accepted MINTs remain 229.
M3 changed from v1 `a620f3564a1ddd20a610a3a982b37946c563771d544afa16477a137fcd4dc9b8` / v2
`5daf913b74de57401224775df5b3242c446a1c5f4fbf4152ca86f65d3d5ae430` to the roots above; accepted counts remain
CLAIM 11, DIGEST 18, MINT 121, STAKE 3, and UNSTAKE 1. The root change commits `mintSoldAtomic`.

### Price decrease limit and discounted listing burn (08f, v1 pre-launch)

At each six-block evaluation, actual downward movement is limited to six price ticks in the inclusive rolling
144-block window `[height - 143, height]`. The 36-block no-buyer timeout and low-sale weighted-median rules use the
same limiter. An attempted decrease above the remaining allowance keeps the price unchanged and appends a price event
with its original `trigger` and `rateLimited: true`. Increases are unrestricted. Actual downward tick heights and
counts are kept in a bounded history, included in the v2 price state-root group when nonempty, and restored by market
undo. At height 145, a record at height 1 is outside the window.

The v1 pre-launch replay vectors were refreshed. M3 v10 v2 changed from
`c140e9de0e57d3cc29269d06beddfaffa267154d0d87806d1324f1a9bf8cca29` to
`882413ff0d06c0f2caa9316ce8b18caf9358a499bc71a36bbadb0f4feb989303`; M4 changed from
`e978c78a19f69889dc41b88ba432bb51bba5d070cda596d732ec20ccc2e2bbbe` to
`9e04267234c07789a5b590425654c4d93d654d1e603905dcbfa922fae7c103be`. M3 v9 and M1 roots did not change.
Old fixture acceptance counts changed because one LIST in each M3 v10 and M4 archive still commits the former burn:
M3 v10 accepted BUY/LIST/TRANSFER counts changed 32/12/13 → 29/11/12; M4 changed 33/14/13 → 30/13/12. Each
archive adds one `LIST vPub does not equal lot principal plus seller burn` rejection. The affected LIST txids are
`4cc9cab62025b28e8f436afba0be497f0c82e8be85214fd33a503c83dde3dd29` (M3 v10) and
`4979598a3dc6414ec6ecf2cf3fa33839a70560b86ebe605119d034cc532b5e93` (M4). The archived chains are regenerated
after 08c/08d/08f together. `TRANSFER uses an unknown note root` increased from 3 to 4 in M3 v10 and from 0 to 1
in M4 as the rejected LIST outputs no longer add their notes. M3 v10's epoch snapshot leaf/nullifier counts changed
from 107/56 to 100/52.

For a LIST lot below current price, `burnBps = min(5000, floor((currentPrice - listingPrice) * 10000 / currentPrice))`;
at or above current price, `burnBps = 0`. Each lot burns `floor(amountAtomic * burnBps / 10000)`. Both divisions
round down in this order, and the 5000 bps cap limits burning to 50%. The old per-tick burn constants remain exported
for compatibility and are deprecated from 08f.

### CLAIM inline carrier and ticket derivation (08d1)

Formal CLAIM is v3. Its ticket carries only `ownerPk` and `buyerKeyIndex`; `claimPayloadHash` covers those fields,
the sorted record references, fee fields, and optional referral registration script. The proof is generated before
the final carrier and transactions. The complete binary payload is pushed into the Taproot leaf, so the control
block commits it. Once the reveal txid is final, wallet and verifier call the same `deriveClaimNote` rule to derive
rho and commitment. CLAIM v2 decoding and commitment checks belong to the archived replay implementation; current
code rejects CLAIM v2 and does not replay M1 closeout-e or M3 v9/v10.

The historical fixture vectors remain unchanged: M1 v2 root `13bb8844ccc907de9b44427c37a0c93f6b1215a3b67444e1468e9f3ddb417e7a`;
M3 v9 v2 root `c4aa1a29f0a157882e35ce28303ade899ada942707dc788aee822e5decb1b076`; M3 v10 v2 root
`de8eb416e4976c53e2128fb768033477d781b431ca21413af66a128aab73af39`. Accepted CLAIM counts remain M1 0, M3 v9 11,
and M3 v10 13. New v3 CLAIMs change their reveal txids and therefore the committed note roots; 08c/08d chain fixtures
must be regenerated from the new encoding before those new roots are recorded.

### DIGEST signing message v4 and node API discovery (v1 pre-launch)

The DIGEST signature covers `SHA-256("ZSAT-DIGEST-v4" ‖ preimage ‖ blockHash ‖ u16(apiUrlBytes.length) ‖ apiUrlBytes)`,
where `preimage` is the v2 field encoding (stake txid, u32 height, u16 running version, u16 V, u32 H, rule hash,
state root), `blockHash` is the 32-byte hash at the DIGEST height in display byte order, and `apiUrlBytes` is the
optional ASCII endpoint (empty when undisclosed, at most 120 bytes). Production networks require HTTPS and a host
with optional port. Regtest also permits HTTP localhost, loopback, and private IP addresses. Paths, queries,
fragments, user information, and IPv6 zone identifiers are invalid. The endpoint is committed to the stake leaf
with its latest DIGEST height and rolls back with that stake.

The payload does not carry `blockHash`: validators use their own block hash at that height, kept with computed state
roots. A signature from another fork fails before any divergence verdict. Each stake must report strictly increasing
heights. Archived V3 records used `ZSAT-DIGEST-v3` plus the block hash; older V2 records used
`ZSAT-DIGEST-v2` without the block hash or endpoint. Current replay accepts only the formal DIGEST encoding.

### CLAIM statement domain names the network (08d C5, v1 pre-launch)

The CLAIM v3 statement hash uses the domain `ZSAT-CLAIM-v3:<network>` with `<network>` one of `mainnet`, `signet`,
`regtest`, `rehearsal` (the keys of the network parameter table), taken from `config.protocol.network`. An owner proof made for a
statement on one network therefore never verifies on another; in particular a registration-only CLAIM from signet
cannot register a referrer on mainnet or on the rehearsal. CLAIM v2 and its `ZSAT-CLAIM-v2` domain are archive-only and rejected by current code.

### CLAIM payout registration sequence (v1 pre-launch audit repair)

A formal CLAIM that carries `referrerPayoutScriptHex` also carries the canonical decimal `payoutSeq`. The v3
statement hash commits this value alongside the payout script. It must equal the proven owner's current sequence;
the sequence starts at zero and increments after every accepted CLAIM that carries a payout script, including an
unchanged registration. This prevents replaying an old registration proof to restore a previous payout script.
`payoutSeq` is committed in the referrer state leaf and restored by the market undo record. Older v3 payloads that omit
this field are archive-only and are not replayed by current code.

### Network scoped mint and market parameters (v1 pre-launch)

Mainnet and regtest use 100 shares per stage and 2,100 total shares across 21 stages. Each share issues 9,000 ZSAT
(900,000,000,000 atomic) to the buyer and exactly 1,000 ZSAT (100,000,000,000 atomic) as a referral reward, including
the fixed no-referrer owner. Buyer issuance is 18,900,000 ZSAT; total supply is exactly
2,100,000,000,000,000 atomic ZSAT (21,000,000 ZSAT). For fractional MINTs, each reward equals the floor of cumulative
sold atomic units divided by nine after the transaction minus that floor before the transaction. This preserves the
exact total at sellout. Each stage still sells 900,000 ZSAT. Treasury payments over the full price schedule remain
427,500,000 sats; vouchers remain 5 × 5,000 = 25,000 sats per MINT transaction.

#### Amount range audit for 9,000 ZSAT shares

The maximum 20-share MINT produces an 18,000,000,000,000 atomic buyer note and a 2,000,000,000,000 atomic referral
note. Their combined 20,000,000,000,000 atomic value is below 2^45 and the u64 maximum.

The transfer circuit range-checks each of its two input values, two output values, public value, and listing amount
with `Num2Bits(64)` (`transfer2x2-referral.circom` lines 64–71, 148–159). The hold circuit range-checks each of 32
note values and the threshold with `Num2Bits(64)`, then compares the sum using `GreaterEqThan(66)` (`hold.circom`
lines 135–137, 200, 216–221). Although 32 arbitrary u64 values could exceed 66 bits, valid notes together cannot
exceed the derived total supply of 2,100,000,000,000,000 atomic ZSAT (< 2^51), so the reachable sum fits. The
`claim_owner.circom` proof constrains owner derivation and the claim payload hash only; it carries no amount signal.
They retain a 12,096-block mint duration, 10,000,000,000,000 atomic ZSAT stake minimum, 1,008-block fallback delay,
and 144-block opening warmup. The interval includes both endpoint heights, so it spans 12,097 heights. Signet uses a
144-block mint duration, spanning 145 heights, 2 shares per stage, 42 total shares, 900,000,000,000 atomic ZSAT
per share, 100,000,000,000 atomic ZSAT referral reward per share, 100,000,000,000 atomic ZSAT stake minimum,
144-block fallback delay, and 36-block opening warmup. All networks retain the same stage price table and price per
ZSAT. The parameter
tables in `packages/zsat-core/src/params/consensus.mjs` are the only source; configs are checked against the network
entry at startup. Signet's MINT start is frozen at height 329,320; mainnet remains a launch placeholder to be finalized
before launch. At a signet mint start height H, the unsold close height is H + 144; sold-out close height remains
the earlier of that timeout and the sold-out height. A MINT commit before H still spends its funding normally, but its
referral binding does not apply. A BUY with a referrer committed before H is invalid, and the buyer loses the BTC committed
to that transaction.

### Fixed MINT start height (v1 pre-signet consensus revision)

Each network's `NETWORK_MINT_PARAMETERS.mintStartHeight` is the fixed first eligible MINT height. A MINT in any
earlier block is rejected with `mint has not started`; it cannot select the start by arriving first. The mint window
closes at `mintStartHeight + durationBlocks`, or at the sold-out block when that comes first. Mainnet remains a launch
placeholder and must be finalized before its public launch. Signet's start height is frozen at
329,320 before launch; see `docs/REGEN-CHAINS.md` for the decision record.
Regtest starts at height zero. Replay starts at the configured MINT start; the follower checkpoint is the hash of the
preceding block, and Bitcoin Core verbosity 3 supplies prevouts for older inputs.
`ZSAT_START_HEIGHT`, when set, must equal that derived replay height. Test-only start overrides travel through
`mint.mint_start_height` into `createValidatedTestConfiguration` and `testMintConfiguration`.

A commit confirmed before the MINT start may still be spent by a MINT reveal after the start, but its original payer
script is unavailable to replay. The MINT remains valid and its referral is ignored with `PAYER_UNRESOLVED`; the
referral binding is not registered. The commit's BTC funding is unaffected. Wallets must only build MINT when the next
block is at or after `mintStartHeight`, so official commit transactions cannot confirm early.

### MINT carrier

An active MINT payload must appear in the canonical inline tapscript leaf carrier. MINT payloads placed in a Taproot annex or witness-drop carrier are invalid, including transactions that also contain an inline MINT payload. Non-official construction methods and other carriers do not create a valid MINT.

MINT recognition uses the JS consensus header parser `isMintPayload` as canonical: at least 9 bytes, `ZSAT` magic, format version `1`, little-endian rule version `1`, and MINT type byte `1`. The Python extractor applies the same fields and cross-language fixtures lock the result. Any protocol payload outside a tapscript leaf rejects the whole transaction; the reason names MINT when the transaction carries a MINT payload, otherwise CLAIM. A CLAIM inline witness must have exactly three elements; a MINT has no witness-shape rule, because tapscript cleanstack already stops an extra item from changing a signed payload. Market and MINT extraction share one function (`extract_transaction_payloads`), so they reject the same transactions for the same reason.

### Consensus replay audit correction (2026-11-05, pre-signet)

LIST `shareTableAtomic` must be an array of 1 through `MAX_LIST_LOTS` canonical decimal strings. The decoder and
LIST replay handler use the same validation; malformed tables reject the transaction before proof verification or
ledger mutation instead of interrupting block replay.

The market CLI now forwards `mintSoldAtomic` to the MINT verifier, as core replay already does. Before applying a
successful allocation, replay checks with BigInt that the allocation is positive and the cumulative atomic sold
amount does not exceed the existing mint supply cap. No economic parameter or wire format changes; v1 is retained.

Valid chains replayed with the correct atomic context retain their state roots. CLI results previously computed
from floored `mintedShares` can change after fractional issuance (including stage crossings and sold-out partial
fills); their derived reports/checkpoints must be regenerated. Transaction fixtures and existing golden vectors are
preserved. No full chain fixture replay or regeneration is performed by this unit-test-only audit task.

The node's formal replay callbacks forward `mintSoldAtomic` too (2026-11-11 note). A node built before this change
priced a MINT after a fractional sold position from floored `mintedShares`, so on such a chain its MINT allocations
and state roots differ from this version. The pre-reset signet nodes must not upgrade to this version; signet adopts
it only at its reset with a new MINT start.

### Wallet scan v2 hashes (node API, not consensus; 2026-11-30)

Neither value below is in the state root. They let a wallet compare what one node served with the other nodes'
answers. Both are versioned: a changed field list or encoding gets a new domain string and version number, and a
wallet treats an unknown version as "not confirmed", never as a lying node.

**scanAcc (version 1).** `e2e1/src/scan-accumulator.mjs`; carried by every `/notes/scan` block and returned by
`/notes/scan-commitment/:height`.

```
scanAcc(S - 1) = SHA256(UTF8("ZSAT-SCAN-ACC-v1\0" || network))          S = the network's MINT start height
scanAcc(h)     = SHA256(scanAcc(h - 1) || SHA256(UTF8(canonical(block h))))
```

`scanAcc(h - 1)` enters as 32 bytes. `canonical(block)` is the block as the `/notes/scan` wire JSON shows it (bigints
already decimal strings, undefined fields absent), reduced to the fields `normalizeNoteScanBlocks` keeps
(`e2e1/src/note-scan-agreement.mjs`: `height`, `hash`, `stateRoot`, `firstLeafIndex`, `leafCount`, `leaves`,
`noteRoot`, `payloads`, `newCommitments` with its `sourceData` field list, `refunds`, `nullifiers`, `mints`,
`claims`, `notes`, each record reduced to its listed fields), then without the derivable `stateRootGroupRoots`,
`frontier` and `previousNoteRoot` and without the decode diagnostics `payloadDecodeFailureCount` and
`newCommitments[].payloadDecodeFailure` (they describe a node's decoder, not the chain), written as JSON with object keys sorted (by UTF-16 code unit,
as JavaScript sorts) at every level and no whitespace. Every value is a string, a safe integer, a boolean, `null`, an
array or an object, and every string is ASCII (hex and decimal), so `json.dumps(value, sort_keys=True,
separators=(",", ":"))` in Python gives the same text. A field absent from the wire stays absent; a field present
with no value is `null`. Display-only `sourceData.unitPriceSats` is not hashed.

Vectors:

| Input | SHA-256 |
|---|---|
| seed, `mainnet` | `252c6053187c98404596702fe7cb59e005bf6e824ccc8d888281ad1c28c3ccea` |
| seed, `signet` | `9bc880bad4ba80107e4d2bf00094cf50941b4caab57384a23bda1a65bb90bff4` |
| seed, `regtest` | `10b51460e49574bbf00e255cfa93f85a935d3a45941e595f8912840acb606d27` |
| `regtest` seed, then the empty block of `test/scan-accumulator.test.mjs` (height 5) | `db4ac5e30c223e1db6e7c927b368cdfbb6b6728119d1dca91c3252a90acdc440` |

**Release rule.** Any change that alters what scanAcc hashes for a block (a field of the scan record, its wire encoding,
the field lists in `scan-accumulator.mjs` or `normalizeNoteScanBlocks`) must raise `SCAN_ACC_VERSION` and change
`SCAN_ACC_DOMAIN` (`ZSAT-SCAN-ACC-v2\0`, …). Two nodes on different versions then answer different versions, which a
wallet treats as unconfirmed rather than as a lie. Adding a field the hash does not read (a new diagnostic, a display
field) needs no new version; `test/scan-accumulator.test.mjs` checks that such fields leave the value unchanged.

**lotsDigest (version 1).** `e2e1/src/lots-digest.mjs`; carried by every `/market/lots` answer with the view's
`blockHash`.

```
SHA256(UTF8("ZSAT-LOTS-DIGEST-v1\0") || lp(network) || lp(height) || lp(blockHash) || lp(minPrice) || lp(maxPrice)
       || lp(count) || for each lot: lp(listingTxid) || lp(lotIndex) || lp(listedHeight) || lp(status)
       || lp(unitPriceSats) || lp(valueAtomic) || lp(assignedStakeTxid) || lp(nodePayoutScriptHex))
```

`lp(x)` is the byte `0x00` when `x` is `null` (or an absent price bound); otherwise the byte `0x01`, the byte length
as u32 little-endian and the UTF-8 bytes of `x` as text: integers in decimal, hashes and scripts as the API's hex.
`null` and the empty string therefore hash differently. The lots are every lot the
query matches (after `minPrice`/`maxPrice`, before `offset`/`limit`) in `/market/lots` order (unit price, listing
txid, lot index). `anchorSpentInMempool`, `anchorSpendingTxid` (each node's own mempool) and `priceSats` (derived) are
not hashed. Vectors (`test/lots-digest.test.mjs`): the two-lot list at regtest height 20, block hash `11…11`, no
bounds gives `f1fcd1e76c0efec8691944305dc17395005ad6364e95eba714b1a4e886fbea74`; no lots with `minPrice` 10 gives
`86ca59ee8587350ea5c86bbea1c2661caf6277aebbbbebd093eb84adf479ace8`.


### Wallet-derived node signing keys (M6, not consensus; 2026-12-01)

Neither the derivation nor the activation code is a consensus rule or in the state root: the chain only sees the
public key in STAKE (`nodeSignPk`) and the signatures DIGEST and UNSTAKE carry, which are unchanged. They are
`FROZEN_BEFORE_MINT` because every client must derive the same node key from the same wallet.

**Derivation.** `e2e1/src/market-key-derivation-primitives-browser.mjs` `deriveNodeSigningSecretFromSeed`:

```
msg = UTF8("ZSAT-NODE-SIGN-v1\0") || UTF8(network) || 0x00 || u32le(i)     network: mainnet | signet | regtest
d_i = (int_be(HMAC-SHA256(key = seed, msg)) mod (n - 1)) + 1               n: the secp256k1 order; d_i in [1, n - 1]
P_i = BIP-340 x-only public key of d_i                                      the STAKE nodeSignPk
```

`seed` is the 32-byte W8 wallet seed (with or without a passphrase); `i` is the node index, 0 to 2^31 - 1 (u32le, not
the u64le of spend keys; the top bit is kept for a later variant). Each index is an independent HMAC, not BIP-32: a
node key reveals neither the seed nor another index's key. The domain is not a prefix of the six seed-keyed domains
(`ZSAT-VIEW-v1`, `ZSAT-WALLET-IDENTITY-v1\0`, `ZSAT-BUY-ONE-TIME-v1\0`, `ZSAT-MINT-ONE-TIME-v1\0`,
`ZSAT-VOUCHER-BUY-v1\0`, `ZSAT-REFUND-SPEND-v1\0`) and none of them is a prefix of it; a new seed-keyed domain must not
start with `ZSAT-VIEW-v1`, which is followed directly by an index. A v2 derivation takes `ZSAT-NODE-SIGN-v2\0` and
activation code version `0x02`; v1 indexes keep deriving as before.

**Activation code.** `packages/zsat-core/src/encoding/node-activation-code.mjs`; how a wallet hands `d_i` to
`install.sh`. One bech32m (BIP-350) line: HRP `zsnodesecret` (mainnet), `tzsnodesecret` (signet), `pzsnodesecret` (rehearsal) or `rzsnodesecret`
(regtest); data 37 bytes `0x01 || u32le(i) || d_i` (32 bytes big-endian); 79 characters on mainnet, 80 on the
other networks. A reader drops a UTF-8 BOM, trims every line (with `\r`), ignores empty lines and lines starting with `#`,
and requires exactly one remaining line; that line is all lower or all upper case, at most 90 characters, has exactly
this network's HRP, a valid bech32m checksum, zero padding bits, 37 data bytes, version `0x01`, an index up to
2^31 - 1 and `d_i` in [1, n - 1]. The code is not encrypted (see the M6 design, decision 3).

**Vectors** (`e2e1/fixtures/node-sign-key-vectors.json`, from an independent Python implementation:
`e2e1/scripts/generate_node_sign_key_vectors.py`). Seed `5a` × 16 then `a5` × 16:

| network, i | d_i | P_i |
|---|---|---|
| signet, 0 | `dea71892b4c5ee3d8eca57b710a57790c4c91282d3ae6de8da0ba9d26a552065` | `fd66e44446409bb2b62dbb7c29ddc2ef10f6af0218d1470190f10082443de289` |
| signet, 2 (odd Y) | `6c6eb0c4d530a505975de5a085fd4a58a693957b22b9e444cc8182982367ed66` | `11759c67437eb041577580a9473b1c4c6a01ed9bd21b70fca6129b6037cfc5e8` |
| regtest, 1 | `67eca1c3f68c673746db06c486d79eca3528f3ec469841d66a111f8c2a5ddc13` | `0f360b70be65502babb8abc87ed8213cb43ae1d3a6911be98d68501b5ddf46b1` |
| mainnet, 2^31 - 1 | `4eb6f2c5b0f098d8290b99d3dbab36d12e234abc2314bc75f8b96d1f0c682a30` | `bcb673be6e01d3897ecb05fd35aee42550b7f38d25000ee891d01552b6202198` |

Their activation codes: signet 2 is
`tzsnodesecret1qypqqqqqd3htp3x4xzjst96auksgtl22tznf89tmy2u7g3xvsxpfsgm8a4nqrrnsuk`, mainnet 2^31 - 1 is
`zsnodesecret1q8llllmlf6m093ds7zvds2gtn8fah2ek6yhzxj4uyv2tca0ch9k37rrg9gcq0c5ey4`. The fixture also holds the keys of
a wallet signature (header 31, then bytes 1 to 64) with no passphrase and with `correct horse`.

**Which stakes a node signs DIGESTs for (node behaviour, not consensus).** A STAKE does not prove possession of the
key it names, so anyone can stake with a node's public key and their own payout address. The M6 design (4.3, 11-21)
said a node would sign for every active stake matching its key when `ZSAT_NODE_STAKE_TXID` is unset; that would keep
such a stake valid on the node's DIGEST fees while the stranger collects the payouts without running a node. Changed
2026-12-01 (CTO): by default a node signs only for the earliest active stake with its key, exactly as before M6;
`ZSAT_NODE_STAKE_TXID=<txid>[,<txid>…]` (at most 8) is the operator's allowlist and replaces the default, one state
file per listed stake; a listed stake that is not an active stake of this key is logged and skipped. Details:
`e2e1/node-api/README.md` and `e2e1/node-api/digest-automations.mjs`.
