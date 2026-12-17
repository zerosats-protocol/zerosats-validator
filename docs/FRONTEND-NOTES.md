# 给前端线程的说明（验证器 main，2026-10-30）

## 钱包 RBF 与时限费率提醒（2026-11-12）

钱包构造的 commit 和 reveal 里，自有资金输入（包括再次花费的 commit 找零）统一使用 nSequence `0xfffffffd`，发出 BIP125 可替换信号。LIST 例外，它的全部钱包输入都是 `0xffffffff`。载体 reveal 输入和卖家锚点输入保持 `0xffffffff`。

钱包（UniSat、OKX 等）对 commit 的"加速"会让已构造好的 reveal 作废：reveal 按 txid 花 commit 的载体输出，而载荷绑定了 reveal 的全部输出。应用层能做的加速只有两种：
- 用 reveal 的 P2A 输出或 commit 的找零做 CPFP；
- 用同一个资金输入，把 commit 和 reveal 整笔重做。

LIST 不能用 RBF：锚点预签名绑定 LIST reveal 的 txid。LIST 的 commit 卡住时，用 commit 找零做 CPFP；reveal 卡住时，用 reveal 的 P2A 做 CPFP。构造 CPFP 子交易用 wallet-api 的 `buildCpfpChild({ parent: { txid, vsize, feeSats }, anchor, fundingUtxos, changeScriptHex, targetFeeRateSatVb })`。
- `anchor` 填 reveal 的 P2A 输出 `{ kind: "p2a", vout, amountSats, scriptHex }`，或者自己的找零 `{ kind: "change", ... }`。
- P2A 输入用空见证花费，签名计划里不会出现它。
- 签好钱包输入后调 `finalize`，再用节点的 `submitpackage` 提交 `[父交易, 子交易]`；也可以等父交易进了 mempool 后，单独广播子交易。
- 父交易还有别的未确认祖先时（比如 reveal 前面的 commit），按由近到远的顺序放进 `unconfirmedAncestors`。子交易会保证"只有父交易"以及"父交易加任意一段较近祖先"这些组合，连同子交易都达到目标费率。
- 父交易已经在 mempool 里：直接广播子交易即可。
- 父交易进不了 mempool：才需要用 `submitpackage`，而且 Bitcoin Core 只接受"一个子交易加它的直接父交易"。commit → reveal → 子交易这种三代链会被整体拒绝（regtest 已确认），所以要先把 commit 加速上去。
- P2A 输出任何人都能花，第三方可以抢先花掉它，把它钉住。LIST 的 reveal 如果没有找零，P2A 就是唯一的 CPFP 出口；子交易广播失败时，照实告诉用户。
- 不使用 v3（TRUC）交易。
- 前端界面和慢出块的 regtest E2E 还没做。

从 `zerosats-e2e1/wallet-api` 导入 `assessDeadlineFeeRisk({ operation, tipHeight, deadlineHeight, feeRateSatVb, feeEstimates })`。`feeEstimates` 传节点 `/fees` 的完整返回，`deadlineHeight` 传该操作最后可确认的高度。返回 `{ blocksLeft, recommendedFeeRateSatVb, estimated, risk }`；`risk` 为 `"ok"`、`"tight"` 或 `"likely_late"`。
- `estimated` 为 `false` 时，表示节点没有费率估计，用的是最低转发费率。
- 所选费率只够更慢的目标时，只有剩余块数 ≤ 12 才报 `"tight"`。
- 截止高度已过时，`blocksLeft <= 0`、推荐费率和 `estimated` 都为 `null`、风险为 `"likely_late"`。

`deadlineHeight` 是最后一个可以确认的高度：
- MINT：`mintCloseHeight − 1`（提前售完导致的提前关闭无法预知）；
- LIST：使用最新检查点 R 时，为 R 之后第二个检查点的高度；
- 推荐人旧收款脚本：`changedAtHeight + 143`；
- BUY 省略已绑定的推荐人：`registrationHeight + 143`。它只计算提醒，不替前端展示或广播。

2026-11-08 更新：每份 MINT 为 9,000 ZSAT，每阶段 100 份（signet 仍为 2 份），每份奖励恰为
1,000 ZSAT。满售 2,100 份的买家与奖励总量为 21,000,000 ZSAT；前端从 core 参数读取这些值。

## 08h note 本地扫描

从 `zerosats-e2e1/market-settlement-browser` 导入
`scanNotesForViewKeys({ blocks, viewKeys, ownerPk, refundPublicKeys, refundRhoDomain, knownListings })`。`blocks` 可直接传
`/notes/scan` 返回的 `blocks` 数组；扫描器解析 `payloads[].payloadHex` 中的 TRANSFER 和 LIST，并读取每块公开的
`refunds: [{ listingTxid, lotIndex, spendingTxid, commitment }]`。退款列表按该块 refunds MMR 的 append 顺序排列；
浏览器凭本地派生的 refund 身份和 recognition 密文认出 LIST，再用 `deriveMarketNote` 本地派生退款 note，并数值核对
commitment。不要期待退款交易带有 TRANSFER 密文。

函数返回 `{ notes, listings, pendingEntitlements, warnings, spentNullifiers }`；每个 note 有 `spent`，余额只累加 `spent === false`
的条目。调用 `computeNullifier(note, spendSecret)` 可在浏览器本地用共识同一实现计算 nullifier；将 `/notes/scan`
每块的 `nullifiers` 在本机匹配，不要请求 `/nullifiers/:nf`，以免节点得知钱包追踪哪些 note。传入 `seedHex` 时，扫描器
以 MINT 的连续派生密钥和 gap limit 20 匹配公开 `mints[].buyerPk`；买家和引荐方分别按自己的 entitlement id 判断待领取状态。分段扫描时传回上一段的 `nextMintKeyIndex` 和历史 `claimedEntitlementIds`。`nextMintKeyIndex` 是已匹配的最大新序号加一，没有新匹配时保持输入值。以前各段的结果由前端合并：用 `applySpentNullifiers(notes, result.spentNullifiers)` 更新已花状态，用 `applyClaimedEntitlements(pendingEntitlements, result.claimedEntitlementIds)` 去掉已领取的待领取条目，然后再算余额。
对非种子恢复的其他 owner，传入本地 `spendKeys: [{ ownerPk, spendSecret }]`，让扫描器也能为这些 note 判定 spent；秘密只在本机内存使用。
将 `listings` 作为调用方钱包缓存跨分页持久化，并在下一页作为 `knownListings`
传回，这样第 100 块的 LIST 可匹配第 250 块的退款。缓存不是恢复所必需：只给 `seedHex` 和链上区块时，扫描器也会按
核心参数限定的退款序号范围扫描种子派生的 refund spend/view 身份。`warnings` 包含无效退款事件或派生 commitment 不一致的
公开事件。查看密钥和种子只在本机内存使用；找零只有在 ownerPk 与调用方指定的找零身份、view key 序号与调用方标记一致时
才标记为 change，无法确认就保持 false。测试也可传预解码的 `block.notes` 条目。

`/notes/scan` 每块还提供 `nullifiers`（接受的 TRANSFER、LIST、STAKE nullifier 十进制值，按交易和输入顺序）、`mints`
（公开 buyerPk、奖励 owner 与角色、奖励值、份额、阶段、总价、分配金额及 entitlement id）和 `claims`（已领取 entitlement id 与 CLAIM note 恢复字段）。节点随 block record 保存这些
投影，重组时与区块一起回滚；数组只包含公开链上数据，不要按 owner 向节点查询。

## 08e2 查看密钥与签名前确认（2026-11-01）

- 所有找零和退款查看密钥从钱包 seed 派生：从 `zerosats-e2e1/consensus/browser` 使用
  `deriveViewSecretFromSeed({ seedHex, keyIndex })`。身份地址占用序号 0；找零和退款序号从 1 开始，恢复时按序号扫描。
  MINT 继续使用 `deriveMintViewSecretFromSpendSecret`，以兼容已有 MINT 密钥。
- 调用钱包签名之前，用 `describePsbt(psbtBase64, { network, ownScriptHexes })` 展示最终 PSBT 的每个输出：地址、聪数、脚本及角色代码。
  角色代码为 `P2A`、`TREASURY`、`VOUCHER_POOL`、`PRIVACY_PAYOUT`、`NO_REFERRER_PAYOUT`、`CHANGE`、`PAYMENT`。
  `ownScriptHexes` 只列出当前签名人的脚本；不传时不会猜测为 `CHANGE`。前端应按代码翻译展示文本。
- `WalletAdapter.signPsbt` 的 UniSat/OKX 实现在 `zerosats_web/src/wallet/adapters.ts`；请求需显式传 `toSignInputs`
  （只含用户本人要签的输入）和 `autoFinalized: false`。签名页先展示 `describePsbt` 解析的输出，签完后验证并广播自己定稿的交易。
- 旧字段名 `witnessPayloads` 曾出现在 wallet-api draft 和 `finalize` 入参中。验证器现已移除 draft 字段和该入参；前端侧须删除
  对旧字段的读取，并改为 `finalize(signedPsbtOrArray)`。之前的前端 README 示例也应同步替换。

## Wallet key derivation (08e1)

Import `buildDerivationMessage`, `isOfficialOrigin`, `deriveSpendKeys`, `estimatePassphraseKdfMs`,
`signDerivationMessageTwice`, `verifyDeterministicSignatures`, `compareMintBuyerPk`, and `planKeyMigration` from
`zerosats-validator/consensus/browser`. The only accepted signing purpose is `spend-key-v1`; show its returned three-line
text verbatim and request ECDSA signatures twice. Continue only when the signature bytes match exactly. A mismatch
returns `WALLET_SIGNATURE_NOT_DETERMINISTIC`, because those wallet signatures cannot reliably recover a key.

Pass `account: { address, publicKeyHex }`, the connected account. Mainnet and the rehearsal refuse without it; signet and
regtest go on and name a failed check in `accountWarning`.

Mainnet key-v1 signs these exact ASCII lines joined by `\n`, without a trailing newline:

```text
Zerosats - sign only on zerosats.com
This signature creates your ZSAT private keys. Any other website asking you to sign this text is phishing.
network: mainnet - key-v1
```

Regtest key-v1 signs this exact ASCII message:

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

Changing any signing byte changes wallet keys. Mainnet starts at key-v1; future message changes require key-v2.

`signature` may be the wallet's base64 text or its 65 bytes; a wallet that refuses returns `WALLET_SIGNATURE_FAILED`.
Call `deriveSpendKeys({ signature, passphrase })` first for the seed, long-term spend secret, view secret and view
public key. Then call `deriveSpendKeyIdentity({ spendSecret, viewPk, network })` from
`zerosats-validator/market-settlement-browser` (it loads Poseidon) to calculate the owner key and ZSAT address.
`seedHexFromSignature` returns the same seed, so MINT and BUY one-time keys come from it too.
Only r || s enters the seed, so the same key gives the same ZSAT keys in any wallet. A wallet usually has a different
private key per address type (Taproot, Segwit, Legacy), so the connect screen must tell the user
"请始终用同一个地址连接". It applies NFKC normalization and the frozen `scrypt-v1`
parameters when a passphrase is present. Keep the seed and secrets in memory only. `compareMintBuyerPk(derived, onChain)` returns an
advisory warning when `deriveMintOneTimeKeyFromSeed({ seedHex, keyIndex }).buyerPk` at a MINT's key index differs
from that MINT's on-chain buyerPk. `planKeyMigration` covers unclaimed
MINT, ZSAT and privacy notes, stake, listings,
non-migratable referrer identity, and loading both keys for scanning. Device coverage is in
[`docs/WALLET-DEVICE-CHECKLIST.md`](WALLET-DEVICE-CHECKLIST.md); its rows remain to be completed on physical wallets.

08d1 起，正式 CLAIM 使用内联 Taproot leaf 载体，载荷 ticket 不再包含 commitment；前端若自行拼 CLAIM，必须按 v3 编码并在 reveal txid 确定后用共享推导函数恢复 note。

前端只引用验证器，不复制也不修改验证器代码。下面是 06b 合并（9be42275）、地址模块合并（6396bf9d）和开市规则调整之后，前端需要知道的接口。

## 1. 正式路径的市场重放

入口：`@zerosats/zsat-core` 的 `replayMarketBlocks`、`applyMarketBlock`、`rollbackMarketBlocks`（`packages/zsat-core/src/index.mjs`）。e2e1 的 `src/market-chain-replay.mjs` 有一个同名包装，会补上历史解码器和 CLAIM 证明校验器。

```js
const result = await replayMarketBlocks({
  blocks, // [{ height, blockHash?, transactions: [...] }]，按高度排序
  config, // 正式参数，network = regtest/signet/mainnet
  claimAware, // 可选
  verifyMint,
  verifyClaimOwnerProof,
  verifyListing,
  verifyBuy,
  verifyMultiBuy,
  verifyTransfer,
  verifyStake,
  verifyHistoricalDigestHbody, // 可选校验器
  initialNoteCommitments, // 可选
  initialLedger,
  initialNodeLedger, // 分段续接时传上一段结果的 ledger / nodeLedger
  initialMintedShares,
  initialMintedAtomic,
  initialPendingClaimAtomic,
  initialCirculatingAtomic,
  initialBurnedAtomic,
  initialLockedAtomic, // 可选，默认 0
});
// result: { events, stateRoots, ledger, nodeLedger, marketPriceView, statusView, stateRoot, state, ... }
```

正式入口传入下面这些参数会直接报错：

| 参数                                                                                     | 原因                                                                                   |
| ---------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `initialMintTxids`、`ignoredMintTxids`                                                   | 只允许在历史重放 `replayHistoricalMarketBlocks` 中使用，正式路径不要再传，空数组也不行 |
| `allowHistorical: true`，或块上带 `allowHistorical`                                      | 只能走历史入口                                                                         |
| `onStateRoot`、`marketUndoWindowBlocks`、`includeStateProjection`、`testScaleParameters` | 只供测试入口使用                                                                       |

其他变化：

- 正式重放中，`stateRoots` 的每一行只有 `{ height, blockHash, stateRoot, ... }`，**不再带完整的 `state`**。完整状态只放在结果顶层的 `result.state`（最后一块）。
- `applyMarketBlock({ block, ...同上 })` 增量应用一块。`rollbackMarketBlocks({ blocks, rollbackToHeight, initialLedger, initialNodeLedger, config, ... })` 在 2,016 块以内用 undo 回滚，超出窗口时从创世重放，两条路径结果相同。回滚后的 `marketPriceView` 和 `statusView` 以回滚高度为准。
- e2e1 CLI：`node src/market-chain-replay.mjs --config <config> --block <h> <file> …`。`--mint-report` 必须和 `--allow-historical` 一起使用。

## 2. 新的状态根（state root v2）

| 链                                                      | v2 根                                                              | 用途                                |
| ------------------------------------------------------- | ------------------------------------------------------------------ | ----------------------------------- |
| M3 `fixtures/m3-strict-mini-final-v10`（5,043 块，06c） | `c140e9de0e57d3cc29269d06beddfaffa267154d0d87806d1324f1a9bf8cca29` | **当前**：全部新规则、当前验证密钥  |
| M3 `fixtures/m3-strict-mini-final-v9`（5,043 块）       | `c4aa1a29f0a157882e35ce28303ade899ada942707dc788aee822e5decb1b076` | 历史：08b1 之前的密钥，市场交易为 0 |
| M1 `fixtures/h2/closeout-e`（1,043 块）                 | `13bb8844ccc907de9b44427c37a0c93f6b1215a3b67444e1468e9f3ddb417e7a` | 历史：旧规则生成，只接受 MINT 229   |

以 `e2e1/scripts/replay-root-vectors.mjs` 为准（`M3_V10_STATE_ROOTS`、`M3_STATE_ROOTS`、`M1_STATE_ROOTS`），`npm run check` 每次都会对照。本节之前写的 M1 `578197e4…`、M3 `5daf913b…` 已过时，不要再用。

v10 接受数：MINT 121、CLAIM 13、STAKE 3、DIGEST 18、LIST 12、BUY 32、CANCEL 5、TRANSFER 13、UNSTAKE 1；有意构造的拒绝 8 笔。市场在高度 894 开市（测试规模参数下 3 个有效节点，加 144 块预热）。链上有方案 R 的完整样例：推荐人 MINT `009587a42569c95ddd2aba583f739201af5cfae29a8f6d73a7b683534d79c787`，只登记的 CLAIM `44ece0ed6b51604f1f9b5eab324499e5b49172f1c7c4f95a898c0943f7eb3264`，之后付给推荐人 31,406 sats 的 BUY `be4247a27f7c7eb9a87f1a44c12f28f0a0606f60b3f57157aa3d2f1ccd31486b`。前端的 regtest 演示和快照可以改用 v10。

如果前端的 mock 或快照里写死了旧根，需要换成上面的值。

### 08a referral and digest API

`buildClaim` accepts optional `referrerPayoutScriptHex` (standard script hex). The CLAIM owner proof binds this
field, and it is registered under the single **proven owner** of the claimed records (the referral code = that
owner's ownerPk, i.e. the buyerPk of its MINT), never under the ticket owner. A CLAIM that sets it must claim records
of exactly one owner. The owner may change the script later with another CLAIM, at least 144 blocks after its
registration or last change (see 08c 第 5 步).

`buildReferrerRegistration` builds the CLAIM v2 registration-only form without selecting entitlements. Pass
`registrationOwnerId`, `referrerPayoutScriptHex`, carrier funding, and one locally
generated `claim_owner` proof result for that owner. It has an empty `records` array, consumes normal carrier fees,
creates no ZSAT note, does not require or consume a buyer key index, and is available at or after mint close. The
registration script can be changed under the same 144-block rule. Do not pass record IDs with `registrationOwnerId`.
An activated rule version newer than this software's supported version is a wallet upgrade warning; the validator
continues validating the v1 payload and keeps pre-upgrade listings available.

Referral rules after audit fix A1 (option R, coordinator 2026-10-30):

- Eligibility: an ownerPk that has minted at least one share is referral-eligible from that MINT on (no payout
  script yet). MINT-time referral rewards are ZSAT notes owned by the referrer's ownerPk, so they work during the mint
  period and only the real key holder can claim them.
- BUY 5% (BTC): paid only to a referrer that is eligible **and** has registered a payout script at CLAIM. A buyer
  bound to a referrer that has not registered yet pays the no-referrer address instead; the BUY is valid and the
  lifetime binding is unchanged. The wallet (`buildBuy`, `previewFees`) already quotes it this way.
- A new buyer cannot use a referral code whose owner has not registered a payout script yet (the code is reported as
  not eligible).

`getDigestWarnings(record, height)` is an advisory wallet helper exported from `zerosats-e2e1/consensus`.
`divergencePausesTrading` is deprecated and always returns `false`. A stake is DEVIANT only when its reported
root differs from the local computed root at that height; root majorities do not decide correctness.

### 08c referral registration grace and BUY qualification

Referrer payout registration records its confirming block height `R` in consensus state. Through `H < R +
REFERRER_REGISTRATION_GRACE_BLOCKS` (144 blocks), a BUY by an already bound payer is valid with either the
registered referrer payout or the prior no-referrer form. At `H >= R + 144`, the bound referrer payout is mandatory.
Wallet BUY construction and fee previews default to the registered payout during the grace window. A successfully
accepted BUY with gross buyer spend of at least `MIN_REFERRAL_QUALIFYING_BUY_SATS` (100,000 sats) grants referral
eligibility to its declared `buyerPk`, using the same referrer registry as MINT. Since the minimum lot price is also
100,000 sats, every valid BUY qualifies (project decision). Only an owner-proven CLAIM may register that
owner's payout script; BUY cannot register one.

A multi-lot BUY that declares any lot which is not buyable (`open` or `upgrade_expired`) is invalid as a whole. This
never voids a buyer's paid BTC: a lot becomes `sold` or `refunded` only when its anchor output is spent, and every BUY
must spend that same anchor, so a BUY racing an earlier spend is a Bitcoin double spend that cannot confirm (project decision). Wallet `buildBuy` refuses unbuyable lots (`sold`, `refunded`) at construction.
It also refuses `upgrade_expired` lots with `BUY_LOT_UPGRADE_EXPIRED` unless the caller passes
`allowUpgradeExpired: true` (only the literal `true`): consensus still settles them at the listed price, but the rules
no longer offer them for sale, so the order book shows only `open` lots.

## 3. 隐私收款地址（从 `zerosats-e2e1/consensus` 导入）

```ts
import {
  ADDRESS_HRP, // { mainnet: "zsat", signet: "tzsat", regtest: "rzsat" }
  ADDRESS_VERSION_V1, // 0
  ADDRESS_ERROR_CODES, // 错误码表，见下
  ZsatAddressError, // error.code 为 ADDRESS_* 字符串
  encodeZsatAddress, // ({ network, ownerPk: bigint | 十进制字符串, viewPk: Uint8Array | 64 位 hex }) => string
  decodeZsatAddress, // (address, network) => { network, version, ownerPk: 十进制字符串, viewPkHex }
} from "zerosats-e2e1/consensus";
```

- 格式：bech32m，数据为 `version(0x00) ‖ ownerPk(32 字节) ‖ viewPk(32 字节)`。主网地址 115 字符，signet 和 regtest 116 字符。不受 90 字符上限约束，但超过 116 字符直接拒绝。
- 错误码，可以直接用来显示提示：
  - `ADDRESS_IS_BITCOIN_ADDRESS`：粘贴的是比特币地址，包括 bc1/tb1/bcrt1 开头的地址和 1/3/m/n/2 开头的 base58 地址；
  - `ADDRESS_WRONG_NETWORK`：是 ZSAT 地址，但属于另一个网络；
  - `ADDRESS_MIXED_CASE`：大小写混用；
  - `ADDRESS_BAD_CHECKSUM`：校验和错误；
  - 其余（`MALFORMED`、`UNKNOWN_HRP`、`INVALID_PADDING`、`UNKNOWN_VERSION`、`WRONG_LENGTH`、`INVALID_OWNER_PK`、`INVALID_VIEW_PK`、`NOT_A_STRING`、`UNKNOWN_NETWORK`）一律当作“地址无效”。
- 地址只接受全小写或全大写（二维码可以用全大写）。解码结果中的 `viewPkHex` 一律是小写。
- 每个网络各有 3 组黄金向量，见 `e2e1/docs/ENCODING.md` 的 “Receiving address” 一节，也可以直接读 `e2e1/fixtures/encoding-v1/address-vectors.json`。

## 4. wallet-api 参数变更（旧 → 新）

| 位置        | 旧                                          | 新                                                                                        |
| ----------- | ------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `buildMint` | `referrerSpendSecret`、`referrerViewSecret` | `referrerAddress`（推荐人的 ZSAT 收款地址，按 `statusView.config.protocol.network` 解码） |

`buildMint` 如果收到旧参数会直接报错；收到比特币地址、其他网络的地址或无效地址时，抛出带 `ADDRESS_*` 错误码的异常。导出名都没有改。
`/status` 和 status view 暴露共识字段 `mintStartHeight`；前端用它显示 MINT 倒计时，它是首个允许包含 MINT 的区块高度。
`buildMint` 仅在 `tip + 1 >= mintStartHeight` 时构造交易，避免官方 commit 在 MINT 起始前确认；非官方提前确认的 commit 仍可支付，
但 reveal 的推荐绑定会因付款方不可追溯而忽略（`PAYER_UNRESOLVED`）。

## 5. 开市门槛、兜底开市、分歧暂停（project decision）

这些常量从 `zerosats-e2e1/consensus` 导入，`getConsensusParameters()` 里也有：

| 常量                                     | 值              | 含义                                                                |
| ---------------------------------------- | --------------- | ------------------------------------------------------------------- |
| `MIN_VALID_NODES_TO_OPEN`                | **10**（原 20） | 有效质押节点达到这个数，再预热 `OPEN_WARMUP_BLOCKS`（144 块）后开市 |
| `MARKET_OPEN_FALLBACK_DELAY_BLOCKS`      | 1,008           | 铸造结束高度 + 1,008 块（约一周）后如果仍未开市，门槛降为下一行的值 |
| `MIN_VALID_NODES_TO_OPEN_AFTER_FALLBACK` | 1               | 兜底开市门槛，同样要预热 144 块                                     |
| `MIN_ACTIVE_STAKES_FOR_DIVERGENCE_PAUSE` | 4               | 活跃质押少于 4 个时，DIVERGED 只作提示，不暂停交易                  |

- 开市以后不会再关市。
- 前端里写死 20 的地方要改成读 `MIN_VALID_NODES_TO_OPEN`，目前有：`api/mock-network-status.ts`、`node/stage.ts`、`pages/MarketPriceLadder.tsx`、`pages/NodePage.tsx`、`pages/HomePage.tsx`。
- 开市进度可以这样显示：“有效节点 x / 10；铸造结束后第 1,008 块起只需 1 个节点”。
- 是否因分歧暂停交易，用 `divergencePausesTrading(digestConsensusRecord)` 判断（从 `zerosats-e2e1/consensus` 导入），不要自己比较节点数。

## 6. 转账输出 rho 由电路约束（08b1，审计 M1）

- 转账电路（TRANSFER、LIST、STAKE 共用）现在要求 `rhoOut[i] = Poseidon(TRANSFER_RHO_OUT_DOMAIN, nf0, nf1, i)`。浏览器端的证明生成器必须用 `deriveTransferOutputRhosForInputs([sk0, sk1], [rhoIn0, rhoIn1])`（core `rules/transfer-rho.mjs`）得到两个输出 rho，不能再随机生成，否则 witness 会失败。
- 前端如果有自己生成证明的路径，每个输出（包括 dummy 输出）的 `s` 都要用随机数生成且必须非 0，否则无法生成证明。
- 验证密钥已经更换：当前 `VERIFICATION_KEY_SHA256.transfer2x2Referral = d4064181…0bbe`，仅测试用。前端如果自带 wasm、zkey、vk，需要换成验证器 build 里的新文件。
- 钱包在选择可花费的 note 之前，必须先调用 `selectSpendableNotesByRho(notes)`（从 `zerosats-e2e1/consensus` 导入）：同一 `(ownerPk, rho)` 的 note 只保留金额较大的一张（金额相同时保留 commitment 较小的一张）。每张 note 都必须带规范的 `commitment`，否则函数会报错。

## 7. 新入口与新导出（队列第 5 项）

- **轻量入口 `zerosats-validator/consensus/params`**：只导出常量，不带任何重的依赖，适合放进首屏打包。`zerosats-validator/consensus` 通过 `export *` 包含其中全部常量，另外再导出各个函数。包已经声明 `"sideEffects": false`。
- 新增常量：`MAX_CLAIM_RECORDS`（50）、`MINT_DURATION_BLOCKS`（12,096；含首尾共 12,097 个高度，signet 共 145 个高度）、`SELLER_PAYOUT_BPS`（9,200）、`REFERRER_FEE_BPS`（500）、`NODE_FEE_BPS`（300）、`MARKET_BPS_DENOMINATOR`（10,000n）、`MARKET_DUST_THRESHOLD_SATS`（546n）、`VOUCHER_FEE_COVER_SATS`（4,000n）、`BITCOIN_ADDRESS_HRP`。`requiredVouchers(vsize, feeRateSatPerVb)` 已替代固定 3 sat/vB 上限和固定扣 1 张的策略。
- `NETWORK_MARKET_PARAMETERS[network].noReferrerPayoutAddress`：无推荐人收款地址，由收款脚本推导（regtest 为 `bcrt1pnc76…m5ccz`；未配置的网络是 ""）。
- 新增函数（从 `zerosats-validator/consensus` 导入）：`quoteMarketBuy({ grossSats, k, hasReferrer, rules })`（`rules` 用挂单的 `ruleSnapshot`）、`quoteCurrentPriceListingBurn({ currentPrice, lots })`、`getMarketPriceView({ ledger, height })`、`getMarketOpenStatus(record, height, NETWORK_MARKET_PARAMETERS[network])`。最后一个的 record 为 `{ marketOpenedAtHeight, marketCandidateSinceHeight, validNodeCount, mintCloseHeight }`，返回 `open`、`requiredNodes`、`fallbackActive`、`fallbackHeight`、`opensAtHeight` 等字段，规则与共识共用同一个函数。
- `getMarketPriceView` 返回以下限速信息：
  - `priceDownTicksRemaining`：含当前块的 144 块窗口中，剩余可下降档数。
  - `nextPriceDownAllowedHeight`：有额度时为当前高度；额度为 0 时为最早降档记录滑出窗口的高度。
  - `timeoutPriceDropHeight`：超时门槛和额度恢复后的首个评估块中较晚的高度。若超时评估已过，返回
    下一个可执行评估块，避免展示已过去的高度。
- `estimateTxVsize("TRANSFER", { inputCount, outputCount })` 和 `estimateTxFeeSats("TRANSFER", ...)`：默认是 2 个输入、1 个输出，揭示交易 405 vB（按 M3 链实测）；3 个输入是 452 vB（实测）；其他组合每多一个输入加 91 vB（P2SH-P2WPKH，钱包允许的最大单签见证输入）、每多一个输出加 43 vB（保守估计）。只转隐私券的 TRANSFER 大小相同。
- **请前端改掉直接引用验证器内部文件的相对路径**。`check-frontend-imports` 现在会把它们逐条列成警告，并给出应改用的入口；新增这类引用会直接报错。目前有 7 处：
  - `validator/market-opening-constants.ts`、`validator/market-policy.ts`、`validator/mint-economics.ts`、`validator/claim-constants.ts` → 改用 `zerosats-validator/consensus/params`
  - `validator/market-policy.ts`（market-policy）、`validator/market-price-view.ts` → 改用 `zerosats-validator/consensus`
  - `pages/ClaimBenchPage.tsx` 和 `wallet/regtest-client.ts` 的 `claim-owner-browser.mjs` → 改用 `zerosats-validator/claim-owner-browser`
  - `wallet/regtest-client.ts` 的 `market-key-derivation-browser.mjs` → 改用 `zerosats-validator/market-key-derivation-browser`
    改完一处，就要从 `scripts/check-frontend-imports.mjs` 的 `LEGACY_DEEP_IMPORTS` 里删掉对应的那一条（否则检查会报错），这一步由验证器线程来做。

## 8. 铸造阶段报价与现价评估（08a3）

- 铸造报价直接调用 `quoteMintAtomicPayment` / `allocateMintPayment`（`zerosats-validator/consensus`）；整份兼容入口仍可用 `quoteMintPayment` / `affordableMintShares`。不要在前端复制档位算法或读取配置里的 `stage_shares`。正式档长来自 `CONSENSUS_MINT_ECONOMICS.stageShares`。
- `buildMint` 与 `previewFees` 使用 consensus 的 atomic 档位报价。状态中的 `mintSoldAtomic` 是唯一售出计数，`mintedShares` 仅为 `floor(mintSoldAtomic / ATOMIC_PER_SHARE)` 的显示兼容值；MINT 载荷的 `requestedShares` 仍为整数上限，分配结果可以是零头 atomic。
- 市场每六块最多评估一次价格。少于三笔成交不调整；达到三笔后按成交额加权中位数计算，单次最多移动一个价格档。三笔门槛从 consensus 参数 `PRICE_MIN_SALES_FOR_ADJUSTMENT` 导入。
- stake 状态不再在每个 stake 记录里暴露 `digests` 数组；钱包状态读取 `nodes.digests`，并按 `stakeTxid` 关联。digest 历史由共识单独提交到 MMR。

## 9. 隐私券单独转账（08b2，project decision）

- 给收款人的 note 要么只带 ZSAT，要么只带隐私券，不能两样都有。只转隐私券（ZSAT 为 0、隐私券 ≥ 1）是允许的。
- 这是钱包规则，不是共识规则：电路分不清哪个输出是收款人、哪个是找零或自己合并，找零和合并的 note 仍然可以两样都有。因此不改电路、不换验证密钥，状态根不变。
- `createKnownNoteSpendProof`（`recipient` 不为空时）拒绝生成“金额 > 0 且隐私券 > 0”的收款 note，并在结果里写 `recipientOutputIndex: 0`（自己合并时为 `null`）。`buildTransfer` 只要看到这个标记或 `recipientCredits` 就检查：先用第 0 个 `outputNotes` 的字段重算 commitment、和证明里的第 0 个输出对上，再查规则。报错含 `either ZSAT or privacy credits, not both`；note 被改过时报 `does not match the proof's first output commitment`。新导出 `RECIPIENT_OUTPUT_INDEX`（`e2e1/src/transfer-recipient-policy.mjs`）。规则只在 `e2e1/src/transfer-recipient-policy.mjs` 一处实现。
- 前端：同时想给对方 ZSAT 和隐私券时，拆成两笔转账；现有的 `voucher-transfer.ts`（只转隐私券）流程不受影响。

## 11. 浏览器入口 `./consensus/browser`（2026-10-31）

- 浏览器里请从 `zerosats-e2e1/consensus/browser` 导入。它包含 `./consensus/params` 的全部常量，以及 `getDigestWarnings`、`getMarketOpenStatus(record, height, params)`、`computeNoteTreeRoot(leaves, depth?)`（异步，返回十进制字符串，与节点重放用的是同一个函数）、`getMarketPriceView`、`quoteMarketBuy`、`quoteCurrentPriceListingBurn`、`estimateTxFeeSats`、`estimateTxVsize`、`decodeZsatAddress`、`encodeZsatAddress`、`ADDRESS_ERROR_CODES`、`ZsatAddressError`、`GENESIS_RULE_VERSION`、`RECIPIENT_OUTPUT_INDEX`。
- 依赖图不含 circomlibjs、snarkjs、blake-hash、ffjavascript 和 Node 模块，也不用 `Buffer`、`process`；`test/consensus-browser.test.mjs` 会检查。Poseidon 用的是 `@noble/curves` 的纯 JS 实现（`computeNoteTreeRoot` 就靠它）；需要证明的功能仍然在 `./claim-owner-browser`、`./market-key-derivation-browser` 和 wallet-api 里。
- `./consensus` 不变，Node 环境照常用。

## 12. 现价限速与 LIST 折价销毁（08f）

- 价格每六块评估一次；任意连续 144 块（含当前块）实际下降最多 6 档。36 块无人买降档和低价成交中位数降档共用额度，上涨不受限。超过额度时价格保持不变，`priceEvents` 保留 `trigger` 并标记 `rateLimited: true`。
- LIST 低于现价时，`burnBps = min(5000, floor((现价 - 挂单价) * 10000 / 现价))`，每个 lot 的销毁量为 `floor(数量 * burnBps / 10000)`；两步均向下取整。现价或更高挂单的 burnBps 为 0。例：40 挂 38 为 500 bps，40 挂 30 为 2500 bps，40 挂 19 封顶 5000 bps，120 挂 119 为 83 bps。
- 前端 burn 上限使用 `MAX_LISTING_BURN_BPS`。
- LIST fee preview 使用共识报价校验最小 lot 金额、单价和 vPub 输出；若传入 `priceSats` 与取整后的单价金额不符会拒绝（与 LIST 验证一致）。

## 08c 第 3 步：买家地址与推荐绑定（W1）

- 买家地址 = carrier 资金地址（`carrierFundingUtxo` 的脚本）；没有 carrier 时是第一个付款输入。验证器用这个地址查和写推荐绑定，规则在 zsat-core 的 `payerScriptForTransaction`。
- `buildBuy` 按 `carrierFundingUtxo` 的地址查绑定；找零仍然回到 `buyerUtxos[0]` 的地址。carrier 和付款可以来自不同地址。
- 前端如果调用 BUY 手续费报价并传 `payerScriptHex`，要传 carrier 资金地址的脚本，不要传付款 UTXO 的脚本，否则报价里的推荐人可能和实际构造的不一致。

## 08c 第 5 步：推荐人更换收款脚本（R3）

- 怎么换：推荐人本人发一笔带 `referrerPayoutScriptHex` 的 CLAIM（可以是只登记、不领取的 CLAIM，用 `buildReferrerRegistration`）。登记在 claim_owner 证明的那个 owner 名下，别人无法替他更换。
- 间隔：两次更换（含首次登记）至少相隔 144 块；太早的更换让整笔 CLAIM 无效。钱包提前拦截，错误码 `REFERRER_PAYOUT_CHANGE_TOO_SOON`。
- 宽限期：更换后 144 块内，BUY 付旧脚本或新脚本都有效；从第 144 块起只认新脚本。钱包构造 BUY 时总是付新脚本。
- 新脚本必须是标准脚本，且不能是正在质押的节点收款脚本（报 `CLAIM referrer payout script belongs to an active stake`）。
- 状态里推荐人条目多了 `previousPayoutScriptHex` 和 `changedAtHeight`（只在更换过之后出现）。

## 10. 无推荐人时的铸造奖励地址（协调方 2026-10-31）

- 没有推荐人的 MINT，推荐奖励 note 归一个固定的隐私地址。现在它可以显示成完整的 ZSAT 地址：`NETWORK_MINT_PARAMETERS[network].noReferrerRewardAddress`（从 `zerosats-e2e1/consensus` 或 `./consensus/params` 导入）。
- 这个地址由 `noReferrerRewardOwnerId` 和 `noReferrerRewardViewPkHex` 用 `encodeZsatAddress` 推导，不另外存一份。regtest 是 `rzsat1qz5y8dn3zhlhfrnw5s7aquxmgz9yvkyf7n3ryz4p7n8hpuc3jt0smc26q6d60k5pf63e6gmjxykauv29nuxewj3jzguxfwuk5xe7yzmdyty09e`，signet 用同一组测试值（前缀 `tzsat`）。mainnet 还没有 view key，值为 `null`，到 M12 由项目方离线生成后填入。**遇到 `null` 只显示说明文字，不要显示空地址或占位地址。**
- view key 只用于显示，以及让任何人核对这个地址收到的奖励，不进共识。
- 共识变化：只要配置里写了网络（`protocol.network`），无推荐人的奖励 note 就一律归该网络的 `noReferrerRewardOwnerId`（`rules/mint-notes.mjs` 的 `noReferrerRewardOwnerId`，只在这一处取值）；节点配置里的 `referral.no_referrer_reward_owner_id` 不再决定归属，写了但不一致会在启动时被拒绝。以前直接用配置值，不同节点配置不同就会分叉。没写网络的测试配置仍用自己的值。
- signet 用的是测试值，它的花费密钥是公开的测试数据，任何人都能领取 signet 上的这类奖励；只用于测试，不代表正式网络的去向。

## 08c 第 6 步：付款目的地和验证密钥只认内置常量（W4）

- 钱包构造 MINT、BUY、LIST、CLAIM、STAKE、TRANSFER、CANCEL 时，金库、隐私券、无推荐人、P2A 脚本一律取自内置的网络参数，statusView 里的同名字段只用来比对。
- 比对函数从 `./consensus/browser` 导出：`assertStatusViewMatchesProtocol(statusView, network)`。不一致时抛 `ProtocolValueError`，`code` 为 `STATUS_VIEW_MISMATCH`，`field` 写明是哪个字段（例如 `config.mint.treasury_script`、`proofKeys.claimOwner`）。前端对每个查询的节点都调用一次；任何一个节点不一致，就不要用它的数据，并提示用户。
- 验证密钥按“规范 JSON”（键排序、无空白）的 SHA-256 比对，与节点序列化方式无关；`canonicalVerificationKeySha256(key)` 也已导出。
- `protocolDestinations(network)` 返回内置值；某个网络还没定的值是 `null`（目前 signet 和主网的金库、隐私券、无推荐人地址），钱包遇到 `null` 会拒绝构造交易，错误码 `PROTOCOL_VALUE_UNSET`，`field` 写明字段名。
- 新增参数：`P2A_MARKER_SCRIPT_HEX`（`51024e73`）、`VERIFICATION_KEY_CANONICAL_SHA256`。
- （08c 第 5 步补充，对称规则）节点质押（STAKE）选用的收款脚本，如果已经被某个推荐人登记为收款脚本，这笔 STAKE 无效；钱包构造时提前拦截，错误码 `STAKE_PAYOUT_IS_REFERRER_SCRIPT`。推荐人那一侧的错误码仍是 `REFERRER_PAYOUT_IS_STAKE_SCRIPT`。

## M5 隐私券第 1 步（代发记账、扣券数）

- `requiredVouchers(vsize, feeRateSatPerVb)`（`./consensus/params`）：max(1, ceil(手续费 / 4000))，vsize 和费率可以传 BigInt 或数字（数字可以带小数），≤ 0 抛 RangeError，返回 BigInt。`VOUCHER_FEE_COVER_SATS = 4000n`。
- `FULL_PRIVACY_VOUCHER_DEBIT_COUNT` 已弃用，只为前端过渡保留（LEGACY：`scripts/check-frontend-imports.mjs` 的 `DEPRECATED_EXPORTS`）。前端改用 `requiredVouchers` 后由验证器线程删除。`FULL_PRIVACY_MAX_FEE_RATE_SAT_PER_VB`、`redeemVouchers`、`verifySettlementSigners` 和券的过期字段已删除。
- `previewFees`：TRANSFER 和全隐私 LIST 的结果带 `requiredVouchers`（数字）。LIST 的 `privacyMode` 默认 `semi_private`，不扣券。
- 全隐私 LIST 在 M5 第 3 步（节点出资的中继流程）完成前不要开放给用户。

## 08h 第 2 步：浏览器钱包入口 `./wallet-browser`

- 浏览器构造统一从 `zerosats-e2e1/wallet-browser` 导入：`buildPsbt`、`planFunding`、`finalize`、`buildMint`、`scanMintKeys`、`prepareClaim`、`buildClaim`、`claimChunkCount`、`buildReferrerRegistration`、`prepareList`、`buildList`、`buildBuy`、`buildCancel`、`createRandomBuyerKeyIndex`、`prepareStake`、`buildStake`、`buildDigest`、`buildUnstake`、`prepareTransfer`、`buildTransfer`、`scanEncryptedNoteFromSeed`、`scanRefundNoteFromSeed`、`tryDecryptCommittedNote`、`tryDecryptRefundRecognition`、`buildVoucherBuy`、`requestRelayQuote`、`buildRelayedTransactionDraft`、`submitRelayedTransaction`、`setWalletNetwork`。
- `setWalletNetwork(network)` 在应用启动时调用一次，`network` 为 `mainnet`、`signet` 或 `regtest`。需要网络编码/地址、构造或签名 PSBT 的操作依赖这个设置。
- `buildPsbt({ inputs, outputs, lockTime? }, options?)` 接 PSBT 输入和输出；`finalize(signedPsbt)` 接一个或多个签名后的 PSBT base64。交易构造器参数分别为：MINT 的 `buildMint(intent)`；CLAIM 的 `prepareClaim(intent)`、`buildClaim(prepared, proof)`、`buildReferrerRegistration(intent)`；LIST 的 `prepareList(intent)`、`buildList(prepared, proof)`；BUY/CANCEL 的 `buildBuy(intent)`、`buildCancel(intent)`；STAKE、DIGEST、UNSTAKE 的 `prepareStake(intent)`、`buildStake(prepared, proof)`、`buildDigest(intent)`、`buildUnstake(intent)`；TRANSFER 的 `prepareTransfer(intent)`、`buildTransfer(prepared, proof)`。各 `intent` 字段以 `wallet-api/index.d.mts` 的公开类型为准，UTXO 与载体输入需由调用方提供。
- 钱包种子只在内存传入：`buildMint`、`scanMintKeys`、`buildVoucherBuy` 用 `walletSeedHex`；扫描函数 `scanEncryptedNoteFromSeed`、`scanRefundNoteFromSeed` 用 `seedHex` 和明确的扫描范围/链上记录。不要持久化 seed 或派生密钥。`buildVoucherBuy` 可传 `usedViewKeyIndexes`；若不显式传 `viewKeyIndex`，它必须用这个列表跳过已使用索引，不能猜测或复用索引。`scanMintKeys` 用 `isMintOwnerPk` 查询链上 MINT owner 并以 gap limit 停止。
- `buildClaim`、`buildList`、`buildStake`、`buildTransfer` 的证明验证密钥必须来自节点可信的 `statusView`（`proofKeys` 或对应配置字段）；浏览器入口不接收动态密钥文件路径，也不允许由不可信调用方替换固定验证密钥。生成本地证明时使用相应 prover API，并将 proof 结果交给 builder。
- `claimChunkCount` 接 CLAIM 记录数与 padding 档位；`createRandomBuyerKeyIndex()` 无参数，使用 Web Crypto；`tryDecryptCommittedNote` 接 Poseidon 实例、32 字节 view secret、176 字节 ciphertext、owner/commitment 和可选 rho；退款识别函数接同一 view secret、ciphertext 与预期 view 公钥。
- `planFunding({ fundingUtxos, outputs, changeScriptHex, feeRateSatVb, network?, ownScriptHexes? })` 按金额升序、outpoint 字典序确定选币，以 PSBT vsize 复核费率，低于 546 sats 的找零并入费用，并返回 PSBT 和 `describePsbt` 摘要。当前此函数是通用构造器；证明绑定输出的 builder 仍需在证明前接入它，不能事后追加找零。
- MINT 和 VOUCHER_BUY 在 `fundingUtxos` 不足时可用 commit 找零支付 reveal，足够时允许 `fundingUtxos: []`；处理 `FUNDING_SPLIT_REQUIRED` 时提示补充或拆分付款输入后重试，合计金额不足仍返回 `INSUFFICIENT_FUNDS`。
- relay 客户端提供 `requestRelayQuote({ nodeUrl, operation, outputs, nullifiers, lotCount?, fetchImpl? })`、`buildRelayedTransactionDraft({ quote, payload, payloadHex, outputs, creditsSpent, commitVsize, revealVsize, nowMs })` 和 `submitRelayedTransaction({ nodeUrl, draft, fetchImpl? })`。中继失败会返回明确错误，不自动切换到自付费。当前 wallet build 还没有全隐私 LIST 的 voucher 参数实现；`buildRelayedTransactionDraft` 会以 `RELAY_LIST_UNAVAILABLE` 拒绝该操作。
- 浏览器入口与 wallet-api 转导同一实现。无 Node 内置模块、`Buffer` 或 `process` 的整个相对导入图由 `check:browser-entry` 和测试检查。
- `isOfficialOrigin(origin, network, { extraSignetOrigins })`：signet 构建可将 `ZSAT_EXTRA_SIGNET_ORIGINS` 以逗号分隔解析为常量列表后传入；只接受规范 HTTPS origin，不接受路径、查询或片段。mainnet 构建必须不传此列表，mainnet 会忽略它。regtest 只放行 HTTP localhost、127/8、10/8、172.16/12 和 192.168/16（任意端口），公网 origin 拒绝。
- 推荐地址注册 CLAIM 若与活跃节点 STAKE 的 payout 脚本冲突，会在构造前以 `PAYOUT_SCRIPT_IN_USE_BY_STAKE` 拒绝；前端应提示“该地址已被节点占用，请换一个地址”。
- 节点发现从 `/nodes` 或 `listNodeEndpoints(statusOrState)` 读取 `{ stakeId, apiUrl, lastDigestHeight }`。`apiUrl` 是不可信链上文本，只能作为 fetch 目标，绝不能插入 HTML。浏览器用 `verifyNodeEndpointAgreement` 随机选 3 个节点核对同一高度的 `stateRoot`（早期网络不足 3 个节点时用全部节点，至少 1 个，结果里的 `agreedNodes` 是实际核对的节点数，为 1 时界面应提示“仅单节点核对”；一个节点都没有才报错）；有节点不可用或任一结果不一致时显示状态核对失败并停止使用该批结果，不能按多数投票挑选根。浏览器 fetch 只连接证书有效的 HTTPS 地址；regtest 的 HTTP 私网地址仅供本机测试。
- STAKE 门槛和开市参数按 `/status` 的网络参数读取：`stats.minimumStakeAtomic`（最小单位）、`stats.minimumStakeZsat`（ZSAT）以及 `market.requiredNodes`、`market.fallbackHeight`、`market.opensAtHeight`。不要在前端硬编码 signet/mainnet/regtest 的值；参数来源是对应网络的 `NETWORK_MARKET_PARAMETERS`。

## 08h 第 1 步补充：退款 note 的可信度和节点状态核对

- 扫描器认出的退款 note，其 commitment 是本地用 deriveMarketNote 算的；但算它用到的信息全是公开的，不诚实的节点可以编造一条 `refunds` 记录。显示为“可花”之前，必须用 `/merkle/path/:commitment` 确认这个 commitment 确实在 note 树里（路径的 root 要和本地记录的状态一致）。花的时候证明本身也会要求这条路径。
- 对节点的 `/status` 一律用 `assertNodeStatusMatchesProtocol(status, network)` 核对：响应必须写明网络、必须带 `protocol`，值必须和内置常量一致，缺任何一项都报错（不能靠省略字段绕过）。
- `scanNotesForViewKeys` 只要做退款识别（传了 seedHex、refundPublicKeys 或 knownListings），就必须传 `refundRhoDomain`（config.market.refund_rho_domain），不传直接报错。种子退款身份按间隔上限扫描：从 firstRefundKeyIndex 起先扫 20 个，每认出一个就往后再延 20 个。

## 08h3：浏览器证明（2026-11-01）

`./wallet-browser` 新增以下函数。它们和 Node 端证明器共用同一套电路输入构造：`src/spend-witness.mjs`，以及 TRANSFER、STAKE、LIST 的 statement 文件。

- `createTransferProofInBrowser({ inputs, leafCommitments, recipient, transferValueAtomic, recipientCredits, creditsSpent, seedHex, changeViewKeyIndex, usedViewKeyIndexes, extraOutputs, relayNodePayoutScriptHex, wasm, zkey, verificationKey })`
  - `inputs` 传一张或两张 note，每张带各自的 spendSecret。
  - `recipient` 只传 `decodeZsatAddress` 返回的 `{ ownerPk, viewPkHex }`；传 null 表示合并成自己的一张 note。
  - 返回值直接交给 `buildTransfer`。
- `createStakeProofInBrowser({ inputs, leafCommitments, seedHex, stakeAtomic, nodePayoutScriptHex, nodeSignPk, outputs, changeViewKeyIndex, refundViewKeyIndex, usedViewKeyIndexes, wasm, zkey, verificationKey })`：两张 note 可以合起来达到 MIN_STAKE。
- LIST 分两步：
  1. `createListingChangeInBrowser({ inputs, leafCommitments, seedHex, vPubOutAtomic, creditsSpent, ... })` 得到 noteRoot、changeCiphertextHex、sellerRefund\* 三个字段，传给 `prepareList`；
  2. `createListingProofInBrowser({ listingChange, hbody: prepared.hbody, wasm, zkey, verificationKey })` 得到 `listingProof`，交给 `buildList`。
     `listingChange.witness` 里有花费密钥，只能留在本地。
- `createHoldProofInBrowser({ circuitInput, wasm, zkey, verificationKey })`。
- `selectNotes({ notes, amountAtomic })`：每次只规划下一步。
  - 返回 `{ step: "SPEND", inputs }` 时，一两张 note 就够；
  - 返回 `{ step: "MERGE", inputs, stepsAfterThis }` 时，先用 `createTransferProofInBrowser`（recipient 传 null）把这两张合并，签名、上链、重新扫描后再调用一次。
  - 只使用 `spent === false` 的 note。
- `wasm`、`zkey` 可以传 URL，也可以传字节。加载后核对 `PROOF_ARTIFACTS`（在 `./consensus/params` 里）中写死的大小和 sha256，不一致时抛 `PROOF_ARTIFACT_MISMATCH`，错误对象带 circuit、kind、file。`verificationKey` 也要和写死的哈希一致。

内测用的证明文件（开发版 zkey，主网换成仪式产出的 zkey，哈希随之更新）：

| 电路                                               | 文件                                 | 大小       | sha256            |
| -------------------------------------------------- | ------------------------------------ | ---------- | ----------------- |
| transfer2x2-referral（TRANSFER、LIST、STAKE 共用） | transfer2x2-referral.wasm            | 4,819,016  | d7766f64…19ad0bf2 |
|                                                    | transfer2x2-referral-local-test.zkey | 15,073,316 | c8a85fcf…17d2cc4f |
| claim_owner                                        | claim_owner.wasm                     | 1,633,194  | dd43fc7e…15f35edc |
|                                                    | claim_owner-local-test.zkey          | 115,976    | 06ae4746…0bf2     |
| hold（树深 32，main 92e2952a2）                    | hold.wasm                            | 4,459,004  | cddf79d3…c439ce   |
|                                                    | hold-local-test.zkey                 | 52,581,726 | e540eb15…9387388b |

建议缓存：transfer 那两个文件每个钱包都会用到（约 20 MB）；hold 只有群聊功能需要，约 57 MB，用到时再下载。

## M5 3a：节点代付（全隐私 TRANSFER 和 LIST）

节点用自己的 BTC 支付 commit 和 reveal 两笔手续费以及协议输出。钱包用隐私券（voucher credits）抵付，钱包的 BTC 输入和这笔交易没有关联。

**两步流程**，统一用 `./wallet-browser` 的这几个函数：
1. `requestRelayQuote({ nodeUrl, operation, outputs, nullifiers, lotCount })`，调用节点的 `POST /relay/quote`。
   - 用 `validNodePayoutScripts(statusView, statusView.height + 1)` 核对报价的 `nodePayoutScriptHex`；不在列表中报 `RELAY_NODE_NOT_VALID`，`checkedDeviantAndOutdated=false` 表示旧节点状态缺少偏离/过时字段。
   - TRANSFER 的 `outputs` 只有 P2A 标记输出（240 sats）；LIST 的 `outputs` 是每手一个锚点（330 sats）加上 P2A 标记，可以用 `prepareListRelayQuoteRequest` 生成。
   - 报价有效期 120 秒，到期节点会解锁它的输入。
2. 用报价里的 `reveal.outputs` 生成证明：TRANSFER 用 `createTransferProofInBrowser`；LIST 先 `createListingChangeInBrowser`，再 `prepareList({ relayQuote })`，最后 `createListingProofInBrowser`。
3. `buildTransfer({ ..., relayQuote })` 或 `buildList({ ..., relayQuote, privacyMode: "full_private" })`。返回值里的 `relayDraft` 就是 `/relay/submit` 要的完整请求体，其余字段供确认页显示（`networkFeeSats`、`requiredVouchers`）。
   - 也可以直接调用 `buildRelayedTransactionDraft({ quote, payload, payloadHex, outputs, creditsSpent, commitVsize, revealVsize, nowMs })`，它和 builder 内部用的是同一个函数。
4. `submitRelayedTransaction({ nodeUrl, draft: relayDraft })`，调用节点的 `POST /relay/submit`，节点签名并广播两笔交易。

**自付模式要显式选择**：
- 不带 `relayQuote` 时，TRANSFER 和 LIST 必须传 `feeMode: "self"`，否则报 `SELF_FEE_MODE_REQUIRED`。
- 钱包不会自动降级为半隐私：拿不到报价，或者券不够时，直接报错，不会改用钱包自己的 BTC。
- 带 `relayQuote` 时不能再传 `feeMode: "self"`。

**扣券公式**（钱包本地重算，和节点报价不一致就拒绝）：
- TRANSFER：`max(1, ceil((commit 手续费 + reveal 手续费) / 4000))`
- LIST：`max(1, ceil((commit 手续费 + reveal 手续费 + 330 × 手数) / 4000))`

**错误码**：
- `RELAY_QUOTE_REQUIRED`：全隐私 LIST 没有带报价；
- `VOUCHERS_INSUFFICIENT`：券数和本地重算的结果不一致，或者钱包的券不够；
- `QUOTE_LIMIT`：节点的报价位满了，或者同一个 IP 已经有 2 个进行中的报价；
- `NULLIFIER_ALREADY_RESERVED`：这张 note 正被另一个报价占用；
- `QUOTE_EXPIRED`：报价已过期。

**限制**：每个客户端 IP 最多同时 2 个进行中的报价；节点不会记录或返回客户端 IP。

**其他新导出**：`createClaimOwnerProofInBrowser` 现在也可以从 `./wallet-browser` 导入（和 `./claim-owner-browser` 里的是同一个函数）。

## 08w：浏览器端完整的节点模式

### ① statusView
- 节点的 `GET /status-view` 只返回公开的链上状态：mint、market 的现价/价格历史/开市状态/挂单（每个 lot 带 `status`：`open`，或升级生效前挂出、已过期的 `upgrade_expired`；已成交和已撤单的 lot 不返回。过期的 lot 卖家可以撤单拿回全款，但已不再出售，所以价位表和挂单簿只能显示 `status === "open"` 的 lot）、nodes 的质押和 DIGEST、referrers 和 referralBindings。不含 config、验证密钥或任何客户端信息。
- 浏览器端调用 `buildStatusView(raw, { network, config, proofKeys })`。config 和 proofKeys 一律用前端自带的那份（随前端发布的 config.signet.json 和固定的验证密钥），不要用节点给的。然后调用 `verifyStatusViewAgainstParams(view, network)` 核对。两个函数都可以从 `./consensus` 和 `./consensus/browser` 导入。
- 再按 `listNodeEndpoints` 的方式，从 3 个节点取 `/status-view`，比对 `stateRoot`；不一致就报警，不使用少数一方的结果。
- 开发服务器里拼装 statusView 的旧代码（src/server/regtest-status-view.ts）请改为调用 `buildStatusView`。

### ② 本地票据树（不要调用 /merkle/path）
- `/notes/scan` 的每个区块带 `leaves`（本块新增叶子，按插入顺序）和 `noteRoot`（加入这些叶子后的树根）。
- 钱包用 `createWalletNoteTree()` 建树，每扫到一个块调用 `appendWalletNoteTreeBlock(tree, block, { track })`。`track` 是钱包自己 note 的 commitment 集合。每个块追加完都会核对 noteRoot，不一致时抛出 `NOTE_TREE_ROOT_MISMATCH`，这时停止使用这个节点。
- 状态可以用 `exportWalletNoteTree(tree)` 存到本地，下次用 `createWalletNoteTree(saved)` 接着扫，分段扫描时在两段之间存一次即可。
- 花费时把 `noteTree` 传给 `createTransferProofInBrowser`、`createStakeProofInBrowser`、`createListingChangeInBrowser`，不要再传 `leafCommitments`。
- 退款 note 能不能花，也用本地树确认：退款 commitment 被跟踪、`walletNoteTreePath` 能算出到当前根的路径，才算可花。
- **钱包不要调用 `/merkle/path`**：请求某个 commitment 的路径，会让节点知道你持有哪张 note。这个端点只是保留着，前端不用。

### ④ 手续费：GET /fees
- 节点用自己的 bitcoind `estimatesmartfee` 估 1、3、6 块确认的费率：`targets[n] = { feeRateSatPerVb, exactSatPerVb, estimated }`。`feeRateSatPerVb` 是向上取整后的整数，可以直接交给构造器（VOUCHER_BUY 等要求整数）。
- signet 上经常没有估算值，这时返回 minrelay 和 1 sat/vB 中较大的那个，并标 `estimated: false`，界面应提示“节点没有费率估算”。
- 所有值都不超过 `maxFeeRateSatPerVb`（params/wallet.mjs 的 `MAX_FEE_RATE_SAT_VB`，目前是 1000）。
- 前端不依赖 mempool.space；用户的 UTXO 不经过节点，由钱包插件自己提供。节点的中继报价和 /fees 用的是同一个估算函数。

### ③ 载体签名和 signingPlan
**signingPlan**：每个构造器的返回值里都带 `signingPlan`，涵盖 buildMint、buildClaim、buildReferrerRegistration、buildTransfer、buildStake、buildList（含锚点预签名）、buildBuy、buildCancel、buildDigest、buildUnstake、buildVoucherBuy。
- 每一项的格式：`{ psbtIndex, inputIndex, role, address, scriptHex, sighashType, tapLeafHashHex?, tapInternalKeyHex?, disableTweak }`。
- `role` 有三种：`funding` 是钱包的 UTXO；`carrier` 是载荷载体，走脚本路径签名；`anchor-presig` 是 LIST 锚点的预签名。
- `psbtIndex` 指向一个统一的签名批次：先是 `psbts`（commit、reveal），后面接着 `anchorPresignPsbts`（每一手一个）。`buildList` 直接返回这个批次 `signingBatch`。
- 它和 PSBT 来自同一段代码：从构造器返回的那几个 PSBT 本身读出来，已经签过的输入（比如 BUY 里卖家的锚点预签名）不会列进去。
- 节点代付的草稿（`relayDraft`）里 `signingPlan` 为空，因为节点自己出资、自己签名。
- `describePsbt(psbt).signingPlan` 用的是同一个函数。前端不需要再解码 PSBT，也不需要开发服务器的 decodepsbt。

**载体的密钥**：`carrierSigningPubKeyHex` 填钱包账户未 tweak 的 x-only 内部公钥，也就是 `getPublicKey()` 返回的 33 字节压缩公钥去掉第一个字节。载体输出的 Taproot 内部公钥是 NUMS（不能走密钥路径），叶子脚本是 `<carrierSigningPubKey> OP_CHECKSIG …`，所以载体输入只能走脚本路径签名。PSBT 里已经带了 `tapLeafScript` 和 `tapInternalKey`。

**UniSat**（官方文档 docs.unisat.io，“UniSat Wallet” API 页的 signPsbt/signPsbts）：
- `unisat.signPsbt(psbtHex, { autoFinalized, toSignInputs: [{ index, address 或 publicKey, sighashTypes, disableTweakSigner, useTweakedSigner }] })`。
- 默认 `autoFinalized: true`。签载体时要传 false，或者在签完之后用 `finalize` 收尾。
- 映射方法：
  - `role: "funding"` → `{ index: inputIndex, address }`；
  - `role: "carrier"` → `{ index: inputIndex, publicKey: <钱包公钥>, disableTweakSigner: true }`。文档说明它的作用是“allows the use of the original private key when signing taproot inputs”。`useTweakedSigner` 的优先级更高，不要同时传；
  - `sighashTypes: [sighashType]`；
  - `role: "anchor-presig"` → `{ index, address, sighashTypes: [0x83] }`。
- 文档里 `signPsbts` 的 toSignInputs 没有列出 `disableTweakSigner`，只有 `useTweakedSigner`。批量签名时载体用 `useTweakedSigner: false`。
- signet：链值是 `BITCOIN_SIGNET`，用 `unisat.switchChain("BITCOIN_SIGNET")` 切换（扩展版本需要高于 1.4.0）。

**OKX**（官方文档 web3.okx.com 的 Bitcoin “Provider API (Signet)”）：
- signet 用 `okxwallet.bitcoinSignet`（扩展 2.82.32 以上）；`signPsbt(psbtHex, { autoFinalized, toSignInputs })` 的字段和 UniSat 相同：`index`、`address` 或 `publicKey`、`sighashTypes`、`disableTweakSigner`、`useTweakedSigner`。
- 文档写明 `useTweakedSigner: false` 表示“untweaked signer (script-path)”，并且优先级高于 `disableTweakSigner`。
- 映射方法同上：载体传 `useTweakedSigner: false`（或 `disableTweakSigner: true`）。

**需内测在真钱包上验证（已加入内测清单）**：
1. UniSat 和 OKX 签载体时，是否会按 PSBT 里的 `tapLeafScript` 自动找到包含钱包公钥的叶子，签出脚本路径签名（`tapScriptSig`）。两家文档都没有写脚本路径怎么找叶子。
2. 这两家钱包的 `getPublicKey()` 对 Taproot 账户返回的，是不是未 tweak 的内部公钥。
3. `autoFinalized: false` 时返回的 PSBT 是否保留了 `tapScriptSig`，并且能交给 `finalize` 收尾。
4. OKX signet 是否接受 regtest 以外的 bech32m `tb1p` 地址作为 `address` 参数（signet 和 testnet 共用前缀）。

### ⑤ BUY：节点转发卖家的锚点预签名（project decision）
- 预签名不可能和 LIST 放在同一笔交易里上链：锚点是 LIST reveal 的输出，要签它就得先知道 reveal 的 txid。所以改为由节点转发。
- **卖家只确认一次**：reveal 的 txid 在签名之前就已经确定了（segwit/taproot 的 txid 不包含 witness），所以锚点预签名 PSBT 在广播前就构造好了。`buildList` 返回的 `signingBatch` 是 `[commit, reveal, 每一手的锚点预签名…]`，用一次 `signPsbts(signingBatch, { toSignInputs 按 signingPlan 分组 })` 签完。锚点那几项的 `sighashTypes: [0x83]`。只有钱包不支持批量签名时，才退回分两次签：先签 commit/reveal，再签预签名。
- **广播顺序**：先广播 commit，再广播 reveal，然后才调用 `submitAnchorPresigns({ nodeUrls: listNodeEndpoints 返回的全部节点, revealTxid, presigns: [{ lotIndex, psbt }] })`，本地也保留一份。预签名在 LIST 上链之前不能发给节点：节点只认它账本里已有的开放 lot，提前提交会被拒绝；而且在 LIST 广播之前公开预签名也没有意义。之后定期再调用一次：已经有的节点会回 `duplicate`，没有的节点会补上。节点还没看到这笔 LIST 被确认时回 409 `LISTING_NOT_YET_CONFIRMED`（或节点限流回 429 `RATE_LIMITED`），`submitAnchorPresigns` 会自己每 10 分钟（一个出块间隔）重试一次，最多重试 6 次，所以这个 Promise 最长约一小时才返回；界面上要显示“等待确认”，不要卡住其他操作。
- **节点**：`POST /listings/presigs` 先用链上账本验证再存。验证项：lot 仍然开放；输入是这个 lot 的锚点 outpoint；锚点脚本是 Taproot 并且签名对得上它的输出公钥；sighash 是 SINGLE|ACP；输出正好付给锚点地址，金额等于 `lotSellerPresignSats`（08d 起按 lot 计：lot 毛价 − floor(5%) − floor(3%)）。每个 lot 只存一份，lot 成交或撤单后删除；限流按全局计，不记录 IP。`GET /listings/:revealTxid/presigs` 返回已验证的预签名。提交的错误码（`submitAnchorPresigns` 结果里的 `error`）：

| HTTP | `error` | 含义 | 钱包怎么做 |
|---|---|---|---|
| 409 | `LISTING_NOT_YET_CONFIRMED` | 节点还没有这笔 LIST 的确认（在内存池里，或节点落后） | 可重试；`submitAnchorPresigns` 已自动重试，6 次后仍是这个码就提示稍后再发 |
| 409 | `LISTING_CLOSED` | lot 已成交或已撤单 | 不重试 |
| 422 | `ANCHOR_PRESIGN_INVALID` | 签名、金额、输出或 outpoint 不对，或 lot 序号不存在 | 不重试，重新签 |
| 429 | `RATE_LIMITED` | 节点全局限流 | 可重试；与上一行一样自动重试 |
| 503 | `PRESIGN_STORE_FULL` | 节点存满了 | 换节点或稍后再发 |

被节点判无效的 LIST 不会进账本，节点同样回 `LISTING_NOT_YET_CONFIRMED`，所以 6 次重试后仍是这个码时，界面应提示“节点没有这笔挂单（可能未确认或无效）”。`/status-view` 里每个 lot（`open` 或 `upgrade_expired`）带 `presigned`，表示这个节点有没有它的预签名。
- **买家**：调用 `attachAnchorPresigs({ nodeUrl, statusView, listingTxid })`。它会从节点取预签名，用自己 statusView 里的 lot 重新验证一遍，验证通过的就设上 `lot.anchorInput`，返回可以买的 lotIndex 列表。然后照常调用 `buildBuy`。验证不过的直接丢弃，不要因为节点说有就信。

## 网络参数必须显式传入（2026-11-02）

下列函数原来不传网络时默认按 regtest 算，在 signet 或主网上会悄悄用错参数。现在不传就抛 TypeError：

| 函数 | 现在的写法 |
|---|---|
| `getMarketOpenStatus(record, height, params)` | `params` 必填，传 `NETWORK_MARKET_PARAMETERS[network]` |
| `getConsensusParameters(network)` | `network` 必填 |
| `planFunding({ ..., network })`、`buildPlannedPsbt({ ..., network })` | `network` 必填 |
| `getStatusViewCoreAddresses(network)`、`createMintStatusView({ state, height, network })` | `network` 必填 |
| `getMintStageView(soldShares, mintConfig)`、`quoteMintPayment(shares, soldShares, mintConfig)` | `mintConfig.max_shares` 和 `stage_shares` 必填；传 `NETWORK_MINT_PARAMETERS[network].totalShares` 和 `.stageShares` |


MINT 载荷必须位于规范的 inline-leaf tapscript 载体。放在 annex、witness-drop 等其它载体中的 MINT 无效；即使交易同时带有 inline-leaf MINT，也会因额外载体而被拒绝。非官方构造方式不能绕过此规则。

## 推荐人收款脚本 CLAIM 前先向 3 个节点核对 payoutSeq（2026-11-02）

登记或更换推荐人收款脚本的 CLAIM 会把推荐人当前的 `payoutSeq` 绑进证明。只信一个节点的话，节点给错了，用户就白付一笔手续费。现在：

1. 先调用 `readAgreedReferrerPayoutSeq({ endpoints: listNodeEndpoints(status), ownerId })`。它从随机选的最多 3 个节点读 `/status-view`（不足 3 个用全部，至少 1 个），这些节点的高度、状态根和这个推荐人的 `payoutSeq` 都一致才返回 `{ payoutSeq, height, stateRoot, agreedNodes }`；`agreedNodes` 为 1 时提示“仅单节点核对”；不一致抛错（`REFERRER_PAYOUT_SEQ_MISMATCH`，或快照不一致时 `NODE_STATE_ROOT_MISMATCH`），这时不要构造 CLAIM，提示用户稍后再试。
2. 调用 `prepareClaim` / `buildClaim` / `buildReferrerRegistration` 时，只要带了 `referrerPayoutScriptHex`，就必须同时传 `confirmedPayoutSeq: result.payoutSeq`，并且用的 statusView 要和它一致；没传抛 `REFERRER_PAYOUT_SEQ_UNCONFIRMED`，和 statusView 不一致抛 `REFERRER_PAYOUT_SEQ_MISMATCH`。

前端 `src/wallet/regtest-browser-referrer.ts` 的 `buildRegtestPayoutChange` 需要按上面两步改。



提前于 MINT 起始高度提交的 commit：MINT 资金照常花费，但推荐绑定不生效；带推荐人的 BUY 整笔无效，买家提交的 BTC 会损失。共识要求的是 commit 交易本身在起始高度及之后上链，它所花的 UTXO 可以更早或尚未确认。钱包检查 `statusView.height + 1 >= 起始高度`，不再要求载体 UTXO 带确认高度（传了 `confirmedHeight` 也会被忽略）。

## 技术附录：钱包扫描信任模型

钱包查询多个节点时，会逐块比对节点报告的状态根；单个说谎节点给出不同状态根时会被发现，扫描结果会被拒绝。只有一个节点时，状态根本身来自该节点，无法独立验证。运行自己的节点或连接更多节点可以消除这项信任。`rootSource` 为 `"single-node"` 表示根来自单节点，为 `"agreed"` 表示多个节点对根达成一致。界面提示：**“单节点结果无法独立验证；运行自己的节点或连接更多节点可以消除这个信任。”**

## 有界列表和钱包扫描 v2 的节点接口（2026-11-30）

验证器分支 `claude/scan-v2-node-api`。都是节点视图，不改状态根，不改共识。

**有界列表（M14）**
- `/market/price` 的 `priceHistory`、`priceEvents` 默认各只发最新 2016 条。`historyLimit`（最大 20,000）和 `historyFrom` 可以取别的范围。`priceHistoryCount`、`priceEventsCount` 是总条数，`priceHistoryTruncated`、`priceEventsTruncated` 表示有没有截掉。
- `/status-view` 的 `market.priceHistory` 只留最新 144 条（另有 `market.priceHistoryCount`），`nodes.digests` 每个质押只留最新一条（另有 `nodes.digestCount`）。`buildStatusView` 算出来的参考高度和 `validNodePayoutScripts` 都不变。
- 要完整价格历史，用 `/market/price` 分段取；要某个高度的 DIGEST，用 `/digests/:height`。
- 现在的网站按已知字段校验：高度递增、不超过响应高度、条数不超过按首条高度推出的上限。截短后的列表都能通过。

**扫描累加哈希 scanAcc（M15、M19）**
- `/notes/scan` 每块多了 `scanAcc`，每页多了 `scanAccVersion: 1`。
- 新接口 `GET /notes/scan-commitment/:height` 返回 `{ version, height, hash, stateRoot, noteRoot, scanAcc }`。节点在该高度没有记录（或节点是从检查点恢复的）时回 404。
- 钱包用法：
  1. 从一个节点下载扫描页；
  2. 用浏览器包的 `scanAccSeed(network)`、`nextScanAcc` / `scanAccOverBlocks` 自己算 scanAcc；
  3. 在游标高度向其他每个节点要 `scan-commitment`，要求 `hash`、`stateRoot`、`scanAcc` 都相同。
- **必须用线路上的原始 JSON 算**，在 `pick` 和校验去掉字段之前。`node-scan-validation.ts` 会重新拼块对象，只保留它认识的字段，至少会丢掉 `scanAcc`，拿拼好的对象算会对不上（见下面的 L-4）。
- 从起点（`initialScanStart(network)` 的高度）开始的游标用种子作初值。增量扫描时，从游标里保存的上一块 scanAcc 接着算；`recentBlocks` 每块也存一份，重组回滚时用。
- 节点没有 `scanAcc` 字段（旧版本、或从检查点恢复），或者 `scan-commitment` 回 404 时，按"只来自 1 个节点"处理，不当作说谎；版本号不认识时也一样。主网上按 CTO 的决定，这种情况拦住花费和 MINT（DESIGN-SCAN-V2 第 7 节）。
- **按块判断有没有 scanAcc**（Fable L-5）：从检查点恢复的节点，页上仍然带 `scanAccVersion`，但各块没有 `scanAcc`；算 scanAcc 出错的节点（Fable M-1）从出错那个高度起也不再带。所以不能看页上的版本号，要逐块看 `scanAcc` 在不在。
- **scanAcc 不覆盖页级字段**（Fable L-3）：`height`、`nextHeight` 都不在哈希里。说谎节点可以提前回 `nextHeight: null`，让钱包停在一个较低的高度，而在那个高度上 scanAcc 完全一致。所以钱包仍然要把自己扫到的高度和其他节点报的链尖高度比较；落后时按现有的"未核对"逻辑处理，余额只算到各节点都确认过的高度。
- **必须用线路原始 JSON 计算**（Fable L-4）：网站现在的 `validateNotes` 会挑字段，挑过以后再算，结果会对不上。要么先在原始解析结果上算 scanAcc 再校验，要么让校验保留 `normalizeNoteScanBlocks` 用到的全部字段。
- 哈希不含 `payloadDecodeFailureCount`、`newCommitments[].payloadDecodeFailure`（Fable M-2），也不含 `stateRootGroupRoots`、`frontier`、`previousNoteRoot` 和展示用的 `sourceData.unitPriceSats`，这些字段可以按需丢掉。

**发版清单：改动 `/params` 时（12-13）**
- 网站拿节点的 `/params` 和自己编译进去的那份逐项比对，多一项、少一项或值不同都会把节点排除。所以 `/params` 的形状是对网站的兼容面，不是内部细节。
- 新增、删除或修改字段之前，先用网站自己的比对函数跑一遍。线上网站和候选网站都要跑：
  `npm run check:website-params -- <线上网站的检出> <候选网站的检出>`
- 这条命令拿两份 `/params` 给每个网站比对：这一版验证器的，和线上节点的（`e2e1/test/fixtures/params-published-signet.json`）。全部接受才能发。升级期间新旧节点、新旧网站会同时在线，所以四种组合都要成立。
- 网站检出的 `node_modules/zerosats-validator` 必须指向那一版网站实际使用的验证器版本。
- `npm test` 里有一项把 signet 的 `/params` 和那份录下的回答逐项比对。它变红，说明动了兼容面：先跑上面的命令，节点升级完成后再更新录下的回答。
- 只给节点和规则用的值，放进 `check-public-params.mjs` 的内部名单，不要加到按网络分的公开表里。

**发版顺序（升级 SCAN_ACC_VERSION、LOTS_DIGEST_VERSION 时，12-01）**
- 网站遇到不认识的 scanAcc 版本号（scan-commitment 的 `version`、扫描页上的 `scanAccVersion`），按"未核对"处理。配置了 2 个及以上节点的构建（signet、主网）会因此拦住花费和 MINT；只读显示照常，标"仅来自 1 个节点"。
- 所以要提高 `SCAN_ACC_VERSION`（改字段表、编码或域串），必须按下面的顺序：
  1. 先发能认新版本的网站。新网站要同时接受新旧两个版本：节点给的是哪个版本，就用那个版本的算法比。
  2. 再升级节点，先节点 2、后节点 1。
  3. 两个节点都升完以后，才能从网站去掉旧版本。
- 两个节点版本不同的那段时间里，网站会显示"未核对"并拦住花费。
- `LOTS_DIGEST_VERSION` 也一样要先发网站。不同的是，网站遇到不认识的版本时不做完整性比较，退回按 txid 排序并给出警告，不拦交易。
- **CTO 决定（12-01）：以后第一次需要升 `SCAN_ACC_VERSION` 时，节点在过渡期必须同时提供新旧两个版本的值。** 具体是：`/notes/scan-commitment` 支持按版本查询，`/notes/scan` 每块同时带两个版本的 scanAcc。这样两个节点先后升级的那段时间里，钱包仍然可以用旧版本核对，不会全网拦住花费。现在不实现，先写成发版规范；真要升版本时，这一条是那次改动的验收项。

**挂单摘要 lotsDigest（M20）**
- `/market/lots` 多了 `blockHash`、`lotsDigestVersion: 1`、`lotsDigest`。摘要覆盖本次查询（同样的 `minPrice`、`maxPrice`）匹配的全部 lot：分页之前、按 `/market/lots` 的排序。
- 钱包翻完所有页后，用浏览器包的 `lotsDigest({ network, height, blockHash, minPriceSats, maxPriceSats, lots })` 自己算，再和其他节点在同一 `(height, blockHash)`、同一价格范围下的 `lotsDigest`、`total` 比较。
- 编码里 null 和空字符串分开（Fable L-2）；节点按（高度、区块哈希、价格上下限）缓存摘要。
- 进摘要的字段是 `listingTxid`、`lotIndex`、`listedHeight`、`status`、`unitPriceSats`、`valueAtomic`、`assignedStakeTxid`、`nodePayoutScriptHex`。`validateLots` 的 `pick` 都保留了这些字段，所以用校验后的 lot 算也可以。
- `anchorSpentInMempool` 不进摘要：各节点的 mempool 本来就不同。
- 高度不同就等一轮再比；不一致或超时，按 M20 已定的做法退回确定排序并给出警告。

编码细节和固定向量见 `e2e1/docs/ENCODING.md`"Wallet scan v2 hashes"。

**轻量入口 `zerosats-e2e1/scan-digests`（12-01）**：只导出 `lotsDigest`、`LOTS_DIGEST_VERSION`、`scanAccSeed`、`scanAccBlockText`、`nextScanAcc`、`scanAccOverBlocks`、`SCAN_ACC_VERSION`，依赖只有 SHA-256，minify 加 gzip 后约 4 KB。函数和 `./wallet-browser` 导出的是同一份。交易页、扫描核对没连钱包时用它，不必加载证明代码。

## 挂单上链高度（listedHeight，2026-11-29）

- `/market/lots` 的每个条目和 `/status-view` 里 `market.listings[].lots[]` 的每个 lot 新增 `listedHeight`（整数）：确认这笔 LIST 的区块高度。它就是链上状态里 lot 的 `confirmedHeight`（状态根的 lot 叶子里本来就有），不是节点本地记录。
- "最老的包优先"按 `listedHeight` 从小到大排；同一高度再按 `listingTxid`、`lotIndex` 排，同一笔 LIST 的所有 lot 高度相同。
- 重组：LIST 所在的块被回滚，这些 lot 就从两个接口里消失；同一笔 LIST 在另一条链上重新确认，显示新链上的高度。
- 只有不是由 LIST 重放产生的 lot（测试账本）才会是 `null`。
- 旧版网站不认识这个字段，忽略即可，其他字段都没变。网站的校验如果拒绝未知字段，需要先放开。

## 锚点已在 mempool 中被花（anchorSpentInMempool，非共识字段）

- `/market/lots` 的条目和 `/status-view` 的在售 lot 可能带 `anchorSpentInMempool`（布尔）；为 true 时还带 `anchorSpendingTxid`（64 位十六进制）。
- 含义：这个节点自己的 mempool 里已有交易在花该 lot 的锚点，可能是 BUY，也可能是卖家 CANCEL，之后还可能被替换或逐出。界面文案用“交易中，待确认”，不要写“已售”。
- 两个字段都缺省表示“不知道”（节点缓存超过 60 秒、刷新失败、或 bitcoind 版本低于 24），不能当作 false。
- 来自单个节点，节点之间、时刻之间会不一样；不进状态根，不参与多节点比对。

## BUY note 的成交信息（展示用，不可信）

- `scanNotesForViewKeys` 返回的 BUY note 带 `listingTxid`、`lotIndex`（这两个由承诺重算绑定）和 `unitPriceSats`（十进制字符串）。
- `unitPriceSats` 来自节点，是不可信的展示元数据：多节点时只有所有节点给出相同值才会带出；有分歧或旧节点没有这个字段时不带，界面显示“—”。它不影响 note 的识别和花费。

## 中继钱包资金状态

- `/status` 新增 `relay.state`：`disabled`（没开中继）、`unknown`（查询失败或还没查过）、`ready`、`insufficient_funds`。不含余额、UTXO 数量和地址。
- 中继钱包付不起报价时，`/relay/quote` 返回 HTTP 503，错误码 `INSUFFICIENT_NODE_FUNDS`，消息是通用文字。以前这种情况会返回 500 INTERNAL_ERROR。
- 旧节点没有 `relay` 字段，按缺省处理。

## 已知限制：单份挂单要求价格至少 12 sats/ZSAT（2026-11-11）

方案 X 下一份是 9,000 ZSAT，最小挂单价 `MIN_LOT_PRICE_SATS` 仍为 100,000 sats（选项 A，按推荐执行）。一个 lot 的价格等于数量乘以单价，所以：

- 只持有 1 份（9,000 ZSAT）时，单价 10 或 11 sats/ZSAT 下 lot 只值 90,000 或 99,000 sats，LIST 会因低于最小挂单价被拒；
  单价达到 12 sats/ZSAT（108,000 sats）后才能单独挂出。
- 只持有一笔 1,000 ZSAT 引荐奖励时，单价要达到 100 sats/ZSAT 才能单独挂出。
- 应对：先 TRANSFER 合并成更大的 note，或把多份放进同一个 lot。前端在 LIST 前应按当前价算出 lot 金额，低于
  100,000 sats 时提示原因，不要让用户提交会被拒的交易。玩家指南需写明这一点。

## 方案 B：LIST 节点在确认时分配（2026-11-12，signet 重置规则）

规则见 `e2e1/docs/ENCODING.md` 的 “LIST node assignment (signet reset rule, 2026-11-12)”。前端要改的地方：

- **卖家不再选节点。** `prepareList` / `buildList` 不再预选节点，也不再需要状态视图里有有效节点；LIST 载荷里没有
  `nodePayoutScriptHex`，带了这个字段的 LIST 整笔无效。LIST 上链时由重放按区块哈希和 LIST txid 从 H-1 高度的有效节点里
  抽一个，记在挂单上。
- **代付 LIST 用 `relayNodePayoutScriptHex`。** 节点代付（全隐私）的 LIST 和 TRANSFER 一样，在
  `relayNodePayoutScriptHex` 里写代付节点的收款脚本（`prepareList({ relayQuote })` 自动取报价的
  `nodePayoutScriptHex`）。这个字段只决定隐私券记给谁，不影响分配，也不影响 BUY。`creditsSpent > 0` 却没有这个字段的
  LIST 无效（`LIST spends voucher credits without a relay node`）。节点 `/relay/submit` 对 LIST 和 TRANSFER 都核对这个字段。
- **自付费的 TRANSFER 和 LIST 必须 `creditsSpent = 0`。** 钱包自己付 BTC（不经节点代付）时不能花隐私券。要花券，就必须在
  `relayNodePayoutScriptHex` 里写明代付节点；`creditsSpent > 0` 却没写代付节点的 TRANSFER 或 LIST 整笔无效（报错
  `TRANSFER spends voucher credits without a relay node` / `LIST spends voucher credits without a relay node`）。
- **BUY 付挂单上记录的节点。** `buildBuy` 从节点状态视图里该挂单的 `nodePayoutScriptHex` 取节点费脚本，钱包不计算、
  不选择节点。`/status-view` 的 `market.listings[]` 和 `/market/lots` 的 `lots[]` 新增 `assignedStakeTxid`
  （字符串或 `null`），和 `nodePayoutScriptHex` 并列。
- **`assignedStakeTxid` 为 `null`**：LIST 确认时没有有效节点，节点费付给项目的无推荐人脚本（网络参数
  `noReferrerPayoutScriptHex`）。无推荐人的 BUY 这时会有两个付给同一脚本的输出（无推荐人费和节点费），属正常。
- 分配之后节点退出或被判偏离，BUY 仍付原分配节点。卖家想换节点只能 CANCEL 后重新 LIST，代价是 LIST 的销毁加矿工费。

**旧名 → 新名**（转给前端）：

| 旧 | 新 |
| --- | --- |
| LIST 载荷 `nodePayoutScriptHex`（卖家选的节点） | 删除；由重放分配，读挂单的 `nodePayoutScriptHex` / `assignedStakeTxid` |
| 代付 LIST 载荷 `nodePayoutScriptHex` | `relayNodePayoutScriptHex`（与 TRANSFER 同名同规则） |
| `createListingPayload({ nodePayoutScriptHex })` 参数 | 删除；代付时传 `relayNodePayoutScriptHex` |
| `wallet-api/shared.mjs` 内部函数 `resolveListNodePayout` | 删除（不在 `./wallet-api`、`./wallet-browser` 公开导出里） |
| — | 挂单视图新增 `assignedStakeTxid: string \| null` |

## BUY 本地复核（W1，2026-11-12，非共识）

签 BUY 之前，前端只用经过证明的状态构造和校验交易。函数都从 `./consensus/browser` 导入，前端不要自己另写。

1. 取 `/status`（或 `/status-view`），记下 `(height, blockHash, stateRoot)` 三项。
2. 对每个要买的 lot 调 `GET /buy-proof/:listingTxid/:lotIndex?payerScriptHex=<载体资金 UTXO 的脚本>`。如果用户填了推荐码，再加 `&referrerPk=<推荐码解出的 ownerPk>`。多个 lot 时，可以用 `buyProofItemTexts` 列出全部条目，再一次调 `GET /state-proof?item=...&item=...`（最多 32 项）。
3. 调 `verifyStateProof(response)`。只有 `ok: true` 才能继续，并且返回的三项必须和第 1 步的三项完全相同。否则重新取，或换节点。错误码：`STATE_PROOF_MALFORMED`、`STATE_PROOF_GROUP_ROOT_MISMATCH`、`STATE_PROOF_ROOT_MISMATCH`。
4. 调 `provenLeavesToBuyView(verified, { lots, payerScriptHex, referrerPk })`。
   - 升级过期（`upgrade_expired`）的 lot 默认不能买：`provenLeavesToBuyView`、`buyValidationContextFromProof` 和 `buildBuy` 都抛 `BUY_LOT_UPGRADE_EXPIRED`。只有用户明确要买这种 lot 时，三处都传 `allowUpgradeExpired: true`（只认字面量 `true`）。没传时，证明里顺带的过期 lot 行也不会出现在返回的挂单里。
   - `lots` 是要买的 `[{ listingTxid, lotIndex }]`（lotIndex 必须是数字）；`payerScriptHex` 是载体资金 UTXO 的脚本；`referrerPk` 是用户填的推荐码解出的 ownerPk，没填传 `"0"`。
   - 证明必须覆盖这几项，缺任何一项都抛 `BUY_PROOF_INCOMPLETE`：每个 lot 的键存在且可买、它的挂单头存在、付款人的绑定键（存在，或者有明确的不存在证明）、已绑定的推荐人、用户填的推荐人。
   - 返回 `{ height, blockHash, stateRoot, market: { listings }, referrers, referralBindings }`。
   - 用它整体替换钱包 statusView 里的 `market.listings`、`referrers`、`referralBindings` 三项，不要和旧数据合并。config 用钱包自己的，不从节点取。
   - 必须先换上已证明的 lot 行，再挂节点给的预签名：预签名不属于链上状态，`verifyAnchorPresign` 是对照 lot 行验签的。
   - 然后照常调 `buildBuy`。测试已经确认：用这些行构造的 BUY，和用 `/status-view` 构造的 BUY 逐字节相同。
5. 签名前必须做共识自检：
   - 先用 `buyValidationContextFromProof(verified, { lots, payerScriptHex, inclusionHeight: height + 1, referrerPk })`（买过期 lot 时同样加 `allowUpgradeExpired: true`）得到 `{ listings, referralContext }`。它做和第 4 步相同的覆盖检查，还会检查每个 lot 仍然可买。
   - 再调 `validateMultiListingBuyPayment({ payload, tx: { outputs }, listings, config, referralContext })`。其中 `outputs` 是 buildBuy 返回的 `outputCheck`，`payload` 用 `decodeZsatPayloadBrowser` 解出。
   - 只有 `valid: true` 才让用户签名。
   - `provenLeavesToBuyView` 和 `buyValidationContextFromProof` 抛出任何异常都不能签名。不要只认 `BUY_PROOF_INCOMPLETE` 这一个错误码，其他错误（比如键格式错误抛出的 TypeError 或 RangeError）同样表示这份证明不能用。
6. 信任边界（写进文档，不在 UI 上提示）：
   - 证明只能说明某一条在或不在，不能说明列表完整。
   - 只连一个节点时，stateRoot 仍然是那个节点给的。要去掉这层信任，需要和多个节点比对，或者做 DIGEST 锚定加 SPV（前端后续任务）。

`/status` 和 `/status-view` 新增 `blockHash` 字段，是链尖区块的哈希；第一个区块之前为 `null`。

证明接口有单独的限速额度（每个连接每分钟 60 次，全节点每分钟 1,200 次），和 explorer 接口的额度分开，超限返回 `STATE_PROOF_RATE_LIMITED`（429）。

新增导出（没有改名，也没有删除）：`verifyStateProof`、`stateProofItemText`、`STATE_PROOF_MAX_ITEMS`、`STATE_PROOF_VERSION`、`buyProofItemTexts`、`provenLeavesToBuyView`、`buyValidationContextFromProof`、`validateMarketBuyPayment`、`validateMultiListingBuyPayment`。

## 节点接口变化：B2/B6 有界扫描和响应缓存（2026-11-12，在 main 7079c7298 之后）

节点和网页要一起发布，或者网页先发：旧网页遇到下面第 1 条的提前结束页，会判为节点不一致。

1. `GET /notes/scan` 的一页可能提前结束。下一个块会让这一页的 JSON 超过约 1.5 MB（`SCAN_PAGE_BYTE_BUDGET`）时，节点就在这里结束这一页，并在响应里给出 `nextHeight`，即下一页应从哪个高度开始；已到链尖时为 `null`。
   - 网页要按 `nextHeight` 继续翻页，不能假设一页一定包含 `limit` 个块。
   - wallet-api 的 `fetchAgreedNoteScans` 已经处理：短页只有在节点给出的 `nextHeight` 正好是下一个块时才接受；空的短页，或者没给 `nextHeight` 的短页，仍然报 `NOTE_SCAN_ROOT_MISMATCH`。
2. 块记录不再保存超过协议上限（64 KB）的载荷，也不再保存无法解码、且没有产生任何 note 的载荷。正常 note 的来源数据不受影响。
3. `/status`、`/status-view`、`/notes/scan` 的响应在节点上缓存 1 秒。缓存键是请求路径加链尖的高度、区块哈希和状态根，所以同一高度发生重组时不会返回旧的 blockHash。这三个接口的响应上限是 32 MB，其他接口仍是 2 MB。
4. `/merkle/path` 改为增量缓存，响应格式不变。
