# ZSAT rule version 4 — phase-one encoding

This document and "Zerosats rule version 4 — rules" belong together; neither is complete without the other. The rules
document contains the SHA-256 of this file. Section references of the form "R §n" point to the rules document. The
English text is normative. Translations are not binding.

This document contains only what phase one uses: where a payload is carried, the payload header, the MINT body, the
registration-only CLAIM body, the two hash preimages a validator recomputes, and the encoding of the state root.
Payload types that are refused during phase one are not described here.

## 0. Conventions

- A byte string is written in hexadecimal, first byte first. `‖` is concatenation.
- `u8`, `u16le`, `u32le`, `u64le` are unsigned integers of 1, 2, 4 and 8 bytes, little-endian.
- `ASCII("…")` is the bytes of the text; `\0` inside it is one zero byte.
- `SHA256` is SHA-256. Its 32-byte output is a byte string; where it is read as an integer the text says in which
  byte order.
- `r` = 21888242871839275222246405745257275088548364400416034343698204186575808495617 (the BN254 scalar field
  modulus). `q` = 21888242871839275222246405745257275088696311157297823662689037894645226208583 (the BN254 base field
  modulus).
- A *field element* is an integer `0 ≤ x < r`. As bytes it is 32 bytes little-endian. A byte string that decodes to
  `x ≥ r` is not a field element. As text it is the decimal number without sign or leading zeros (`"0"` for zero).
- A *script* is the output script (scriptPubKey) bytes. As text it is lowercase hexadecimal.
- A *txid* as text is the usual 64-character lowercase hexadecimal form (the double-SHA-256 of the transaction without
  witness data, byte-reversed).
- "Invalid" always means: the transaction changes nothing in the state (R §4).

## 1. Carrier

A payload is carried in the witness of one transaction input, inside a tapscript leaf. For each transaction of a
block the validator computes the *transaction payload* as follows. The witness of an input is its list of witness
items as serialized in the transaction (the annex, if any, is the last item and is not removed).

### 1.1 Inline payload of an input

An input has an inline payload if all of the following hold:

1. The witness has at least 2 items.
2. The last item `C` has the shape of a control block for leaf version 0xc0: `len(C) ≥ 33`, `(len(C) − 33)` is a
   multiple of 32, `(len(C) − 33) / 32 ≤ 128`, and `C[0] & 0xfe = 0xc0`.
3. The second-to-last item `L` (the leaf script) has `len(L) ≥ 36`, `L[0] = 0x20`, `L[33] = 0xac`, `L[34] = 0x00`,
   `L[35] = 0x63`. (That is: push of a 32-byte key, OP_CHECKSIG, OP_FALSE, OP_IF.)
4. From offset 36, `L` is a sequence of zero or more data pushes followed by the single byte `0x68` (OP_ENDIF), and
   that `0x68` is the last byte of `L`. A data push is one of: an opcode `n` with `0x01 ≤ n ≤ 0x4b` followed by `n`
   bytes; `0x4c`, a one-byte length, and that many bytes; `0x4d`, a `u16le` length, and that many bytes. Each push
   carries at most 520 bytes and must lie inside `L`. Any other byte where an opcode is expected means the input has
   no inline payload. Pushes need not use the shortest form.
5. The concatenation of the pushed data is not empty and begins with `5a534154` (`ASCII("ZSAT")`).

The inline payload is that concatenation.

### 1.2 Payload outside a leaf

An input has a payload outside a leaf if either:

- the witness has at least 2 items, its last item begins with `0x50`, and the rest of that item begins with
  `5a534154`; or
- the witness has at least 4 items, and with `L` = the second-to-last item: `len(L) ≥ 34`, `L[len(L) − 34] = 0x20`,
  `L[len(L) − 1] = 0xac`, the first `len(L) − 34` bytes of `L` are at least one byte and all `0x75`, the witness has
  exactly `(len(L) − 34) + 3` items, every item from the second to the third-to-last is at most 80 bytes, and with
  `D` = the concatenation of those items: `len(D) ≥ 4`, `s = u32le(D[0..4])`, `s ≤ len(D) − 4`, every byte of `D`
  after offset `4 + s` is zero, and `D[4 .. 4+s]` begins with `5a534154`.

### 1.3 The transaction payload

A transaction has a transaction payload `X` with carrier input `i` if and only if all of the following hold:

1. No input has a payload outside a leaf (§1.2).
2. At least one output script of the transaction is exactly `51024e73`.
3. Exactly one input has an inline payload (§1.1); `i` is that input and `X` is its inline payload.
4. If `X` is a CLAIM head (`len(X) > 7` and `X[7] = 0x06`, or `len(X) > 6` and `X[4] = 0x01` and `X[5] = 0x06` and
   `X[6] ≠ 0x00`), the witness of input `i` has exactly 3 items.
5. The script of the output spent by input `i` is `5120` followed by 32 bytes.

Without condition 2 no inline payload is read at all. In every other case the transaction has no transaction payload
and changes nothing in the state.

### 1.4 The payer script

The *carrier output* is the output spent by the carrier input. The *commit transaction* is the transaction that
created it. The *payer script* of a transaction with a payload is the script of the output spent by the first input of
the commit transaction that is not a coinbase input.

The payer script is *unknown* if the commit transaction is in a block below the network's mint start height (blocks
below it are not examined, R §9.1), or if the commit transaction has no input that is not a coinbase input.

## 2. Payload header

Every payload begins with 8 bytes:

| offset | size | content |
|---|---|---|
| 0 | 4 | `5a534154` (`ASCII("ZSAT")`) |
| 4 | 1 | format version, `01` |
| 5 | 2 | rule version, `u16le`; `0400` under this document |
| 7 | 1 | payload type: `01` MINT, `06` CLAIM |

A payload whose first 5 bytes differ, or whose rule version is not 4, is invalid. A payload of any other type is
invalid during phase one (R §4).

## 3. MINT

A MINT payload is exactly 344 bytes (no referrer named) or exactly 376 bytes (a referrer named). Any other length is
invalid.

| offset | size | field | encoding |
|---|---|---|---|
| 0 | 8 | header | §2, type `01` |
| 8 | 1 | body version | `05` |
| 9 | 4 | assetId | `u32le` |
| 13 | 4 | requestedShares | `u32le` |
| 17 | 8 | paymentSats | `u64le` |
| 25 | 8 | voucherSats | `u64le` |
| 33 | 32 | buyerPk | field element |
| 65 | 32 | buyerViewPk | 32 bytes, not interpreted |
| 97 | 176 | buyerCiphertext | 176 bytes, not interpreted |
| 273 | 1 | referrer flag | `00` or `01` |
| 274 | 32 | referrerPk | field element, not zero; present only when the flag is `01` |
| 274 or 306 | 32 | hbody | field element |
| 306 or 338 | 38 | envelope | below |

The envelope is 38 bytes: type `u8` = `01`; version `u8` = `01`; assetId `u32le`, equal to the body's assetId; 32
bytes that are not interpreted.

The payload is invalid if: the body version is not `05`; the flag is neither `00` nor `01`; the flag is `00` and the
length is not 344, or `01` and not 376; buyerPk, referrerPk or hbody is not a field element; referrerPk is zero; the
envelope's type or version is not `01`; the envelope's assetId differs from the body's.

The checks on the decoded values are in R §5.

## 4. Registration-only CLAIM

### 4.1 Value forms

The CLAIM body is one *value*. The forms used are:

| tag | form | bytes after the tag |
|---|---|---|
| `02` | field element | 32 bytes little-endian, value below `r` |
| `03` | text | `u16le` length, then UTF-8 bytes |
| `04` | array | `u16le` count, then the items |
| `05` | object | `u16le` count, then for each member: `u16le` field id, then its value; members in strictly increasing field id |
| `06` | number | one byte width, then that many bytes little-endian |
| `07` | decimal integer | one byte width, then that many bytes little-endian |
| `09` | bytes | `u16le` length (at least 1), then the bytes |
| `0a` | proof | 256 bytes (§4.4) |

Each field has exactly one form and, for `06` and `07`, exactly one width, given below. Any other tag, form or width
for a field makes the payload invalid.

### 4.2 Layout

The payload is: header (§2, type `06`) ‖ `02` (body encoding) ‖ one object. The whole payload is at most 65,536
bytes. The object has these members and no others:

| id | name | value |
|---|---|---|
| 1 | version | `06 04`, `u32le` = 3 |
| 75 | records | `04 0000` (an empty array) |
| 76 | proofs | `04 0100`, then one object with members 18 and 84 |
| 77 | ticket | object with members 78 and 79 |
| 81 | fees | object with members 82 and 83 |
| 98 | referrerPayoutScriptHex | `09`, `u16le` length, the script bytes |
| 99 | payoutSeq | `07 08`, 8 bytes little-endian, value 0 to 2^63 − 1 |

| id | name | inside | value |
|---|---|---|---|
| 18 | proof | proofs[0] | `0a`, 256 bytes |
| 84 | ownerId | proofs[0] | `02`, field element |
| 78 | ownerPk | ticket | `02`, field element |
| 79 | buyerKeyIndex | ticket | `07 08`, `u64le` |
| 82 | feeSats | fees | `06 08`, `u64le`, value at most 2^53 − 1 |
| 83 | feeOutputIndex | fees | `06 04`, `u32le` |

All seven top-level members are required. Because members are in increasing id order, the byte layout is fixed:

```
5a534154 01 0400 06                      header
02                                       body encoding
05 0700                                  object, 7 members
0100 06 04 03000000                      version = 3
4b00 04 0000                             records = []
4c00 04 0100                             proofs, 1 item
     05 0200                             object, 2 members
     1200 0a <256 bytes>                 proof
     5400 02 <32 bytes>                  ownerId
4d00 05 0200                             ticket
     4e00 02 <32 bytes>                  ownerPk
     4f00 07 08 <8 bytes>                buyerKeyIndex
5100 05 0200                             fees
     5200 06 08 <8 bytes>                feeSats
     5300 06 04 <4 bytes>                feeOutputIndex
6200 09 <u16le n> <n bytes>              referrerPayoutScriptHex
6300 07 08 <8 bytes>                     payoutSeq
```

The length is 421 + n bytes, where n is the script length (22 or 34, R §7.1). A payload with bytes after the last
member is invalid.

A CLAIM whose `records` array is not empty, or that has no `referrerPayoutScriptHex` member, is not a
registration-only CLAIM and is invalid during phase one. Its encoding is not part of this document.

### 4.3 Decoded values

For the statement hash (§6) and the rules, the decoded members are: `version` a number; `ownerId`, `ownerPk` decimal
text of the field element; `buyerKeyIndex` and `payoutSeq` decimal text; `feeSats` and `feeOutputIndex` numbers;
`referrerPayoutScriptHex` lowercase hexadecimal text.

### 4.4 Proof bytes

The 256 proof bytes are eight 32-byte little-endian integers, each below `q`:

| offset | value |
|---|---|
| 0, 32 | A.x, A.y (a point of G1) |
| 64, 96 | B.x.c0, B.x.c1 |
| 128, 160 | B.y.c0, B.y.c1 (B is a point of G2; an element of the quadratic extension is c0 + c1·u) |
| 192, 224 | C.x, C.y (a point of G1) |

The payload is invalid if a coordinate is not below `q`, if A or C is the point with both coordinates zero or is not
on the curve y² = x³ + 3, or if B has all four coordinates zero, is not on the twist curve y² = x³ + 3/(9 + u), or is
not in the subgroup of order `r`.

## 5. hbody

`hbody` binds a MINT payload to the outputs of its transaction. With `outputs` the transaction's outputs in order,
each with value `sats` and script bytes `script`:

```
preimage = ASCII("ZSAT-HBODY-v1\0")
         ‖ u32le(number of outputs)
         ‖ for each output: u64le(sats) ‖ u32le(len(script)) ‖ script
         ‖ u32le(38) ‖ envelope
         ‖ u32le(len(note)) ‖ note
note     = payload bytes 33 .. 273  (buyerPk ‖ buyerViewPk ‖ buyerCiphertext, 240 bytes)
         ‖ the referrer flag byte
         ‖ referrerPk bytes, when the flag is 01
hbody    = (SHA256(preimage) read as a little-endian integer) mod r
```

`note` is 241 bytes without a referrer and 273 bytes with one. A MINT is invalid if the hbody field of its payload is
not equal to this value.

## 6. CLAIM statement hash and proof

The statement is this JSON text, with no whitespace, object keys in the order shown (ascending by code point), all
text in ASCII:

```
{"domain":"ZSAT-CLAIM-v3:<network>","fees":{"feeOutputIndex":<feeOutputIndex>,"feeSats":<feeSats>},"payoutSeq":"<payoutSeq>","records":[],"referrerPayoutScriptHex":"<script>","ticket":{"buyerKeyIndex":"<buyerKeyIndex>","ownerPk":"<ownerPk>"}}
```

`<network>` is the network name of R §2. `<feeOutputIndex>` and `<feeSats>` are decimal numbers without quotes; the
other values are the decoded text of §4.3 inside quotes.

```
h = (SHA256(statement text) read as a big-endian integer) mod r
```

Note the byte order: big-endian here, little-endian for hbody.

The proof of §4.4 is a Groth16 proof over BN254 for the network's claim-owner verification key (R §2). It is verified
with three public inputs, in this order:

1. `h · h mod r`
2. `ownerId`
3. `h`

## 7. State root

### 7.1 Canonical value encoding

State values are built from null, booleans, numbers (integers), text, arrays and objects. `ser(v)` is:

| value | bytes |
|---|---|
| null | `00` |
| false | `01` |
| true | `02` |
| number n | `03` ‖ u32le(len(t)) ‖ t, with t the ASCII decimal text of n (`-` for negative, no leading zeros) |
| text s | `05` ‖ u32le(len(b)) ‖ b, with b the UTF-8 bytes of s |
| array | `07` ‖ u32le(count) ‖ ser of each item in order |
| object | `08` ‖ u32le(count) ‖ for each member, in ascending code-point order of the key: ser(key as text) ‖ ser(value) |

A number and the text of the same digits are different values with different encodings. R §9 says which each state
value is.

### 7.2 Sparse groups

A sparse group named `g` is a set of (key, value) pairs with distinct keys. Let `T(x) = ASCII("ZSAT-STATE-v2/" + g + "/" + x + "\0")`.

```
path(key)        = SHA256(T("path") ‖ ser(key)), read as 256 bits, first bit = most significant bit of byte 0
leaf(key, value) = SHA256(T("leaf") ‖ ser(key) ‖ ser(value))
node(left,right) = SHA256(T("node") ‖ left ‖ right)
empty[0]         = SHA256(T("empty"))
empty[d]         = node(empty[d−1], empty[d−1])        for d = 1 .. 256
```

The group root is the root of a binary tree of depth 256. The leaf of a pair is at the position given by its path:
at depth i (the root is depth 0), bit i of the path selects the left (0) or right (1) child. A subtree of height d
with no leaves has hash `empty[d]`. The root of a group with no pairs is `empty[256]`.

### 7.3 Append-only groups

An append-only group named `n` is an ordered list. During phase one every such list is empty, and its root is
`SHA256(ASCII("ZSAT-STATE-v2/" + n + "/empty\0"))`.

### 7.4 Group roots

| # | group | kind | root |
|---|---|---|---|
| 1 | `lots` | sparse | §7.2 |
| 2 | `entitlements` | sparse | §7.2 |
| 3 | `price` | fixed | SHA256(ASCII("ZSAT-STATE-v2/price\0") ‖ A ‖ B ‖ C), with A, B, C the §7.3 roots of the lists named `price/round-sales`, `price/history`, `price/events` |
| 4 | `notes` | content | SHA256(ASCII("ZSAT-STATE-v2/notes/root\0") ‖ ser(note tree root as text)) |
| 5 | `note-roots` | sparse | §7.2 |
| 6 | `referral-bindings` | sparse | §7.2 |
| 7 | `referrers` | sparse | §7.2 |
| 8 | `refunds` | append-only | §7.3 |
| 9 | `invalid-sales` | append-only | §7.3 |
| 10 | `nullifiers` | sparse | §7.2 |
| 11 | `stakes` | sparse | §7.2 |
| 12 | `digests` | append-only | §7.3 |
| 13 | `digest-consensus` | sparse | §7.2 |
| 14 | `deviant-stakes` | sparse | §7.2 |
| 15 | `upgrade` | content | SHA256(ASCII("ZSAT-STATE-v2/upgrade\0") ‖ ser(content)) |
| 16 | `upgrade-voting` | sparse | §7.2 |
| 17 | `scalars` | content | SHA256(ASCII("ZSAT-STATE-v2/scalars\0") ‖ ser(content)) |
| 18 | `voucher-settlements` | sparse | §7.2 |

The pairs of each sparse group and the content objects are defined in R §9.

### 7.5 The root

```
state root = SHA256( ASCII("ZSAT-STATE-v2/root\0")
                     ‖ for each group in the order of §7.4: u32le(len(name)) ‖ ASCII(name) ‖ group root )
```

It is written as 64 lowercase hexadecimal characters.

## 8. Fixed values

These values follow from §7 and R §9.3 and do not depend on the network. An implementation can check itself against
them.

```
ser(1)                = 030100000031
ser("1")              = 050100000031
ser(null)             = 00
ser([])               = 0700000000
ser({"b":1,"a":"x"})  = 0802000000050100000061050100000078050100000062030100000031
```

Group roots that stay constant through phase one:

```
lots              76fa0ca2be43a0ebb260514c6cd7e9bf7fbd860cec98f39ad19c003ba64937d5
price             0d87a6781b9a40bedb59fda79c324229ad4040769dcda47547156afc899ff534
notes             4a1219fdecc4aa36da7faa2c2d712b46935f5f2d0bc54c823e0000ea1b51e470
note-roots        e8513c1348887ff67aae922f3bed734d86bd9f5bba3e0e086dbf85451f9a235c
refunds           7a40630bd946b321f307bfe255c1dc2cb5a17497ef1c0c8114972a73e4cf2fa9
invalid-sales     2372adb6b79d0800845d264682fde78e80fac9bc0cd064b507f1b7e61c2b600c
nullifiers        d99d3855f1b80a96dc1f696276a3a54e3c67c017a7ae888a0bf20f83351fb407
stakes            39f0ddcd5b70d7061fd027948b877d3b9db71c54521c44bf1d465e1409f7bf5b
digests           65b3b5badf722431066945b684361fa6afd733e9c05487f39ccfc9ecea50e476
digest-consensus  83a109f95df0e50ab2f35ac92187fc391bfaf8c2e788e77b8ce157d89167ccbf
deviant-stakes    564c645391e0f5f784246905d875bb5220ca8dc7d56d20b6a02034642ab32e04
upgrade           5ba79071583f418a017b6ce40712a5a6357d5513d904e71aeaacb2b048f7a0c5
upgrade-voting    08c15bcff048d1600e259c3fa9f64f93b4b6cb470382b3a92fdb38df6bc8836d
```

Roots of the other sparse groups while they have no pairs:

```
entitlements         39652b7318791e6c37f6bdcd06a11c5e701128dbbbf1b77dec4921a5ccfa1380
referral-bindings    c75f358ca0cbd41c0bf17388adf2cda571bf0f6c7c24f9ca0b1f731b897499c1
referrers            08dbd9c1419addbe371af647a2314b1c623a7e132630b69e782c787ca23f71d7
voucher-settlements  c52c0d5461606ee37551bb90a3247b9bcfbe1526ea633331ef1325039546c43e
```

`voucher-settlements` with the single pair of period 1 for a mint start height of 1 (R §8: seal height 1009, snapshot
height 1004):

```
6b3fd583f0a52fd228f1a3708fb57d88641bdb70d075ebf077dd919763864b21
```

Chains of test blocks with the expected state root at each height where it changes are published with the reference
implementation, together with the parameter document (R §2) they use.
