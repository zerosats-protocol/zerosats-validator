# Zerosats Groth16 phase-2 仪式

主网上线仪式覆盖两个电路：`claim-owner`、`transfer2x2-referral`。每个电路各有一条 zkey 链，每位参与者在同一轮里给两条链各贡献一次。

## 电路范围

- **不含 `hold`（持币证明，群聊用）**：2026-11-21 决定，主网上线仪式不包括它。`hold` 不属于共识，只由群聊 relay 校验，所以以后再加不需要硬分叉。
- 群聊在主网上线时关闭。等它有了自己的客户端、relay、电路审计后，再单独办一次只含 `hold` 的仪式。届时把 `hold` 加回 `lib.mjs` 的 `CIRCUITS`（或另建一份只含它的列表），流程与本文相同。
- `circuits/hold.circom` 和 `build/hold/` 的测试密钥原样保留，只用于测试；`VERIFICATION_KEY_SHA256.hold` 仍是测试密钥哈希，主网不得使用（主网一栏的 `hold` 留空，启动守卫拒绝任何开发密钥）。

只要参与者中有**一个人**诚实地丢掉了自己的随机数，最终密钥就是安全的。所以参与者越多、越互不相关越好。

## 前提（开始前必须满足）

1. **电路冻结**：这两个 `.circom` 都不再改。仪式后再改任何一条约束，就要重做那个电路的仪式。
2. **公开 phase-1，只认一份**：正式仪式只用 `powersOfTau28_hez_final_17.ptau`（Hermez 公开的 Powers of Tau，2^17）。它的 SHA-256 和 BLAKE2b 写在 `lib.mjs` 的 `LAUNCH_PHASE1` 里，是代码里唯一的一处，工具比的就是这两个哈希（文件名和字节数只是写给人看的，改了文件名不影响）；没有任何命令行参数能换成别的文件（见下面“phase-1 的现状”）。上线仪式最大的电路是 `transfer2x2-referral`（20,501 条约束），2^15 就够；用 2^17 是因为以后的 `hold` 仪式（80,140 条约束，超过 2^16）可以复用同一份。
   - 冻结的是编译结果：两个电路的 R1CS 哈希和见证生成器（wasm）哈希写在 `lib.mjs` 的 `CIRCUITS` 里，`build.mjs` 编译出别的结果就报错退出。`init.mjs`、`verify-round.mjs`、`beacon.mjs` 每次都重新计算 `--build` 目录里 R1CS 文件本身的哈希，不看清单怎么写；`pin.mjs` 核对 wasm。`npm run check:circuit-freeze` 单独跑编译检查，它也在 `npm test` 里。
   - regtest 和 signet 的 TRANSFER 用的不是这份电路，而是 `circuits/development/transfer2x2-referral.circom`：它们的开发密钥是为那份电路生成的，和冻结电路不配套。两边靠四处隔开：电路源文件、密钥文件目录、验证密钥哈希表、证明文件表。后三处都分 development、rehearsal、mainnet 三套，由 `consensus.mjs` 的 `NETWORK_PROOF_KEY_SET` 指定每个网络用哪一套。
3. **编译器固定**：circom2 0.2.23、circomlib 2.0.5、`--O2`（`package.json` 已固定）。

## phase-1 的现状

- regtest 和 signet 的开发密钥用的是本机生成的**测试** ptau，任何正式环境都不能用它产生的密钥。
- 正式仪式的 phase-1 文件固定在代码里（`lib.mjs` 的 `LAUNCH_PHASE1`）：

  | 项 | 值 |
  |---|---|
  | 文件名 | `powersOfTau28_hez_final_17.ptau` |
  | 字节数 | 151,078,040 |
  | SHA-256 | `6b662a324867139fb1a20a324d90b6ff61856dfb23f59326909f14b0e2483ae0` |
  | BLAKE2b-512 | `6247a3433948b35fbfae414fa5a9355bfb45f56efa7ab4929e669264a0258976741dfbe3288bfb49828e5df02c2e633df38d2245e30162ae7e3bcca5b8b49345` |

- **外部的人怎样自己核对**：这份文件不是零聪生成的。snarkjs 的 README 里有一张“已准备好的 phase-1 文件”表，第 17 行列出这个文件名和它的 BLAKE2b（本仓库锁定的 snarkjs 0.7.6 在仓库根目录的 `node_modules/snarkjs/README.md`，上游仓库的 README 同一行）。上游只公布 BLAKE2b，SHA-256 和字节数是同一份文件算出来的。自己下载后算两种哈希，BLAKE2b 与上游那一行比，SHA-256 与上表比。下面的命令在 macOS 和 Linux 上都能跑，只用仪式本来就要装的 node（2026-12-24 在 macOS 上实际跑过，结果与上表一致；151 MB 的文件约 1 秒）：

  ```
  node -e 'const h=require("crypto").createHash("blake2b512");require("fs").createReadStream(process.argv[1]).on("data",(d)=>h.update(d)).on("end",()=>console.log(h.digest("hex")))' <文件>
  node -e 'const h=require("crypto").createHash("sha256");require("fs").createReadStream(process.argv[1]).on("data",(d)=>h.update(d)).on("end",()=>console.log(h.digest("hex")))' <文件>
  ```

  - 想用另一种实现再核对一遍：`python3 -c 'import hashlib,sys; h=hashlib.blake2b(); [h.update(b) for b in iter(lambda f=open(sys.argv[1],"rb"): f.read(1<<20), b"")]; print(h.hexdigest())' <文件>`（系统自带的 Python 3.9 就行）；SHA-256 用 `shasum -a 256 <文件>`。
  - 不要照别处的写法用 `b2sum` 或 `openssl dgst -blake2b512`：macOS 没有 `b2sum`，自带的 openssl（LibreSSL）也不认这个算法。Linux 上这两条能用，结果相同。
  - 下载地址：2026-12-12 用的是 `https://circom.info/powersOfTau28_hez_final_17.ptau`，是上游 README 当天列出的地址。锁定版 snarkjs 0.7.6 自带的 README 列的是更早的 `https://storage.googleapis.com/zkevm/ptau/…`，那天已经返回 403。地址会变，认的是哈希，不是地址。
- 为什么写死：知道 phase-1 秘密的人可以为两个电路伪造任意证明，后面有多少诚实的参与者都没用。以前这个哈希由协调人在命令行上给（`--ptau-sha256`），谁办仪式谁说了算；现在 `init.mjs`、`pin.mjs`、`verify-all.mjs` 对正式仪式都只认这一份，`--ptau-sha256` 已删除，写了会报错。
- 彩排和演练专用密钥可以用别的 phase-1 文件，但记录从第一项起就标明自己是彩排或演练（见“记录的用途”）。
- 本目录的脚本都不访问网络，不会自己下载任何东西；`--ptau=` 必须指向已经下载、自己核对过的文件。

## 记录的用途

`transcript.json` 的第一项写明这份记录是做什么用的（`purpose`），它在哈希链的起点，之后每一项的哈希都包含它，事后改不了而不改变全部已公布的哈希。

| `purpose` | 是什么 | phase-1 | 能固定到哪里 |
|---|---|---|---|
| `mainnet` | 主网的正式仪式 | 只能是 `LAUNCH_PHASE1` | 主网一栏 |
| `signet` | signet 的正式仪式 | 只能是 `LAUNCH_PHASE1` | 这个版本没有给它的栏位（signet 用开发密钥），`pin.mjs` 拒绝；绝不会进主网一栏 |
| `rehearsal-only` | 项目方单方生成的演练专用密钥，不是仪式 | 任意 | 演练一栏 |
| `dry-run` | 一台机器上走流程的彩排 | 任意 | 哪里都不能，`pin.mjs` 和 `verify-all.mjs` 一律拒绝 |

- **正式仪式的记录**第一项还必须带完整的绑定（`binding`），一项不能少，值必须等于代码里的值：正式标记 `ZSAT-LAUNCH-CEREMONY`、网络、外部参与者人数下限（项目方之外至少 3 位）、phase-1 的 SHA-256 和 BLAKE2b、两个电路的 R1CS 哈希、信标来源（比特币主网区块哈希，2^10 次迭代）。缺任何一项、多一项、或值不同，所有步骤都拒绝这份记录（`CEREMONY_BINDING`）。
- **彩排和演练的标记是永久的**：除了记录第一项，每位“参与者”的昵称里都必须带 `dry-run` 或 `rehearsal-only`，昵称写在密钥文件内部，换不掉。正式仪式的昵称反过来不能含这两个词。
- **没有标记的旧记录一律当彩排拒绝**（`CEREMONY_UNMARKED`）。旧格式（`ZSAT-CEREMONY-v2` 及更早）的彩排记录没有任何标记，在工具眼里和正式仪式一模一样，所以现在一份都不读。唯一还读的旧格式记录是写明 `rehearsal-only` 的那一份，也就是演练网络正在用的 `ceremony/rehearsal-only/transcript.json`，它只能进演练一栏。
- 记录里只有规则会读的字段：任何一项多出一个字段（包括给帖子类声明加一把公钥、给正式仪式加 `note`）就拒绝。文件本身也必须和工具写出来的一字不差：顶层只有 `format` 和 `entries`，不能有重复的字段名，空格和换行不能变。这样别人用肉眼或别的程序读到的内容，就是工具核对过的内容。公布和下载 `transcript.json` 时原样传文件，不要粘贴进会改换行的编辑框。
- 记录是协调人手里的文件。标记防的是拿错目录、敲错命令；防不了有人故意重写一份记录。防后者靠的是**已公布的记录哈希**：`pin.mjs` 必须给出封印时公布的那个哈希（第 7 步），它被写进代码，`verify-all.mjs` 只认它。

## 角色

- **协调人**：发起、逐轮验证、公布文件、最后封印。协调人看不到任何人的秘密，但手里的权力不止“拒收某人的贡献”。工具替读者查掉的：用哪一份 phase-1 文件（写死）、封印的迭代次数（写死）、记录与密钥里的贡献是否逐份一致、高度是否提前 432 块公布。工具查不了、要靠公开位置的时间戳和读者自己核对的：
  - 谁算“项目方之外”（`--external` 是协调人填的；帖子类声明程序不看内容）；
  - 信标区块哈希填的是不是那个高度的真实哈希（工具不连链，只拦下不可能是主网区块哈希的值）；
  - 公布高度时填的“当前高度”是不是真的（工具只拦下低于 900,000 的）；
  - 有没有丢掉某人的贡献（那个人事后查不到自己的哈希，已公布的记录哈希也会对不上）；
  - 记录有没有被整份重写（只有已公布的哈希能证明）。
- **参与者**：各自在自己的电脑上跑一条命令，然后把输出文件夹交回来。
- **任何人**：仪式结束后可以用 `verify-all.mjs` 从源码复查整条链。

## 流程

以下命令都在 `e2e1/` 目录下运行。`C=ceremony-out` 是仪式目录，`B=ceremony-out/build` 是编译目录。

### 1. 编译并公布 R1CS 哈希
```
node ceremony/build.mjs --out=$B
```
公布 `build-manifest.json`。别人可以用 `--expect=<公布的 manifest>` 重编译来核对。

### 2. 准备 phase-1
下载 `powersOfTau28_hez_final_17.ptau`，按“phase-1 的现状”一节自己算 BLAKE2b 和 SHA-256，与 snarkjs README 和上表核对。公布来源地址、字节数和两种哈希，让参与者和读者照着核对。

### 3. 初始化（第 0000 轮）
```
node ceremony/init.mjs --purpose=mainnet --build=$B --ptau=<ptau> --out=$C
node ceremony/verify-round.mjs --ceremony=$C --build=$B --ptau=<ptau> --round=0000
```
`--purpose` 必填：`mainnet`、`signet`、`dry-run`、`rehearsal-only` 之一，写进记录第一项，之后改不了。`$C` 必须是新目录，已有记录就拒绝。脚本打印 phase-1 文件的字节数和两种哈希。公布 `rounds/0000/` 和 `transcript.json`。

| 报错 | 原因 | 怎么办 |
|---|---|---|
| `CEREMONY_PHASE1` | `--ptau` 不是代码里固定的那一份 | 重新下载并核对哈希。不要改 `lib.mjs` 的常量：改了就不是这场仪式，公开复查会拒绝 |
| `CEREMONY_R1CS` | `--build` 里的 R1CS 文件不是冻结电路的 | 删掉编译目录，重新跑第 1 步 |
| `--ptau-sha256 is no longer an argument` | 用了旧命令 | 去掉这个参数 |
| `has a record already` | 目录里已有记录 | 换一个新目录；不要删已经公布过的记录 |

### 4. 参与者贡献（每人一轮，依次进行）
参与者拿到上一轮的文件夹（含 `manifest.json`）后运行：
```
node ceremony/contribute.mjs --in=<上一轮> --out=<新一轮> --name="<公开昵称>" [--extra]
```
- 脚本先核对输入文件与公布的 manifest 一致，再从系统随机源取 64 字节作为秘密。加 `--extra` 可以再手打一段随机文字混进去。秘密只在内存里，不写盘，不打印。
- 输出新一轮的两个 zkey 和 `attestation.txt`（贡献哈希）。参与者必须自己公开说明这份贡献是自己的：用公开过的 SSH 密钥签 `attestation.txt`，或发一条写明两个贡献哈希的帖子（见第 5a 步）。没有声明的贡献不计入封印所需的 3 份。
- 最好在用完即弃的环境里跑（新虚拟机或离线电脑），跑完关机。脚本清不掉内存、交换分区里的痕迹，只有丢弃整个环境才算清除。
- 昵称是 1 到 64 个可打印 ASCII 字符（英文字母、数字、常用符号，中间可以有空格），**不能有冒号**，所以不能直接拿 `https://…` 的主页地址当昵称，写成 `x.com/alice` 这样可以。它会公开，并写进密钥文件，之后改不了。正式仪式的昵称不能含 `dry-run` 或 `rehearsal-only`（大小写怎么写都不行）。`contribute.mjs` 当场检查，协调人一侧用的是同一条规则。
- 昵称区分大小写，要和公开声明里写的一模一样。

**参与者每一步核对什么、出错怎么办**

| 时候 | 核对什么 | 不对怎么办 |
|---|---|---|
| 拿到上一轮文件夹 | 协调人在仪式记录仓库公布了这一轮的记录哈希；文件夹里两个 zkey 的 `shasum -a 256` 等于公布的 `manifest.json` 里的值（脚本也会核对文件与同一文件夹里的 `manifest.json`，但那两样都来自协调人，所以要和公开位置的比） | 不要贡献，告诉协调人，等重新发 |
| 运行 `contribute.mjs` | 用的是协调人指定提交的代码；只用这条命令，不要直接调 snarkjs（用别的方式做出的贡献可能在协调人那里被拒收） | 报 `input zkey does not match`：文件传坏了，重新取。报 `--name must be 1 to 64 printable ASCII characters, without a colon`：昵称太长、有中文等非 ASCII 字符、或有冒号，换一个；这时什么都还没写，直接重跑 |
| 运行之后 | 留下 `attestation.txt`（两个贡献哈希）；随机数没有抄下来、没有截图；环境已丢弃 | 怀疑随机数泄露：马上告诉协调人，这份贡献会被剔除不计（第 5c 步），其他人的不受影响 |
| 公开声明 | 用自己早已公开的密钥签名，或在公认属于自己的账号发帖，写明两个贡献哈希 | 没有声明的贡献不计入 3 份 |
| 协调人验证之后 | 新公布的记录里有自己那一轮，昵称、两个贡献哈希与 `attestation.txt` 一致 | 协调人说 `CEREMONY_CONTRIBUTION_KIND` 或 `CEREMONY_NAME`：这一轮没有记入，从同一个上一轮文件夹重新运行 `contribute.mjs` 再交一次即可，不影响别人 |
| 仪式结束后 | **一定要查**：用 `verify-all.mjs --participant-hash=<自己的贡献哈希>` 确认贡献在最终密钥里；phase-1 文件自己下载、自己核对哈希；已公布的记录哈希自己从公开位置抄 | 查不到自己的哈希，或记录哈希对不上：公开说出来。这正是这场仪式靠参与者发现问题的地方 |

### 5. 协调人验证每一轮
```
node ceremony/verify-round.mjs --ceremony=$C --build=$B --ptau=<ptau> --round=0003 --prev=0002 --external=yes
```
`--external` 写明这一份是不是项目方之外的人贡献的。脚本从文件里看不出来，所以每一份新贡献都必须写 `yes` 或 `no`，漏写会在耗时的验证之前就报错。第 0001 轮是项目方自己的，不能写 `yes`，计数时也一律不算。同一个昵称只算一位，但只认一模一样的写法：`alice` 和 `Alice` 在工具眼里是两位。**同一个人换个昵称、换个账号再来一轮，工具认不出**，会算成两位；这只能靠协调人和读者去看声明是不是不同的人（第 5a 步、第 8 步）。
**每一轮都要对照公布的参与者名单核对昵称。** 运行之前先看交回的 `attestation.txt` 里 `participant:` 一行，和名单上这一轮的人是不是一字不差（大小写、空格都算）；运行之后再看记录里的 `participant`。工具不知道名单：写错的昵称照样记入，之后改不了；和前面某一轮同名的，只有先出现的那一轮计入 3 份。对不上就不要运行，请参与者用名单上的昵称重做。
脚本会从 R1CS 和 phase-1 开始验证整条链，并检查新一轮正好比上一轮多一个贡献、之前的贡献一个不少、两条链上署名一致。通过后公布这一轮。

被拒收的一轮不会写进记录，上一轮原样有效，请这位参与者（或下一位）从上一轮重新做：

| 报错 | 原因 | 怎么办 |
|---|---|---|
| `CEREMONY_CONTRIBUTION_KIND` | 交回的是“信标类型”的贡献（没用 `contribute.mjs`，直接调了 snarkjs 的信标函数）。它没有秘密；以前要到封印才发现，那时整场只能重来 | 删掉这一轮的文件夹，请参与者用 `contribute.mjs` 重做 |
| `CEREMONY_BEACON_ITERATIONS` | 同上，而且迭代次数不是 2^10 | 同上 |
| `CEREMONY_NAME` | 昵称不是 1 到 64 个可打印 ASCII 字符，或有冒号。用 `contribute.mjs` 做的贡献不会出现，它当场就拒绝这样的昵称 | 同上，换昵称 |
| `CEREMONY_ROUNDS_CLOSED` | 信标高度已经公布，贡献已截止（第 5b 步） | 这一轮不收。用记录里已有的轮次封印；只有计入的外部贡献不足 3 份时才能作废高度再补人（第 5c 步） |
| `CEREMONY_RECORD: … not spelled as these tools write it` / `not whole` / `has a field that no rule reads` | `transcript.json` 被改过、传输时变了样、或只写了一半 | 见“中断、重启和记录损坏”一节，取回最近公布的副本 |
| `purpose differs from its contributions` | 正式仪式的昵称里有 `dry-run` / `rehearsal-only`，或彩排的昵称里没有 | 同上，换昵称 |
| `CEREMONY_R1CS` | `--build` 目录里的 R1CS 文件被换过 | 重新编译（第 1 步），再验证这一轮；贡献本身不用重做 |
| `phase-1 file differs` | `--ptau` 不是初始化时那一份 | 换回核对过的文件 |
| `expected N contributions` / `differs from the previous round` | 少了或换了前面的贡献，或文件不是在上一轮基础上做的 | 拒收，请参与者从公布的上一轮重做 |

**每一步之后都要公布记录哈希。** `transcript.json` 是一条哈希链：初始化、每一轮、每份声明、公布高度、偏离、封印各是一项，每项含前一项的哈希。每个会写记录的脚本最后都打印"当前记录哈希"（`Current record hash`）。协调人必须在做下一步之前，把它和新的 `transcript.json` 一起提交到公开的仪式记录仓库；**最后一轮、公布高度、封印**这三步的哈希还要发到第二处公开位置（项目的公开账号）。每个哈希都包含它前面的全部内容，所以这三个就锁住了整份记录。这三条消息发出后，各在一个第三方网页存档服务上存一份，把存档地址也写进仪式记录仓库：帖子以后被删或改过，读者还能看到当时的内容和时间。
- 记录是协调人手里的文件，用编辑器可以改，连哈希也可以全部重算。改不掉的只有已经公布出去的哈希，所以少公布一次，那一步就少一份证据。
- 一次运行可能写两项（作废高度时同时剔除贡献），公布最后那个哈希即可，它包含前面全部内容。

### 5a. 记录参与者的公开声明
"来自外部"是协调人的一面之词，只有参与者自己公开说过的话能佐证。封印要求至少 3 份计入的外部贡献附有声明，两种任选：

签名（脚本自动验签）。脚本先用记录里这一轮的昵称、上一轮编号、两个贡献哈希和两个 zkey 哈希重新生成 `attestation.txt` 应有的内容，和 `rounds/<轮次>/attestation.txt` 逐字节比较；多一个字、少一个换行都拒绝（`CEREMONY_STATEMENT: … the signed text is not this contribution's attestation.txt`，并指出是哪一行）。签名文件里也只能有一段 SSH 签名。这样写进记录的只有标准文本，参与者加不进别的内容。被拒绝时，请参与者拿 `contribute.mjs` 写出的原文件重新签一次，不用重做贡献。参与者用自己早已公开的 SSH 密钥签 `attestation.txt`，把 `.sig` 文件、公钥和公钥的公开地址交给协调人：
```
ssh-keygen -Y sign -f <自己的私钥> -n zsat-ceremony attestation.txt
node ceremony/record-statement.mjs --ceremony=$C --round=0003 --signature=<attestation.txt.sig> --public-key=<公钥文件> --public-key-url=<公钥的公开地址>
```
公开帖子（脚本不联网，要人工核对）。参与者在公认属于自己的账号上发帖，写明自己的两个贡献哈希：
```
node ceremony/record-statement.mjs --ceremony=$C --round=0003 --url=<帖子地址>
```
声明记进记录，每轮一份，不能改；同一把公钥或同一个账号不能用在两轮上。封印之后不能再补。
- 帖子的账号按"主机 + 路径第一段"认，例如 `x.com/somebody`。主机名和账号不分大小写，`www.`、`m.`、`mobile.` 前缀、主机名末尾的点、账号前的 `@` 都去掉，`twitter.com` 当作 `x.com`，路径其余部分、`?` 和 `#` 后面的部分、末尾斜杠都不看。两份声明的账号相同就拒绝第二份。
- 有些网站的路径第一段不是账号（例如 `reddit.com/r/…`、`bsky.app/profile/…`、论坛的 `topic`），那里只能收第一位，后面的人请改用签名或别的网站。
- **地址里没有账号名的帖子不要收**，例如 `https://x.com/i/web/status/…`、短链接、镜像站。脚本看不出它和 `x.com/somebody` 是不是同一个人。请参与者给出带自己账号名的原始地址。
- **同一账号换平台、同一人多个账号，脚本认不出。** 它也不能判断公钥或账号是否真属于那个人。公开复查会提醒哪几轮的帖子在同一个网站上，要人去看是不是不同的人。

### 5b. 提前公布信标高度
外部贡献**满 3 份、验证通过、声明已记录并公布之后**，选一个至少 432 块（约 3 天）之后的比特币高度，不足 432 块、或附有声明的外部贡献不足 3 份，脚本都会拒绝：
```
node ceremony/announce-beacon.mjs --ceremony=$C --height=<H> --current-tip=<当前高度>
```
两个高度都只写数字。正式仪式的当前高度低于 900,000（比特币主网 2025 年 6 月已经超过）就拒绝（`CEREMONY_TIP`）；高一点或低一点的错工具看不出来，请两个人各自查一次。正式仪式的信标高度最多比当前高度多 4,320 块（约 30 天），再高就拒绝：高度公布后不能随意更换，多打一位数会让仪式卡住。
马上公布记录哈希和 `transcript.json`。

- **公布高度就是贡献截止。** 高度一公布，工具不再收任何一轮（`CEREMONY_ROUNDS_CLOSED`）。所以先确认：最后一轮已经验证、它的记录哈希已经在两处公开位置公布、要收的声明都已记录，再公布高度。
- 为什么这样定：公布高度那一项排在所有轮次之后，它的哈希包含了全部轮次。这个哈希在区块 H 之前至少 432 块就公布了，那时没有人知道区块哈希；之后谁想加一轮或把最后一轮重做一遍来挑最终密钥，公布高度那一项的哈希就变了，和早先公布的对不上。以前高度公布后还能加轮次，协调人看到区块哈希后可以反复重做最后一轮、在几把最终密钥里挑一把。
- 高度公布后有人还想参加：不收。只有计入的外部贡献不足 3 份时才能作废高度、补人、再公布新的高度（第 5c 步）。
- 封印、固定和公开复查三步都会重新核对全部规则：记录里的轮次与密钥里的贡献逐份一致、3 份外部贡献附有声明、签名有效。

### 5c. 记录偏离：贡献不再计入、作废高度（只在需要时）
某份外部贡献不能再计入时（例如参与者声明自己的随机数泄露），随时可以记录：
```
node ceremony/record-deviation.mjs --ceremony=$C --current-tip=<当前高度> --reason="<原因>" --discount=<轮次，多轮用逗号隔开>
```
各轮贡献都留在链上，不重来，只是不再计入 3 份。计入的外部贡献（都要附有声明）不足 3 份就**不能封印**，脚本会拒绝。
如果这时高度已经公布，加上 `--void-height=<已公布的高度>` 作废它。补邀参与者，满 3 份后重做第 5b 步公布新的高度。
- 原因、轮次、作废的高度、当时的区块高度都记进 `transcript.json`，并写明那个区块当时是否已经出现。公开复查会逐条打印。每次记录后马上公布。
- 只要还有 3 份外部贡献计入，脚本就拒绝作废高度。否则协调人可以在看到区块哈希之后挑选信标。

### 6. 封印
区块 H 出来后（建议再等 6 个确认），用它的区块哈希封印：
```
node ceremony/beacon.mjs --ceremony=$C --build=$B --ptau=<ptau> --last=<最后一轮> --block-height=<H> --block-hash=<区块哈希>
```
输出 `final/*.zkey`、`final/*.verification_key.json`，以及每个 VK 的 SHA-256。公布 `final/` 和 `transcript.json`，**并公布最后打印的记录哈希（封印哈希）**：第 7 步固定密钥时要用它，它会被写进代码。

- 信标是“高度 H 的比特币主网区块哈希，做 2^10 次 SHA-256 迭代”。迭代次数写死在 `lib.mjs`，并且每次读任何一条链都从密钥文件本身核对：最终密钥里的信标不是 2^10 次，封印、固定、公开复查全部拒绝（`CEREMONY_BEACON_ITERATIONS`），记录里写成多少都没用。
- 协调人看到区块哈希之后还剩什么可挑，如实说：迭代次数没有余地（写死）；轮次没有余地（高度公布后工具不再收，见第 5b 步）；高度本身只有在计入的外部贡献不足 3 份时才能作废。这三条里后两条**靠的是公开位置的时间戳**：工具只能保证“公布高度那一项”排在所有轮次之后，保证不了那一项真的是在区块 H 之前公布的。协调人如果事后整份重写记录，哈希会和早先公布的不同，但只有去看公布时间的读者才看得出来（第 8 步“看时间”）。
- 正式仪式的区块哈希必须是 64 位小写十六进制，前 16 位都是 0，否则拒绝（`CEREMONY_BLOCK_HASH`）。这只拦得住抄成别的东西、或字节顺序反了的哈希，拦不住抄成另一个区块的哈希。
- 区块哈希是手填的，工具不连链。请至少两个人各自在不同的区块浏览器或自己的节点上查高度 H 的哈希，再填。填错了公开复查的读者会发现，那时只能整场作废。
- 报 `CEREMONY_ROUNDS`、`CEREMONY_CONTRIBUTION_KIND`：最后一轮的密钥和记录对不上，不要绕过。回到第 5 步重新验证最后一轮，找出是哪一轮的文件被换了。

### 6b. 固定之前：用最终密钥真实生成一个证明
验证通过说明密钥和电路配套；再实际用一次，确认这几个文件真的能给钱包和节点用。对主网铸造一开始就要用的 `claim-owner` 做：
```
node -e '
const [wasm, zkey, vkFile] = process.argv.slice(1);
const { groth16 } = require("snarkjs");
(async () => {
  const poseidon = await require("circomlibjs").buildPoseidon();
  const spendSecret = BigInt("0x" + require("crypto").randomBytes(31).toString("hex"));
  const ownerId = poseidon.F.toObject(poseidon([spendSecret]));
  const { proof, publicSignals } = await groth16.fullProve({ ownerId, claimPayloadHash: 7n, spendSecret }, wasm, zkey);
  const vk = JSON.parse(require("fs").readFileSync(vkFile, "utf8"));
  const good = await groth16.verify(vk, publicSignals, proof);
  const bad = await groth16.verify(vk, publicSignals.with(-1, "8"), proof);
  console.log(good && !bad ? "OK: the final key proves, and refuses another statement" : "FAILED");
  process.exit(good && !bad ? 0 : 1);
})();' $B/claim-owner/claim_owner_js/claim_owner.wasm $C/final/claim-owner.zkey $C/final/claim-owner.verification_key.json
```
必须打印 `OK: …`，退出码 0；否则不要固定。这条命令 2026-12-25 用演练专用密钥（同一份冻结电路）跑过。`transfer2x2-referral` 没有现成的同类命令，它在第一阶段不启用；启用它的那次发布之前也要这样试一次。

### 7. 把 VK 固定进验证器
```
node ceremony/pin.mjs --ceremony=$C --build=$B --ptau=<ptau> --seal-hash=<封印时公布的记录哈希>
```
四个参数对正式仪式均为必需：`--ceremony` 指向已封印的仪式目录；`--build` 指向重编译后的电路目录（含各电路的 R1CS 和 wasm）；`--ptau` 指向核对过哈希的 phase-1 文件；`--seal-hash` 是第 6 步公布的封印哈希。例如：
```
node ceremony/pin.mjs --ceremony=ceremony-out --build=ceremony-out/build --ptau=/data/powersOfTau28_hez_final_17.ptau --seal-hash=<64 位十六进制>
```
**`--seal-hash` 请从公开位置抄，不要从仪式目录里的 `transcript.json` 抄。** 它的用处就是证明“这个目录里的记录就是公布过的那一场”：本机可能有很多份看起来完整的记录（彩排、试跑、重做前的旧目录），目录指错时哈希对不上，脚本拒绝（`CEREMONY_SEAL_HASH`）。从目录里抄，这道检查就白做了。请第二个人独立从另一处公开位置抄一遍，两人一致再运行。

脚本一开始就打印这份记录的用途和计入的外部参与者（轮次、昵称、声明地址）。**先看一眼是不是那场仪式的人**，不是就按 Ctrl-C：这时什么都还没写。

固定之前脚本逐项拒绝：

| 报错 | 原因 | 怎么办 |
|---|---|---|
| `CEREMONY_UNMARKED` | 记录没有用途标记，是旧格式的彩排 | 目录指错了。正式仪式的目录是用 `init.mjs --purpose=mainnet` 建的那一个 |
| `CEREMONY_DRY_RUN` | 这是一份彩排记录。彩排记录会先走完正式固定的全部检查（见“彩排”一节），最后在写入之前停在这里 | 练习时这就是预期结果；正式固定时看到它，说明目录指错了 |
| `CEREMONY_BINDING` / `CEREMONY_PHASE1` / `CEREMONY_R1CS` | 记录第一项的绑定不完整，或与代码里的值不同 | 这份记录不是用这版工具办的正式仪式，不能固定。不要手改记录 |
| `CEREMONY_NO_COLUMNS` | 记录是 signet 的正式仪式 | 这个版本没有 signet 的栏位；不会、也不能写进主网一栏 |
| `--seal-hash ... is required` / `CEREMONY_SEAL_HASH: the record in ...` | 没给封印哈希，或目录里的记录不是公布的那一份 | 核对目录和哈希，哪个错了改哪个 |
| `CEREMONY_SEAL_HASH: this checkout already pins` | 这个检出已经固定过另一份记录 | 一个版本只认一份记录。确实要换（仪式重办），先由评审把 `sealed-record.mjs` 和主网三张表恢复为空，再固定 |
| `CEREMONY_WASM` | `--build` 里的 wasm 不是冻结电路的见证生成器 | 重新编译（第 1 步）。钱包用这个文件算票据，不能装别的 |
| `CEREMONY_BEACON_ITERATIONS` | 最终密钥的信标不是 2^10 次迭代。用原样的 `beacon.mjs` 封印不会出现，出现说明封印用了改过的工具 | 这次封印无效，不能固定，也不要手改记录。已封印的记录不能追加：只能从封印之前公布的那份记录和最后一轮的文件，用原样的工具重新封印（区块哈希不变，结果是确定的），并公开说明原来的封印哈希作废 |
| `EXTERNAL_CONTRIBUTIONS` / `CEREMONY_STATEMENT` / `CEREMONY_ROUNDS` | 外部贡献不足 3 份、声明无效、记录与密钥不一致 | 不能固定；见第 5 步各节 |

脚本会先核对记录的用途和绑定、封印哈希、R1CS、wasm 和 ptau 哈希，验证全部最终 zkey 的贡献链、信标及导出的 VK，全部通过后才安装。
它一次写完主网一栏的全部证明相关常量，regtest 和 signet 的开发密钥哈希不动：
- `packages/zsat-core/src/params/verification-key-files.mjs` 里的 `MAINNET_VERIFICATION_KEY_SHA256`，和 `packages/zsat-core/src/params/consensus.mjs` 里的 `MAINNET_VERIFICATION_KEY_CANONICAL_SHA256`；
- `packages/zsat-core/src/params/proof-artifacts.mjs` 里 `MAINNET_PROOF_ARTIFACTS` 两个电路的 wasm 和最终 zkey（文件名、字节数、SHA-256）。wasm 取自 `--build` 目录，哈希必须等于 `lib.mjs` 里冻结的值；
- `e2e1/ceremony/sealed-record.mjs` 里的 `SEALED_RECORD_HASH.mainnet`：这个版本认的那一份记录的封印哈希；
- 用仪式密钥的每个网络的参数文档 `docs/rules/zsat-params-v4-<网络>.md` 里"认领电路验证密钥"那一行。

同时把每个电路的 VK、wasm、最终 zkey 按固定的文件名放进 `build/mainnet/<电路>/`，主网节点只从这里读。任何一项检查不过，一个文件都不会写。`build/<电路>/` 里的开发密钥不动，regtest、signet 节点照常能启动。

`hold` 不在上线仪式里，主网一栏保持为空。想先在别的检出里试，加 `--target=<仓库根目录>`。

然后：
- 把 `build/mainnet/<电路>/` 里的 wasm 和 zkey 提供给钱包下载，重新打浏览器包；
- 有几条测试断言主网的密钥"仪式之前为空"（`mainnet-proof-keys`、`mainnet-launch-guard`、`rehearsal-network`），固定后会变红。把它们改成断言新的固定值，不要删；
- 跑 `npm run check`。其中 `check:verification-keys` 现在核对每一套已固定的密钥文件（开发、演练、主网），不只开发密钥：`build/mainnet/` 或 `build/rehearsal/` 里的文件缺了或不对，这一步就红；
- 按正常流程评审后合入 main。评审要看：`sealed-record.mjs` 里的哈希等于公开位置公布的封印哈希；改过的测试断言的是具体值，不是“不为空”。

### 7b. 填上其余参数，定下参数哈希
每个网络各做一次。在这之前，该网络拒绝启动。
1. 把起始高度、四个脚本或地址、锚节点签名公钥填进 `packages/zsat-core/src/params/consensus.mjs` 里该网络的那一栏。只有这一步是手填，请两个人各自核对。
2. 看将要写出的参数文档和哈希，不写任何文件：
```
node ceremony/fix-parameters.mjs --network=mainnet
```
3. 核对无误后加 `--write`。它按代码里的值写参数文档，删掉"待定"说明段，算出文档的 SHA-256，写进 `packages/zsat-core/src/params/upgrade-rule-hashes.mjs`。只要还有一个值待定，它就列出来，保留说明段，哈希留空。
4. 跑 `npm run check`。其中会核对文档和代码逐行一致、哈希等于文件的哈希。

规则文档和编码文档的哈希已经固定，这里不动。锚节点签名公钥不在参数文档里，缺了它由启动守卫拒绝。

### 8. 公开复查（任何人）
**完整复查要等发布提交公布之后才能做**（固定了密钥的那个提交，由项目公布哈希）。在那之前可以核对记录哈希、参与者的声明和区块哈希，但下面的脚本最后一步必然失败。

先看工具和电路在仪式之后有没有被改过：
```
git diff <仪式提交> <发布提交> -- e2e1/ceremony e2e1/circuits
```
（在仓库根目录运行。）脚本和电路里应当只有 `e2e1/ceremony/sealed-record.mjs` 的变化，也就是填上了封印哈希。说明文字（`README.md`）如果改过也会列出来，逐行看一遍。别的文件有变化，就先问清楚为什么，不要直接相信复查脚本的结论。

```
node ceremony/verify-all.mjs --ceremony=$C --ptau=<ptau> --published=<已公布的记录哈希列表> [--participant-hash=<你的贡献哈希>]
```
它会从源码重编译、核对 R1CS、从头验证两条链、核对信标（含迭代次数），并核对主网一栏固定的全部值：VK 的两种哈希、参数文档里的认领电路验证密钥、wasm 和最终 zkey 的字节数与 SHA-256。它还核对三件以前只能靠人看的事：记录是正式仪式的（用途和完整绑定）；`--ptau` 是代码里固定的那一份（并把你给的文件和代码里的文件名、字节数、SHA-256、BLAKE2b 都打印出来，请拿 BLAKE2b 和 snarkjs README 比）；这份记录的封印哈希等于这个版本代码里写的那一个（`sealed-record.mjs`），别的记录即使自身完整也拒绝（`CEREMONY_SEAL_HASH`）。必须在**固定密钥之后**的发布提交上跑；在仪式提交上跑，最后一步必然失败，因为主网一栏还是空的。带上 `--participant-hash` 还会确认你的贡献在最终密钥里。信标区块哈希请自己在任意区块浏览器上核对。

脚本通过不等于仪式可信，下面几件事要自己做：
- **收集已公布的记录哈希**：从仪式记录仓库抄下每一步的哈希（最后一轮、公布高度、封印这三个再和第二处公开位置核对），按时间先后写进一个文本文件，每行一个（哈希后面可以写备注）。脚本核对每一个都在记录里而且顺序一致，删掉或改过任何一项历史都会对不上；最后一轮、公布高度、封印这三项必须在列表里，缺一项就报错（`CEREMONY_PUBLISHED: your list of published hashes lacks the …`）：从末尾砍掉几项再重做，前面的哈希不会变；最后一轮什么时候公布的，是贡献在区块出现之前截止的唯一证据。别的项在记录里有、列表里没有，会列出来。实在拿不到列表时要显式写 `--no-published`，那时脚本只说"记录没有和公布的哈希核对"，不会说"全部通过"，退出码是 2（0 只表示全部核对过），这场仪式也**不能算验证过**。
- **逐一核对参与者**：脚本打印每一轮的昵称、两个贡献哈希、是否计入，以及声明。打开每位参与者的公钥地址或帖子，确认确实属于那个人、帖子里的哈希一致，并且几位不是同一个人。
- **看偏离**：脚本逐条打印被剔除的贡献和作废的高度。
- **看时间**：这一步工具做不了，只能人去公开位置看发布时间。脚本会打印一行 `Look at the times yourself…`，给出最后一轮的轮次和记录哈希。要核对三条：
  1. 最后一轮的记录哈希，发布时间早于公布高度的那条消息；
  2. 公布高度的那条消息，发布时间早于区块 H（按规则应当早约 3 天；记录里的“当时高度”是协调人填的，要和消息的发布时间对得上）；
  3. 封印哈希的发布时间晚于区块 H。
  任何一条对不上，或者公开位置的帖子被编辑过、删过重发，就不要把这场仪式当作可信：协调人可能是看到区块哈希之后才定下最后一轮的。

## 中断、重启和记录损坏

每个会写记录的脚本都是“全部检查通过后才写”，记录文件是先写到旁边再改名替换的，所以断电或 Ctrl-C 之后 `transcript.json` 要么是旧的、要么是新的，不会是半个。各种情形怎么继续：

| 情形 | 现象 | 怎么办 |
|---|---|---|
| `verify-round.mjs` 跑到一半被打断 | 记录里可能已经有这一轮，但这一轮文件夹里没有 `manifest.json`，下一位参与者的 `contribute.mjs` 报找不到它 | 对同一轮原样重跑同一条 `verify-round.mjs`。记录里已有这一轮时，它只核对与记录一致、补写 `manifest.json`，不会记第二遍 |
| `beacon.mjs` 跑到一半被打断 | `final/` 里有部分文件，记录没有封印项 | 原样重跑同一条命令。区块哈希不变，结果是确定的，会覆盖 `final/` |
| `contribute.mjs`（参与者）被打断 | 输出文件夹不完整 | 删掉输出文件夹，从同一个上一轮文件夹重跑。每次运行用新的随机数，不影响别人 |
| 已经记入的一轮，文件夹被覆盖或删掉 | `verify-round.mjs` 报 `differs from what is on record`，或下一位报 zkey 与 manifest 不符 | **已记入的轮次目录不要动。** 从公开位置取回这一轮公布过的文件夹放回去，再对它重跑 `verify-round.mjs` 确认。不要为了让它通过去改记录 |
| `transcript.json` 读不出来 | `CEREMONY_RECORD: transcript.json is not whole`（文件残缺）或 `not spelled as these tools write it`（内容被改写过格式） | 取回**最近一次公布**的 `transcript.json` 原样放回，核对它最后一项的哈希等于最近公布的记录哈希。公布之后、损坏之前做过的那一步（如果有）重做一遍。目录里若留有 `transcript.json.partial`，那是没写完的半成品，删掉 |
| 记录哈希链对不上 | `CEREMONY_RECORD: entry N … was changed, or one before it was removed` | 同上，取回公布的副本。**不要手工改记录、重算哈希**：改过的记录和已公布的哈希对不上，公开复查会拒绝 |
| 整台机器坏了 | — | 协调人机器上没有任何秘密。换一台机器，取同一个提交的代码，从公开位置取回最近公布的 `transcript.json` 和各轮文件夹，重新编译（第 1 步，R1CS 哈希必须相同），接着做 |

所以每一步之后都公布记录哈希、`transcript.json` 和这一轮的文件夹，不只是为了让别人核对，也是协调人自己唯一的备份。

## 文件大小与耗时（参考）

| 电路 | 约束数 | zkey 大小 | 单次贡献 |
|---|---|---|---|
| claim-owner | 214 | 约 0.1 MB | 秒级 |
| transfer2x2-referral | 20,501 | 约 15 MB | 十几秒 |
| hold（不在上线仪式内） | 80,140 | 约 53 MB | 约 1 分钟 |

普通笔记本就能参与，不需要专门的机器。

## 彩排

`bash ceremony/dry-run.sh <phase-1 文件> <新的工作目录>` 在一台机器上走完整个流程：编译、初始化、项目方加 3 位模拟的外部参与者、各自的声明、提前公布信标、封印。phase-1 可以是任意文件（一次性的测试文件也行）。2026-10-31 在云端 4 核机器上用一次性的 2^16 测试 phase-1 跑通，用时 16 分钟（那时还是 3 位）。

- 彩排的记录从第一项起写明 `dry-run`，每个“参与者”的昵称都带 `dry-run`，写在密钥里。它的密钥哪里都进不去。
- 彩排产物绝不能用在任何地方。跑完把工作目录删掉，不要和正式仪式的目录放在一起。
- 2026-12 中旬以前的彩排目录是旧格式，没有标记，现在的工具一份都不读（`CEREMONY_UNMARKED` 或格式不符）。

### 怎样彩排“固定”和“公开复查”

**绝不要为了练习办一份 `--purpose=mainnet` 或 `--purpose=signet` 的试跑。** 那样的记录在工具眼里就是一场正式仪式：只要本机有过一份，“目录指错”的风险就回来了，那时唯一的防线只剩“封印哈希从公开位置抄”这一条人工步骤，工具分不出哈希是从哪里抄的。需要练的三样东西，分两条安全的路：

1. **固定这一步的全部检查，用彩排记录练。** 对 `dry-run.sh` 的产物运行第 7 步的命令：
   ```
   node ceremony/pin.mjs --ceremony=<彩排目录>/ceremony --build=<彩排目录>/build --ptau=<彩排用的 phase-1 文件> --seal-hash=<彩排封印时打印的记录哈希>
   ```
   它和正式固定走同一段代码：要封印哈希并比对、验签、打印参与者、从头验证两条链、核对信标和迭代次数、核对 wasm 和最终 zkey。全部通过后，在写入任何文件之前以 `CEREMONY_DRY_RUN: every check of a launch ceremony's pin passed for this record, and nothing is written` 结束，退出码 1。看到这一句就是练成了；看到别的报错，就是正式那天也会遇到的问题。和正式固定只差一处：彩排可以用别的 phase-1 文件，所以不比固定的那一份（用真的那一份来彩排，这一处也等于练到了）。这不是开关：走哪条路只看记录第一项写的用途，没有任何参数能让彩排记录写进去。
2. **写入和公开复查，用演练专用密钥在一份临时副本里练。** 演练专用密钥本来就能固定，只是进演练一栏：
   ```
   git clone <本仓库> /tmp/pin-practice && cd /tmp/pin-practice && npm ci      # 一份用完就删的副本
   cd e2e1
   bash ceremony/rehearsal-keys.sh <phase-1 文件> /tmp/practice-keys
   node ceremony/pin.mjs --ceremony=/tmp/practice-keys/ceremony --build=/tmp/practice-keys/build --ptau=<phase-1 文件>
   node ceremony/verify-all.mjs --ceremony=/tmp/practice-keys/ceremony --build=/tmp/practice-keys/build --ptau=<phase-1 文件> --published=<这次各步打印的记录哈希>
   ```
   这练到了：真实电路上的耗时、写哪些文件、`npm run check` 之后哪里会红、复查的输出怎么读。副本里演练一栏的密钥被换成了新的一套，**所以这份副本不能合并、不能部署，练完整个删掉**（合进去会换掉演练网络正在用的密钥；主网一栏无论如何不会被碰）。也可以不建副本，直接给 `pin.mjs` 加 `--target=<副本的根目录>`，复查时运行副本里的 `verify-all.mjs`。
3. **只有正式记录才走的那几处**（写进主网一栏、写 `sealed-record.mjs`、复查时比对它）练不到真实电路上，这是有意的：能练到就意味着存在一份能写进主网一栏的非正式记录。这几处由 `test/ceremony-hardening.test.mjs` 的第一条测试每次 `npm test` 时用替身小电路跑一遍（init 到固定到公开复查，脚本、记录、检查都是真的）。

剩下的风险和人工步骤：正式那一次仍是第一次在真实电路上往主网一栏写。出错时脚本在写入前就退出，不会留下写了一半的状态；写完之后跑 `npm run check` 和第 8 步的公开复查，两步都过再合并。封印哈希由两个人各自从公开位置抄（第 7 步）。

## 演练专用密钥（不是仪式）

主网演练（网络名 `rehearsal`）不等仪式，先用自己的一套密钥。

- **由项目方单方生成，没有其他参与者。项目方有能力用它在演练网上伪造认领和转账证明。演练代币没有价值。**
- 电路就是冻结的那两份，phase-1 也是公开的那一份。信标只是一段固定文字的哈希，不是比特币区块哈希，不提供任何保证。
- 标记：记录的 `purpose` 是 `rehearsal-only`，每条贡献的名字和 zkey 文件名都带 `rehearsal-only`。
- 生成记录：`ceremony/rehearsal-only/transcript.json`。密钥文件和其他构建产物一样不进仓库，装在 `build/rehearsal/<电路>/`。
- 固定的值在代码的 `REHEARSAL_*` 三张表里。启动守卫和 `scripts/check-deploy-keys.mjs` 按哈希和文件名拒绝它们出现在主网一栏；rehearsal 拒绝开发密钥。
- `packages/zsat-core/src/params/refused-proof-keys.mjs` 是永久拒绝名单，列出历次开发密钥和演练密钥，**只增不删**。`pin.mjs` 固定演练密钥时自动把新哈希加进去，旧的留着；换开发密钥时要手工加，漏了测试会变红。

重新生成（会得到另一套密钥，参数哈希随之改变）：
```
bash ceremony/rehearsal-keys.sh <ptau> <新的工作目录>
node ceremony/pin.mjs --ceremony=<工作目录>/ceremony --build=<工作目录>/build --ptau=<ptau>
```
演练专用密钥不是正式仪式，不需要 `--seal-hash`，phase-1 的哈希记进记录但不与固定值比（现有那一套用的就是公开的那一份）。重新生成会换掉演练网络正在用的密钥，等于另起一条演练链，先问清楚再做。
`pin.mjs` 和 `verify-all.mjs` 按记录里的 `purpose` 决定写入和核对哪一栏，没有可以写错的参数。

**第二步演练**：仪式封印后、主网启动前，用真正的仪式密钥再起一次短演练。把 `NETWORK_PROOF_KEY_SET` 里 rehearsal 的值改成 `"mainnet"`，给它新的起始高度和地址，把参数文档里的认领电路验证密钥换成主网的，再跑 `fix-parameters.mjs`。密钥是参数的一部分，所以这是一条新的演练链，不能在原链上换。`REHEARSAL_*` 三张表不用清空。
