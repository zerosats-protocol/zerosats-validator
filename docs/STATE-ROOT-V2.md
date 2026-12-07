# 状态根 v2 设计（06a）

本文是 M4 前置设计，不实施代码变更。目标是在保持确定性、回滚可复现和全部 v1 字段覆盖的前提下，消除每块重新编码全部历史状态造成的平方增长（CODE-REVIEW-M3 F8），并守住分段重放与一次性重放一致性（J4）。

## 1. 目标与边界

- 本方案将状态根改为对若干独立子承诺及顶层标量的组合；同一高度的状态必须只由共识状态决定。
- 哈希使用 SHA-256。每类叶子、内部节点、空树和顶层组合都使用独立、固定的 `ZSAT-STATE-v2/...` 域标签；具体字节编码须在 06b 实现前冻结并加入 ENCODING.md。
- 对象键继续采用 ASCII 规范编码，键按 Unicode 码点序比较（ASCII 子集下与字节序一致）；不得依赖 Map 插入顺序、locale 或对象插入顺序。
- 金额、价格和份数的叶子编码使用规范十进制 BigInt 字符串/现行规范整数编码；禁止 Number 浮点计算。v1 的 `priceSats`、`grossSats` 在哈希投影中转成 Number 是兼容历史投影的做法，v2 应明确其合法范围和规范编码，不能沿用有精度风险的隐式转换。
- 共识根只承诺共识状态。实现缓存、前沿、undo 和检查点索引如能由共识状态唯一重建，可不单独进入根；否则不得影响验证结果或根。

## 2. v1 状态字段清单与 v2 归属

下表按 `stateDigest(ledger, nodeLedger)` 实际输出逐字段展开。`节点状态` 指顶层 `nodes` 对象。可选字段采用 v1 当前“空时省略”的投影规则；v2 必须把空/缺省语义规范化，不能因 JS 对象形状不同产生不同承诺。

| v1 路径 / 字段 | 值类型（投影后） | 分类 | v2 承诺组 |
|---|---|---|---|
| `mintedShares` | 安全整数 Number | 标量 | `scalars` |
| `pendingEntitlements` | `[key, value][]` | 键值表 | `entitlements` |
| `pendingClaimAtomic` | 十进制字符串（BigInt） | 标量 | `scalars` |
| `mintedAtomic` | 十进制字符串（BigInt） | 标量 | `scalars` |
| `burnedAtomic` | 十进制字符串（BigInt） | 标量 | `scalars` |
| `circulatingAtomic` | 十进制字符串（BigInt） | 标量 | `scalars` |
| `lockedAtomic` | 十进制字符串（BigInt） | 标量 | `scalars` |
| `mintStartHeight`、`mintCloseHeight` | 整数或 null | 标量 | `scalars` |
| `listings[]` 的 `id`、退款公钥、view 公钥、节点 payout 脚本、规则版本、规则快照 | 字符串/整数/规范对象 | 键值表记录 | `lots`（挂单记录叶） |
| `listings[].lots[]` 的 lotIndex、valueAtomic、priceSats、unitPriceSats、anchorScriptHex、anchorOutpoint、status、spendingTxid、noteCommitment、refundCause、confirmedHeight、confirmedTxIndex | 整数/字符串/null | 键值表记录 | `lots`（与挂单同一原子记录，排序由 listing id 与 lotIndex 定义） |
| `marketPrice.currentPrice`、`resetHeight` | 整数或 null | 标量 | `scalars` |
| `marketPrice.roundSales` | 有序数组 | 有序历史/窗口列表 | `price` |
| `marketPrice.priceHistory` | 有序数组 | 有序历史列表 | `price` |
| `marketPrice.priceEvents` | 有序数组 | 只增事件列表（若实现存在截断则改为有界窗口状态，待确认） | `price` |
| `noteCommitments` | 有序字符串数组 | 只增列表 | `notes` |
| `knownNoteRootHistory` | `{height, root}[]` | 按高度有序的有界历史 | `note-roots` |
| `referralBindings` | `[payerKey, referrer]` 对 | 键值表 | `referral-bindings` |
| `referrers` | `[key, value][]`；value 含资格数据 | 键值表 | `referrers` |
| `refundLedger` | 有序数组 | 业务记录列表（是否只增以及清理规则待确认） | `refunds` |
| `invalidSaleLedger` | 有序数组 | 业务记录列表（是否只增以及清理规则待确认） | `invalid-sales` |
| `spentNullifiers` | 字符串数组 | 集合/键值表 | `nullifiers` |
| `noteTreeRoot` | 固定格式根字符串 | 标量摘要 | `scalars`（或并入 `notes` 子根，待决定） |
| `nodes.stakes` | 记录数组，按 stakeTxid 排序 | 键值表 | `stakes` |
| `nodes.digests` | 有序记录数组 | 只增列表（当前同时承诺在 `digests` 与 `digestConsensusByHeight`，须保留语义而避免重复存储） | `digests` |
| `nodes.firstDigestDivergence` | null 或记录 | 标量/可变记录 | `scalars` |
| `nodes.digestConsensusByHeight`（非空时） | 按高度记录数组 | 有序历史/窗口列表 | `digest-consensus` |
| `nodes.deviantStakeTxids`（非空时） | 字符串数组 | 有序集合 | `deviant-stakes` |
| `nodes.upgradeRequired`、`upgradeStatus`（upgradeRequired 为真时） | 布尔/状态值 | 标量 | `upgrade` |
| `nodes.marketOpenedAtHeight`、`marketCandidateSinceHeight` | 整数或 null | 标量 | `scalars` |
| `nodes.upgradeVoting.proposals`（存在非空 proposal 时） | 提案及信号、状态、冷却记录等对象 | 键值表/记录列表 | `upgrade-voting` |

另有 `ledger.rawUtxos`：它影响 CLAIM 手续费及付款地址推荐绑定，是 F3 所述共识输入，但**未出现在 v1 `stateDigest` 返回的 `state` 中**。v2 不应默默遗漏：建议纳入 `raw-utxos` 子根；其键和值编码、是否从创世完整重放以及检查点要求列为待决定。`knownNoteRoots` Set 由 `knownNoteRootHistory` 表示的关系也应验证一致，避免未承诺的集合状态影响有效性。

`initialMintTxids` / `ignoredMintTxids` 是重放入口预置数据，而非 `stateDigest` 字段。若其效果是共识有效性所必需，需证明已完整体现于当前承诺状态；否则应纳入 v2 或明示检查点承诺要求（待确认）。

## 3. 子承诺方案及顶层根

### 3.1 只增列表：MMR

建议对 `notes`、`digests`、`priceEvents` 及被确认只增的 `refunds`、`invalid-sales` 使用 Merkle Mountain Range（MMR）。MMR 每追加一项只合并二进制进位涉及的峰，在线更新为 O(log n)，根由按高度从左到右的峰列表折叠得到。域分隔至少包括叶、节点、峰折叠和空 MMR，例如 `ZSAT-STATE-v2/notes/leaf`、`.../notes/node`、`.../notes/bag`、`.../notes/empty`；每个列表分别使用自己的标签。

选择 MMR 是因为这些历史有自然追加顺序，需避免每块重哈希全部历史；MMR 也支持 O(log n) 的成员证明，适合历史 note commitment / digest 的审计。哈希链更新更简单且 O(1)，但任意历史成员证明需额外数据或重放，因此推荐 MMR。只有在确认某列表无需成员证明时，是否改用哈希链仍由项目方决定。序号隐含为从 0 开始的追加索引，需写入叶哈希，避免叶重排或列表拼接歧义。

`knownNoteRootHistory` 是按高度淘汰的有界窗口，不能作为只增 MMR 丢弃旧叶后仍留下已过期状态。建议用按高度键控的排序 Merkle map，并将窗口成员增删作为 map 更新；历史上同一 root 的 last-current height 必须保留与当前规则一致的精确值。

### 3.2 键值表：排序 Merkle map

建议 `lots`、`entitlements`、`referral-bindings`、`referrers`、`stakes`、`nullifiers`、`raw-utxos`、`upgrade-voting` 使用排序 Merkle map。叶子为 `H(tag/leaf || canonicalKey || canonicalValue)`，内部节点带各自 `tag/node`；空树使用按子树深度定义的零哈希，禁止把空值与不存在键混同。更新/删除时按树路径更新。Map 以规范键字节升序排列；如采用定长稀疏树，则先由明确指定的哈希到索引规则派生索引，冲突处理必须规范且冻结。推荐有序 Merkle map，避免隐含索引哈希冲突语义。

键编码必须明确且无歧义：字符串键先按 UTF-8 编码并使用长度前缀；组合键使用字段标签和长度前缀，不得字符串拼接碰撞。`lots` 使用 `(listingId UTF-8, lotIndex unsigned integer)` 元组；`stakes` 使用规范小写 txid 字节；`nullifiers` 使用固定长度规范字节；`raw-utxos` 使用 `(txid bytes, vout u32 LE)`；entitlements、referral bindings、referrers 使用其现行共识标识符的 UTF-8 字节。任何非规范大小写、长度和数值宽度按已有输入规则拒绝或规范化，规则须与 ENCODING.md 一致。

若 `refundLedger` / `invalidSaleLedger` 不是只增记录，应根据其实际键与覆盖规则选择 map；若保持顺序且仅追加，则 MMR。规则待确认，不能仅为方便改变语义。

### 3.3 标量、窗口及顶层组合

标量不另建树，先以固定字段名按 ASCII/码点序编码后组成 `scalars` 子承诺，避免小字段集合引入不必要树更新；也可直接作为顶层叶，但必须固定清单和排序。建议对全部可变标量生成 `H("ZSAT-STATE-v2/scalars" || canonicalScalarRecord)`，note tree root 等摘要字段也显式包含。

顶层状态根按固定顺序组合 `formatVersion`、所有子根和标量承诺。字段缺省在编码前映射到唯一的空子根或规范 null。示意：

```text
stateRoot = H("ZSAT-STATE-v2/root" ||
  encode("lots", lotsRoot) || encode("entitlements", entitlementsRoot) || ... ||
  encode("scalars", scalarRoot))
```

每个根字段名需长度前缀编码；根使用固定 32 字节。顶层顺序写死在规范中，禁止依赖 Map/Object 遍历。`rawUtxos`、所有交易有效性依赖状态都必须属于此组合。

## 4. 回滚和分段重放

采用每块 undo 记录，不以保存每块整份状态快照作为主方案。每条 undo 记录包含高度、变更的 map 键及其旧存在性/旧值、MMR 追加前峰与计数（或可逆追加所需最小旧峰）、被窗口淘汰的旧成员、变更标量旧值，以及该块前的子根集合。undo 本身是运行时/检查点数据，不直接进入共识根；必须能由该块验证后的状态变更确定地产生。

回滚高度 h 时，按块高从当前 tip 到 h+1 逆序应用 undo，再恢复子根和 MMR 前沿。代价为 O(k·u + k·log n)，k 是回滚块数、u 是每块键变更数；内存为 O(B·u) 保存 B 块 undo。若节点不保留 undo，可从不高于 h 的检查点恢复并重放后续区块，结果必须相同。

分段重放必须传递完整检查点：账本 map 状态、标量、MMR 峰与叶计数、排序 map 节点或可重建叶数据、note tree 前沿、历史窗口、原始 UTXO 状态，以及节点账本状态。仅传子根不足以继续更新；检查点若不含叶/节点数据库与 undo，不能声称可增量续算。当前 `initialLedger` / `initialNodeLedger` 结构化克隆后继续重放，可作为状态入口参考，但须扩展承诺缓存且不能依赖调用历史。

分段一致性验收：同一链按一次性、固定分段、分段边界落在状态变更块前后、回滚后另分支再应用四种路径，逐高度比较 state root、事件、接受/拒绝计数和完整规范状态；至少覆盖全部交易类型与升级/价格/根窗口变更。此测试修复 F8 的性能改动不可缺少，专门守住 J4。

## 5. v1 到 v2 字段对应及兼容

第 2 节列出的全部 v1 投影字段须有且仅有一个 v2 归属。v1 的 `nodes` 嵌套只作为字段来源，不要求 v2 维持其对象层级。v1 的 digests 双份记录应保留其全部独立语义：若 `digestConsensusByHeight` 是从 `digests` 可确定推导出的重复表示，可从叶内容中避免重复保存，但应以一个派生等价性断言证明；不得因此删掉承诺信息。

当前明确缺少于 v1 根但共识输入相关的候选字段为 `rawUtxos`、预置 MINT txid 状态，以及未来可能影响验证的 checkpoint 元数据。前两项必须逐一确定是否已被其他承诺完整反映；若否，v2 加入，不能丢失。纯缓存和 `computedStateRootHistory` 不纳入当前块状态根：后者用来验证 DIGEST 的历史根，要求作为有界、可回滚索引可读取；其内容必须由已接受区块历史唯一决定，且不得通过自身当前根造成循环承诺。F2 提醒增量调用也必须能查到此前高度的状态根。

本变更发生在 signet 前，仍使用 `rule_version = 1`，但状态根格式标签从 `ZSAT-STATE-v1` 改为 `ZSAT-STATE-v2`，并在 `ENCODING.md` 修订记录登记字段布局、编码、空树与域标签。它是状态根格式变化，不能伪称 v1 根仍相同。

M1 / M3 夹具不编辑原始交易夹具。批准实现后，用正式重放入口重新生成各高度预期根，并记录运行命令、区块数、每类接受/拒绝计数、最终根及多进程一致性。M1 historical 和 M3 strict mini-chain 均需更新；M3 当前 5,043 块根 `cef784950e32ab71481c66413fea68279c98adc0ea06bba192ef60701f2c4aa6` 作为 v1 历史值保留。

黄金向量策略：保留现有 v1 编码器向量及 v1 链根作为历史回放向量；新增 v2 序列化、各子树空值/单叶/多叶/更新删除、域隔离以及 M1/M3 根向量。向量中标记格式版本，不覆盖旧值。所有根重生成需经过项目方审批。

## 6. 复杂度与耗时量级

令 N 为链长，M 为 map 总叶数，A 为该块列表追加数，U 为该块键值变更数，W 为有界窗口大小。排序 Merkle map 单次更新 O(log M)，MMR 追加 O(log N) 最坏、摊销 O(1) 次节点合并（哈希工作总量仍每追加 O(1) 摊销），窗口删增 O(log W)。根组合为固定字段数 O(1)。因此每块更新为 O(U log M + A log N + W_changed log W)，而不是 v1 对全状态 O(N) 编码/哈希；N 块累计预期 O(N log M + totalA log N)，相较平方历史扫描约 O(N²)。

undo 内存 O(N·(U + A·log N + W_changed)) 的简单保存上界；保留 MMR 旧峰而非全节点证明数据时，可压到 O(N·(U + A·log N + W_changed)) 字节记录规模，具体常数取决于叶值和旧值大小。当前共识账本本身仍需 O(M + N) 存活状态；不能把历史承诺压缩误报为整个节点内存 O(log N)。回滚 k 块为 O(k·U log M + k·A log N + k·W_changed log W)，用批量反向节点路径可减少常数。

量级估算采用 CODE-REVIEW-M3 所记 v1 的 5,043 块约 40 秒作基线，不将其当作新实测。只看渐近项，5,043² / 5,043·log₂(5,043) 约为 430；固定哈希、状态更新、区块解码等成本会显著压低实际收益。设计期估计 5,043 块应落在约 1–10 秒量级；1/5 链长（约 1,009 块）约 0.2–2 秒。此为待基准验证的量级目标，不是验收结果；新增 `npm run bench` 对照，并报告与 v1 同机结果和偏差。不同交易/叶子数量会改变 M、A、U，06b 应以实际基准修订估值。

## 7. 待项目方决定的事项

| # | 事项 / 选项 | 推荐 | 理由 |
|---:|---|---|---|
| 1 | 只增历史承诺选 MMR 或哈希链 | MMR | 同时支持追加效率与历史成员证明；哈希链实现简单，但历史成员证明需外部数据/重放。 |
| 2 | 排序 map 选普通有序 Merkle、稀疏 Merkle 或按块哈希 | 有序 Merkle map | 键顺序直观、无哈希索引冲突规则；稀疏树更新也可对数，但索引映射和冲突规范更复杂；按块哈希仍需重算批量内容。 |
| 3 | `rawUtxos` 是否进入状态根，或强制创世完整重放/检查点带 UTXO | 纳入 `raw-utxos` 子根 | F3 指出它影响共识判断；直接承诺检查点状态最清楚。请确认完整性及 UTXO 键值字段。 |
| 4 | MINT 预置 txid / 忽略 txid 集合是否作为共识状态承诺 | 纳入其有效性效果对应的状态；确认具体集合语义 | 重放入口参数可能改变交易接受性，若不在根或规范检查点约束中会造成根相同、规则输入不同。 |
| 5 | `priceEvents`、refund、invalid-sale、digest 历史是否严格只增，或存在修剪/替换 | 只增者用 MMR，修剪/替换者用按键 map 或承诺窗口 | 承诺结构必须匹配实际生命周期；不应由设计推断清理规则。 |
| 6 | `digestConsensusByHeight` 与 `digests` 是独立共识数据还是确定性派生重复数据 | 证明可推导后只保存一次叶数据，但保持等价承诺 | 降低重复内存和更新成本，同时必须确保 v1 的每一项承诺信息不丢。 |
| 7 | `noteTreeRoot` 作为标量字段，还是合并进 note commitment 子承诺 | 合并/绑定在 `notes` 子根，并保留可独立导出的根 | 根由 commitments 可推导，单独复制可能产生不一致；v1 字段仍应被明确覆盖或证明等价。 |
| 8 | MMR/map 的叶值规范编码、哈希节点字节拼接及空根常量 | 按本文域分隔与长度前缀方案，写入 ENCODING.md 后冻结 | 具体字节是共识规则，必须审批后由实现、向量共同固定。 |
| 9 | 分段检查点需包含全部叶值/节点库，还是可从更早快照重建 | 检查点包含可增量更新的完整认证数据及 undo 索引 | 只有子根不能直接更新；选择影响节点存储和恢复时间。 |
| 10 | 复杂度目标下，是否保留每块 undo，还是仅存固定间隔快照并重放间隔 | 每块保存轻量 undo，另可定期快照 | 任意高度回滚成本可预测；需结合磁盘成本基准决定 undo 保留期。 |
| 11 | 历史根 `computedStateRootHistory` 的长度、存储和 DIGEST 查询接口 | 保持现有协议窗口并作为非循环、有界可回滚索引 | F2 要求增量路径可查前态根；具体窗口应与 DIGEST 验证规则对齐。 |
| 12 | v2 顶层是否将格式版本作为哈希字段，以及后续 v3 的迁移策略 | 将固定格式标识纳入顶层编码，域标签仍为主要隔离 | 避免不同布局误用同一组合结构，版本转换在向量和 ENCODING 中清楚可见。 |

### 审批后 06b 的实施门槛

第 7 节决策确认后，06b 才实现。实施需保持小而聚焦、不改经济参数；提供每种结构的确定性更新与 undo；加入每种拒绝边界及每类交易重组边界测试；加一次性/分段/回滚再应用逐高度一致性测试；重生成 M1/M3 v2 根且保留 v1 历史向量；记录基准。所有 Map 键排序使用显式规范排序，所有哈希有独立域标签，所有新增状态都能精确回滚。

## 8. 审批结论（Claude 2026-10-30）
1. 只增列表用 MMR。
2. 键值表**不用**“有序 Merkle map”，改用**稀疏 Merkle 树（SMT）**。原因：普通有序 Merkle 在插入键时会让后面所有叶子的位置平移，要做到 O(log M)，就得用平衡树，而平衡树的形状取决于插入历史，不同节点按不同顺序得到同一状态时，算出的根会不一样，这对共识是致命的。SMT 的形状只由键集合决定，和插入顺序无关。
   - 路径 = SHA-256(域标签 || 规范键)，取 256 位；
   - 叶哈希 = H(leaf 标签 || 规范键 || 规范值)，叶里带完整的键；
   - 两个不同的键如果落到同一路径，节点报错停止（SHA-256 下实际不会发生）；
   - 空子树用按深度预计算的零哈希；
   - 允许用压缩路径的实现来优化，但根必须和朴素 256 层 SMT 完全一致，要有测试对照。
3. rawUtxos **不进状态根**，维持 F3 的决定：输入金额来自链上 prevout，是链本身的确定性函数；查不到就报 CHAIN_SYNC_ERROR。检查点格式留到 M5。
4. initialMintTxids / ignoredMintTxids 只允许在历史重放入口使用。正式入口传入这两个参数时直接报错（补一个测试）。它们不进根。
5. priceEvents、refundLedger、invalidSaleLedger、digests：由 Codex 读代码，确认它们的生命周期并写进文档。只增的用 MMR，会删或改的用 SMT。不改变现有语义。
6. digestConsensusByHeight：如果能证明它可以从 digests 确定性推导出来，就只承诺 digests，并加一个等价性测试；不能证明就两份都承诺。
7. notes 子根直接用现有的增量票据树根（R11 已实现），不再为 noteCommitments 另建 MMR，也不另外把 noteTreeRoot 作为标量。
8. 字节编码、域标签、空根常量：按本文方案写进 ENCODING.md 并冻结，同时配上黄金向量。
9. 检查点：M4 阶段只做进程内的完整状态对象，加上承诺缓存，分段重放传完整对象即可。持久化格式留到 M5。
10. undo：每块保存轻量 undo，保留深度等于历史根窗口（2,016 块）。超出这个深度的重组，从创世或检查点重放（必须得到同样的结果）。
11. computedStateRootHistory：维持现有窗口，作为有界、可回滚的索引，不进当前根。
12. 顶层编码包含格式版本标识。

验收补充：5,043 块的迷你链和 1/5 规模链都要报告 v1 和 v2 的同机耗时；1 倍、2 倍、4 倍链长下耗时要接近线性，偏差写明原因。
