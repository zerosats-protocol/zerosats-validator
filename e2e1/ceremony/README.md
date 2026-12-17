# Zerosats Groth16 phase-2 仪式

主网上线仪式覆盖两个电路：`claim-owner`、`transfer2x2-referral`。每个电路各有一条 zkey 链，每位参与者在同一轮里给两条链各贡献一次。

## 电路范围

- **不含 `hold`（持币证明，群聊用）**：项目决定，主网上线仪式不包括它。`hold` 不属于共识，只由群聊 relay 校验，所以以后再加不需要硬分叉。
- 群聊在主网上线时关闭。等它有了自己的客户端、relay、电路审计后，再单独办一次只含 `hold` 的仪式。届时把 `hold` 加回 `lib.mjs` 的 `CIRCUITS`（或另建一份只含它的列表），流程与本文相同。
- `circuits/hold.circom` 和 `build/hold/` 的测试密钥原样保留，只用于测试；`VERIFICATION_KEY_SHA256.hold` 仍是测试密钥哈希，主网不得使用。

只要参与者中有**一个人**诚实地丢掉了自己的随机数，最终密钥就是安全的。所以参与者越多、越互不相关越好。

## 前提（开始前必须满足）

1. **电路冻结**：这两个 `.circom` 都不再改。仪式后再改任何一条约束，就要重做那个电路的仪式。
2. **公开 phase-1**：用 Hermez / PSE 公开的 Powers of Tau，至少 2^17。上线仪式最大的电路是 `transfer2x2-referral`（20,504 条约束），2^15 就够；仍推荐 `powersOfTau28_hez_final_17.ptau`，因为以后的 `hold` 仪式（80,140 条约束，超过 2^16）可以复用同一份 phase-1。下载后先公布它的 SHA-256；有空也跑一次 `snarkjs powersoftau verify`。
3. **编译器固定**：circom2 0.2.23、circomlib 2.0.5、`--O2`（`package.json` 已固定）。

## 现状：测试用 phase-1（电路审计 C1）

- 现在 `transfer2x2-referral` 和 `hold` 的 phase-1 用的是本机生成的**测试** ptau（`build/` 里的 `local-ceremony.json` 记录了来源），只能用于测试，任何正式环境都不能用它产生的密钥。
- 主网仪式**必须**换成公开的 Hermez / PSE Powers of Tau，2^17 或更大（推荐 `powersOfTau28_hez_final_17.ptau`），并公布它的 SHA-256。
- 下载这个文件要**项目方批准**，下载前先确认来源 URL、文件名、大小和期望的 SHA-256。
- 本目录的脚本都不访问网络，不会自己下载任何东西；`--ptau=` 必须指向已经下载、核对过哈希的文件。

## 角色

- **协调人**：发起、逐轮验证、公布文件、最后封印。协调人看不到任何人的秘密，作恶最多只能拒收某人的贡献，而这会在记录里被看出来。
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
下载 ptau，计算 `shasum -a 256`，与公开来源核对后公布。

### 3. 初始化（第 0000 轮）
```
node ceremony/init.mjs --build=$B --ptau=<ptau> --ptau-sha256=<hash> --out=$C
node ceremony/verify-round.mjs --ceremony=$C --build=$B --ptau=<ptau> --round=0000
```
公布 `rounds/0000/` 和 `transcript.json`。

### 4. 参与者贡献（每人一轮，依次进行）
参与者拿到上一轮的文件夹（含 `manifest.json`）后运行：
```
node ceremony/contribute.mjs --in=<上一轮> --out=<新一轮> --name="<公开昵称>" [--extra]
```
- 脚本先核对输入文件与公布的 manifest 一致，再从系统随机源取 64 字节作为秘密。加 `--extra` 可以再手打一段随机文字混进去。秘密只在内存里，不写盘，不打印。
- 输出新一轮的两个 zkey 和 `attestation.txt`（贡献哈希）。参与者自己公开 `attestation.txt`，能签名更好。
- 最好在用完即弃的环境里跑（新虚拟机或离线电脑），跑完关机。

### 5. 协调人验证每一轮
```
node ceremony/verify-round.mjs --ceremony=$C --build=$B --ptau=<ptau> --round=0003 --prev=0002
```
脚本会从 R1CS 和 phase-1 开始验证整条链，并检查新一轮正好比上一轮多一个贡献、之前的贡献一个不少、两条链上署名一致。通过后公布这一轮。

### 5b. 提前公布信标高度
在接受最后一位贡献**之前**，选一个至少 144 块之后的比特币高度：
```
node ceremony/announce-beacon.mjs --ceremony=$C --height=<H> --current-tip=<当前高度>
```
马上公布 `transcript.json`。这样在贡献截止时，谁都不知道信标值。

### 6. 封印
区块 H 出来后（建议再等 6 个确认），用它的区块哈希封印：
```
node ceremony/beacon.mjs --ceremony=$C --build=$B --ptau=<ptau> --last=<最后一轮> --block-height=<H> --block-hash=<区块哈希>
```
输出 `final/*.zkey`、`final/*.verification_key.json`，以及每个 VK 的 SHA-256。公布 `final/` 和 `transcript.json`。

### 7. 把 VK 固定进验证器
```
node ceremony/pin.mjs --ceremony=$C --build=$B --ptau=<ptau>
```
三个参数均为必需：`--ceremony` 指向已封印的仪式目录；`--build` 指向重编译后的电路目录（含各电路的 R1CS）；
`--ptau` 指向本次仪式使用、已核对哈希的 phase-1 文件。例如：
```
node ceremony/pin.mjs --ceremony=ceremony-out --build=ceremony-out/build --ptau=/data/powersOfTau28_hez_final_17.ptau
```
脚本会先核对 R1CS 和 ptau 哈希，验证全部最终 zkey 的贡献链、信标及导出的 VK，全部通过后才安装。
它会把两个 VK 复制到 `build/<电路>/verification_key.json`，并改写 `packages/zsat-core/src/params/verification-key-files.mjs` 里的 `VERIFICATION_KEY_SHA256`。然后：
- 证明者用的 zkey 换成 `final/*.zkey`，重新打浏览器包；
- 跑 `npm run check`，按正常流程评审后合入 main。

### 8. 公开复查（任何人）
```
node ceremony/verify-all.mjs --ceremony=$C --ptau=<ptau> [--participant-hash=<你的贡献哈希>]
```
它会从源码重编译、核对 R1CS、从头验证两条链、核对信标和共识里固定的 VK 哈希。带上 `--participant-hash` 还会确认你的贡献在最终密钥里。信标区块哈希请自己在任意区块浏览器上核对。

## 文件大小与耗时（参考）

| 电路 | 约束数 | zkey 大小 | 单次贡献 |
|---|---|---|---|
| claim-owner | 214 | 约 0.1 MB | 秒级 |
| transfer2x2-referral | 20,504 | 约 15 MB | 十几秒 |
| hold（不在上线仪式内） | 80,140 | 约 53 MB | 约 1 分钟 |

普通笔记本就能参与，不需要专门的机器。

## 彩排

`bash ceremony/dry-run.sh <一次性测试 ptau> <工作目录>` 在一台机器上走完整个流程：编译、初始化、3 位模拟参与者、提前公布信标、封印。2026-10-31 在云端 4 核机器上用一次性的 2^16 测试 phase-1 跑通，用时 16 分钟。之后 `pin.mjs` 和 `verify-all.mjs` 也通过了，用最终 claim 密钥生成的证明能验过，篡改公开输入后验不过。彩排产物绝不能用在任何地方。
