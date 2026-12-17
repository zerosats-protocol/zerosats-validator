# VPS 一键部署（signet；主网路径见"主网"一节）

## Quick start in English: a node without stake

This page is in Chinese, except for this section; an English version will follow. For the full observer-node guide,
including two routes without this installer, see [`docs/OBSERVER-NODE.md`](../../docs/OBSERVER-NODE.md).

1. **Server.** Get an Ubuntu 22.04 or 24.04 server with at least 4 GB of memory (8 GB recommended) and a 20 to 40 GB
   SSD.
2. **SSH host.** On your workstation, add it to `~/.ssh/config` as an SSH host, for example `my-node`, and check
   that `ssh my-node` logs in with a key.
3. **Firewall.** Open inbound TCP 22, 80 and 8443 in the provider's firewall, if it has one.
4. **Prepare the checkout.** From a clean checkout of this repository:
   ```bash
   mkdir -p e2e1/build && cp -R e2e1/keys/signet/. e2e1/build/      # verification keys
   cd deploy/vps
   VALIDATOR_DIR="$(cd ../.. && pwd)" VALIDATOR_REF=HEAD NODE_KEY_SOURCE=random ZSAT_SSH_HOST=my-node ROLE=node ./deploy.sh
   ```

What the installer does on the server:

- Installs a verified Bitcoin Core, Node.js 22.23.5, the dependencies and the node.
- Sets up nginx with a Let's Encrypt certificate on port 8443.
- Generates every secret on the server. None is printed or sent back.

`NODE_KEY_SOURCE=random` gives the node a fresh signing key. It is needed when you have no wallet activation code.

The installed node is a full node ready to be staked. Until you stake it:

- It only replays the chain and serves the API.
- It is not listed in `/nodes`.
- Its relay wallet holds no coins.

`./deploy.sh status` prints a read-only health check. To compare its state roots with a public node, see "Comparing
with the public nodes" in `docs/OBSERVER-NODE.md`.

## 中文说明

一条命令在 Mac 上运行，把节点和网页打包上传到 VPS 并装好。分两种：官方服务器（网页 + 节点 + 热钱包）和只装节点的服务器。脚本可以重复运行：更新代码、改设置都是再跑一次。

## 你要做的（只有两步）

1. 买好 VPS（Ubuntu 22.04 或 24.04），在 Mac 的 `~/.ssh/config` 里加：
   ```
   Host my-node
     HostName <VPS 的 IP>
     User <登录用户>
     IdentityFile ~/.ssh/<你的私钥>
   ```
   确认 `ssh my-node` 能用密钥登进去。
2. 如果云服务商有自己的防火墙，在它的控制台里放行入站 22、80、443、8443。

然后运行：

```
cd deploy/vps && ./deploy.sh                # 第一次安装
VALIDATOR_REF=<提交号> ./deploy.sh          # 部署验证器的冻结提交；起始高度写在验证器代码里，节点自动启动
./deploy.sh status                          # 只读检查
```

## 装了什么

| 部分 | 说明 |
| --- | --- |
| 系统 | 2 GB swap、自动安全更新；有密钥时关闭 SSH 密码登录 |
| 防火墙 | 只放行 22、80（证书验证和跳转）、443（网页）、8443（节点 API）。bitcoind RPC 和节点进程只监听本机 |
| Bitcoin Core | 新服务器装脚本里固定的版本（`PINNED_BITCOIN_VERSION`，现在是 32.1），已装的不动，见"升级 Bitcoin Core"。下载后核对 SHA256 和至少 3 位构建者签名，任何一项不过就停；signet、修剪到 10 GB |
| Tor | 默认 `TOR_MODE=onion`：能连 onion 节点。`TOR_MODE=all`：所有连接和广播都走 Tor，不暴露服务器 IP（主网用这个）。另开一个 SSH 的 .onion 地址，Mac 装了 Tor 就能匿名登录 |
| Zerosats 节点 | 验证器 main 分支，systemd 服务 `zsat-node`，不写访问日志 |
| 节点钱包 | bitcoind 里建两个钱包：`zsat-relay`（全隐私交易的节点代付，M5 3a）和 `zsat-hot`（隐私券自动付款热钱包，M5 3b） |
| 网页 | 在 Mac 上按 signet 构建，nginx 提供；用 Let's Encrypt 的 IP 证书（6 天有效期，自动续期），失败时退回自签证书；网站带 HSTS 头（默认一天，见"设置：HSTS"） |

## 硬件最低要求（signet，2026-11-10 在 my-node 实测）

数字来自 my-node（3 核 Xeon E5-2698 v4 2.2 GHz、4.4 GB 内存、42 GB 硬盘，Ubuntu 24.04），高度约 330190。"建议"一栏是按实测加余量得出的判断，不是测出来的上限。

| 项目 | 实测 | 最低 | 建议 |
| --- | --- | --- | --- |
| 内存 | `zsat-node` 重放峰值约 1.55 GB，稳定后约 0.7 GB；bitcoind 峰值约 2.1 GB；整机已用约 1.6 GB | 4 GB，而且是紧的 | 8 GB |
| CPU | 3 核，重放时单核满载约 2 分钟 | 2 核 | 4 核 |
| 硬盘 | 已用 14 GB（bitcoind 数据约 8.9 GB，修剪到 10 GB；节点代码约 0.5 GB；节点状态目录几十 KB） | 20 GB SSD | 40 GB SSD |
| 网络 | 80、443、8443 对外可达 | 固定公网 IP | 固定公网 IP |

- 内存是最先会不够的资源。节点每次启动都要从起始高度重放全部区块，重放占用的内存和时间会随链变长而增长。2026-11-09 实测：堆上限默认约 750 MB 时，高度 330033 还能重放完，约 330060 起就内存不足崩溃；之后把 `zsat-node` 的堆上限调到 1600 MB、`MemoryMax` 调到 2400M 才稳定。重放峰值还在继续涨（约 1.1 GB 到约 1.55 GB）。
- 每次重启或部署都会触发一次重放，约 2 到 7 分钟，期间节点 API 返回 502 或高度为空。
- 要根治，需要验证器把算好的状态定期存到本机硬盘（增量状态），重启时从快照往后重放。这个功能还没有做，在做好之前请按"建议"一栏配内存。
- my-node 上实测没有 swap（`free` 显示 0），尽管上表"系统"一行写的是 2 GB swap。原因：它是容器型 VPS，系统不允许开 swap，安装日志里是 `swap not allowed here (container VPS)`。内存紧的机器不要指望 swap。

## 只装节点（第二台、第三台服务器）

只装 bitcoind、Zerosats 节点、节点代付钱包和节点 API 的 HTTPS（8443 端口），不装网页和热钱包。

- 从 Mac 部署：在 `~/.ssh/config` 加一个新主机（比如 `my-node2`），然后
  ```
  ZSAT_SSH_HOST=my-node2 ROLE=node ./deploy.sh
  ```
- 给没有这台 Mac 的运营者：`./deploy.sh bundle` 在 `out/` 生成 `zsat-node-signet-<提交号>.tgz` 和它的 sha256。对方在自己的服务器上一条命令：
  ```
  tar -xzf zsat-node-signet-<提交号>.tgz && sudo PUBLIC_IP=<服务器IP> bash zsat-bundle/deploy/install.sh zsat-bundle
  ```
- 节点收款地址：默认在节点钱包里生成；运营者可以用 `NODE_PAYOUT_ADDRESS=<自己的地址>` 指定，隐私券结算付到这里。
- 防火墙放行 22、80、8443。
- Tor：只装节点的服务器默认不用（节点接口本来就公开服务器 IP）；想让 bitcoind 的连接和广播都走 Tor，加 `TOR_MODE=all`。官方服务器默认 `TOR_MODE=onion`。
- 节点地址：节点会把 `public_api_url`（例如 `https://<IP>:8443`）写进每天的摘要，钱包从链上找到它。浏览器只认可信证书，所以必须拿到 Let's Encrypt 证书：默认用 IP 证书；有域名就加 `DOMAIN=<域名>`（域名先解析到服务器 IP）。证书申请失败时脚本不会公布地址，并在结尾提示。
- 让网页也用新节点：重新部署官方服务器，加上 `NODE_URLS="https://<新节点IP>:8443"`（多个用逗号隔开）。网页要求三分之二节点一致才信任，所以 1 到 3 个节点都能用。
- 成为“有效节点”（质押 1,000 ZSAT、参与分成）是在钱包里做的，服务器脚本不碰任何 ZSAT 密钥。

## 主网

`NETWORK=mainnet` 走主网路径。现在运行会被拒绝，因为发布时才有的几个值还是空的（见下）。不写 `NETWORK` 就是 signet，生成的文件和以前逐字节一致。

```
NETWORK=mainnet ZSAT_SSH_HOST=<主网服务器> ROLE=node VALIDATOR_REF=<冻结的提交号> ./deploy.sh
```

和 signet 的不同（都写在 `server/render-config.sh`）：

| 项目 | signet | 主网 |
| --- | --- | --- |
| 目标主机 | 默认 `my-node` | 必须写 `ZSAT_SSH_HOST` |
| Bitcoin Core | 新服务器装固定版本，可以用 `BITCOIN_VERSION` 换成别的 | 新服务器只装固定版本，并核对固定的 sha256；已装的别的版本保留，只提示 |
| 区块数据 | 修剪到 10 GB | 不修剪：节点每次启动都从起始高度重放全部区块 |
| 估不出费率时 | 按 2 sat/vB 发 | 不发，报错（不设 `fallbackfee`） |
| 来源索引 `ORIGIN_INDEX` | 默认 `off`（内存） | 必须 `on`（硬盘） |
| 中继 `RELAY` | 默认 `on` | 必须 `off` |
| 热钱包脚本和配置不一致 | 结尾提示 | 停止安装 |

安装会在这些情况下停下：服务器已经装过另一个网络；验证器没有填好的 `config.mainnet.json`；密钥不是主网固定的那几把；Bitcoin Core 的 sha256 还没填（`PINNED_BITCOIN_SHA256`）；bitcoind 连的不是主网。密钥、配置文件和全部启动参数（地址、起始高度、锚点公钥、参数文档的哈希）在 Mac 上连接服务器之前就检查，用的是节点自己的启动检查。

中继关闭时，`zsat-relay` 钱包只付本节点 DIGEST 的手续费，仍然要有至少 2 个已确认的 UTXO。

## 主网演练

`NETWORK=rehearsal` 在比特币 **signet** 上跑主网的规则：bitcoind 和 signet 服务器的完全一样（`signet=1`、端口 38332、`bitcoind-signet`），节点的设置和主网一样（来源索引在硬盘上、中继关闭、配置里必须有热钱包脚本、只带固定的密钥）。

```
NETWORK=rehearsal ZSAT_SSH_HOST=<演练服务器> ROLE=node VALIDATOR_REF=<演练的提交号> ./deploy.sh
```

- 演练要用单独的、新装系统的服务器。装过 signet 或主网的服务器会被拒绝。
- 起始高度还没填，现在运行会在连接服务器之前停下（`genesisParameterHash`）。地址和锚点公钥已填。
- 第一台（`ROLE=official`）的锚点节点要用已经生成好的激活码：`NODE_KEY_FILE=<服务器上的路径>`，和平常一样。
- 第一段不装券热钱包，私钥也不要放上服务器，见下一节。
- 演练有自己的一套证明密钥，文件在 `e2e1/build/rehearsal/<电路>/`，文件名带 `rehearsal-only`。**这套密钥由项目方单方生成，项目方有能力在演练网上伪造证明；演练代币没有价值。** 主网拒绝这套密钥。节点要用的两个验证密钥在 `e2e1/keys/rehearsal/`，部署前先复制：`mkdir -p e2e1/build/rehearsal && cp -R e2e1/keys/rehearsal/. e2e1/build/rehearsal/`。说明见 [`docs/REHEARSAL-NODE.md`](../../docs/REHEARSAL-NODE.md)。
- 激活码以 `pzsnodesecret1` 开头；signet 和主网的激活码不能用。
- Bitcoin Core 默认和主网装同一个固定版本；演练可以用 `BITCOIN_VERSION=<版本号>` 换成别的，主网不行。
- `ROLE=official` 还需要支持 `rehearsal` 的网站版本。

### 券热钱包：第二段开放前才装（主网和演练）

第一段没有人领券的钱，安装脚本不建 `zsat-hot`，也不写 `ZSAT_PAYOUT_BITCOIND_WALLET`。代码里一填上第二段的开放高度（`launch-phase.mjs`），安装脚本就要求第一台（`ROLE=official`）有这个钱包、脚本和配置一致、而且能花；缺一样就停。已经装过的服务器在重启任何服务之前就查，所以停下时旧节点照常运行。signet 不受影响。

**所以升级到带开放高度的版本之前**，在第一台上恢复备份的热钱包：
```
cli() { sudo -u bitcoind bitcoin-cli -datadir=/var/lib/bitcoind-<网络> -conf=/var/lib/bitcoind-<网络>/bitcoin.conf "$@"; }    # 演练的 <网络> 是 signet
cli listwalletdir | jq .wallets                 # 不应有 zsat-hot
sudo install -o bitcoind -g bitcoind -m 600 <热钱包备份>.wallet.dat /var/lib/bitcoind-<网络>/hot.restore
cli restorewallet zsat-hot /var/lib/bitcoind-<网络>/hot.restore true
sudo rm /var/lib/bitcoind-<网络>/hot.restore <热钱包备份>.wallet.dat
echo <配置里的 voucher_hot_payout_address> | sudo tee /etc/zsat/voucher-hot.address
cli -rpcwallet=zsat-hot getaddressinfo "$(cat /etc/zsat/voucher-hot.address)" | jq .ismine    # 必须是 true
```
不是 `true` 就是拿错了备份。脚本和配置不一致时安装也会停。两种情况都先把错的钱包卸载、移走，再从头做一遍：
```
cli unloadwallet zsat-hot
sudo mv /var/lib/bitcoind-<网络>/<链目录>/wallets/zsat-hot /var/lib/bitcoind-<网络>/zsat-hot.wrong-1    # 再错一次就用 wrong-2，目录名不能重复
```
演练的 `<链目录>` 是 `signet`；主网没有这一层，钱包在 `/var/lib/bitcoind-mainnet/wallets/zsat-hot`。

没恢复就升级，安装脚本会停下并提示恢复备份，它不会自己建一个。第二台（`ROLE=node`）不需要热钱包，但**也要在开放高度之前升到同一版本**，否则两台对第二段交易的判断不同。

节点启动后会自己核对 bitcoind 的链名和创世区块，和 `ZSAT_NETWORK` 不符就退出（`BITCOIN_CHAIN_MISMATCH`，`sudo zsat-status` 会显示）。

## 升级 Bitcoin Core

**升级 bitcoind 是单独的一次操作，不随网站或节点的部署发生。** 安装脚本不去网上找最新版：

- 新服务器装脚本里固定的版本。
- 服务器上已经有 bitcoind 时保留它，哪怕版本和固定的不同。输出里会提示，不升也不降。
- 只有这一次运行写了 `BITCOIN_VERSION=<版本号>` 才换。它不会存进 `deploy.conf`；旧安装脚本存下的值不起作用。
- 主网只接受固定的版本。换版本要先改脚本里的 `PINNED_BITCOIN_VERSION` 和主网的 `PINNED_BITCOIN_SHA256`，再带着同一个 `BITCOIN_VERSION` 部署。

步骤（一台做完、核对好，再做下一台）：

1. 读新版本的发布说明，确认下载页上已经有安装包。只列出目录、没有文件时下载会失败，服务器上什么都不换。
2. 用**线上正在跑的那个验证器提交**重新部署，加上 `BITCOIN_VERSION=<版本号>`。这样只有 bitcoind 变了。这一步只换程序文件，正在运行的 bitcoind 还是旧的；安装输出里两个版本都会写出来，重跑安装也一样，直到重启；只有 bitcoind 的配置也变了，或者它本来没在运行，才会当场启动新版。
3. 部署完、节点重放结束后，在服务器上换过去。节点会跟着重启，并再重放一次：
   ```
   sudo systemctl restart bitcoind-signet        # 主网是 bitcoind-mainnet
   ```
4. 核对 `sudo zsat-status`：节点高度追上，状态根和另一台相同。`sudo -u bitcoind bitcoin-cli … getnetworkinfo` 的 `subversion` 是正在运行的版本。

换回旧版用同样的办法，写旧的版本号；先看发布说明里有没有说数据格式不能退回。

## 手工加在 node.env 里的设置

`/etc/zsat/node.env` 每次安装都会重写。安装脚本自己管理的设置以脚本为准；其他 `ZSAT_` 开头的行（比如 DIGEST 费率上限、中继限额）会保留，并在安装输出里列出名字。注释和其他行不保留。

## 秘密

RPC 密码、代付载体种子、两个钱包的私钥都在服务器上生成，不打印、不回传、不进仓库。新节点的签名私钥默认来自钱包的激活码（见下一节），只有显式写 `NODE_KEY_SOURCE=random` 才在服务器上随机生成。服务器上的位置：`/etc/zsat/bitcoind-rpc.credentials`、`/var/lib/zsat/relay-carrier.key`、`/var/lib/zsat/node-sign.key`、bitcoind 钱包目录。

节点每天自动发 DIGEST（验证器带 `node-sign-key.mjs` 的版本才有）：安装结尾打印 `nodeSignPk`，质押（STAKE）时用这个公钥登记节点；DIGEST 手续费从代付钱包（zsat-relay）出，所以代付钱包要先打入 signet 币，**而且至少分成 2 笔**（至少 2 个已确认的 UTXO，只有 1 个时 DIGEST 发不出去）。用 `ZSAT_NODE_STAKE_TXID` 列了 N 笔质押时，每笔都要自己的 DIGEST，同一个区块里可能一起发，所以至少要 2N 个已确认的 UTXO。`sudo zsat-status` 会显示已确认的 UTXO 个数。代付钱包是 bitcoind 的 descriptor 钱包，不加密；signet 常常估不出手续费，所以 bitcoind 设置了 `fallbackfee`（2 sat/vB）。

## 安装中途失败

重跑安装时，旧节点一直运行到新版本下载、构建、检查全部做完才停，停机只剩替换文件和启动。停之前失败的（下载中断、证明密钥不对、起始高度未定、激活码不对、热钱包或来源索引缺失、硬盘不够、构建内存不够），修好原因重跑即可，节点没有受影响。**bitcoind 那一步是例外**，见表的第一行。

- **内存不够时不硬来。** 构建和旧节点、bitcoind 同时运行，所以已装过节点的服务器要有至少 1024 MB 可用内存（`free -m` 的 available，交换不算），不够就在动任何东西之前报错退出。这时二选一：腾出内存；或者加 `STOP_NODE_FIRST=1` 重跑，先停节点再构建，停机时间多出下载和构建那几分钟。这个参数只对这一次有效。
- 先停节点再构建时，如果在替换文件之前失败，安装会把旧节点重新启动，并打印 `nothing was installed; the Zerosats node runs the old version again`。
- 构建最多用 768 MB 内存，超过就由系统结束构建，不动节点和 bitcoind。依据是 2026-12-13 在 Mac 上实测：`npm ci` 峰值约 270 MB（从本地缓存安装），pip 约 43 MB（本地安装包）。没有在 Linux 服务器上量过，也没有包含联网下载时的开销。
- **容器型 VPS（安装日志里有 `swap not allowed here`，比如 my-node）上，这个 768 MB 的上限可能不生效**：上限靠 systemd 的 `MemoryMax`，要宿主机把内存控制交给容器才有用。没有验证过。那样的机器上真正的保护只有开头的"至少 1024 MB 可用"检查；内存紧就用 `STOP_NODE_FIRST=1`。
- 内存配置：演练和主网服务器不要低于 4 GB，建议 8 GB（见"硬件最低要求"）。2 GB 的机器只能用 `STOP_NODE_FIRST=1`，而且节点重放峰值约 1.55 GB，本身就会大量用交换。
- 已经装过节点的服务器，如果新版本的起始高度还没定，安装会在停节点之前报错退出，旧节点继续运行。新服务器照旧装完，并提示节点未启动。
- 停之前不能全部查到：新版本能否读旧的状态文件、证明密钥能否载入，要启动才知道，见表里"没有回答"一行。
- 安装被强行杀掉或断电时留下的 `/opt/zsat-build.*`，下次安装会清掉。
- 网络不稳时，先 `ssh` 登录，在 `tmux` 里运行安装命令，断线不会打断它。
- 以后更换 Node.js 的固定版本时要注意：`/usr/local/bin/node` 在构建之前就换成新版，旧节点若在构建期间崩溃重启，会拒绝在新版上启动，要等安装完成。

停节点之后还可能失败的步骤。节点停着退出时，最后一行是红色的 `STOP: the Zerosats node is stopped and was not started again`。

| 步骤 | 为什么会失败 | 失败后节点的状态 | 怎样恢复 |
|---|---|---|---|
| 重启 bitcoind（在停节点之前；只在 bitcoind 的配置变了或它没在运行时发生，换版本本身不会重启它） | 配置或数据损坏、硬盘满、启动超过 3 分钟 | systemd 会让节点跟着 bitcoind 停；程序还是旧的 | 看 `sudo tail /var/lib/bitcoind-<网络>/…/debug.log` 修好，重跑安装 |
| 停节点 | 节点 90 秒内没有退出时 systemd 会强行结束它；systemd 本身不响应时命令报错 | 安装会再启动旧节点；启动不了才是停着。程序还是旧的 | `sudo systemctl stop zsat-node` 能成功后重跑 |
| 替换程序文件 | 硬盘出错；这时 SSH 断开或按了 Ctrl-C | 停着，程序可能新旧混杂 | **不要手工启动节点**，重跑同一条安装命令 |
| 以节点身份检查程序能否载入 | 文件权限或 Python 环境不对（构建时已检查过一遍） | 停着，程序是新的 | 重跑；仍失败就用 `VALIDATOR_REF=<上一个提交>` 装回旧版 |
| 准备 `/var/lib/zsat`、写节点设置 | 硬盘满、目录属主或权限被改 | 停着，程序是新的 | 腾出空间或改回 `zsat` 700，重跑 |
| 换节点签名密钥（只在 `NODE_KEY_REPLACE=1`） | 写入失败 | 停着，旧密钥会放回原处；放不回时会打印它在哪里 | 确认 `node-sign.key` 在，不带 `NODE_KEY_REPLACE` 重跑 |
| 第一次生成或导入节点签名密钥（这台服务器以前没有密钥） | 写入失败 | 停着，没有密钥 | 修好硬盘或权限，带着激活码重跑；`node-sign.key` 已经在就直接重跑 |
| 读起始高度（停之前已查过一遍） | 程序文件损坏 | 停着，并且取消了开机自动启动 | 重跑；成功后会重新设为开机启动 |
| 启动后 120 秒内 `/status` 没有回答 | 还在重放区块；或新版本拒绝启动 | systemd 在反复启动 | `sudo journalctl -u zsat-node -n 50`。在重放就等；拒绝启动就按提示改，改不了装回旧版 |
| 证书办好后第二次重启节点（只在公开地址变了时） | systemd 报错 | 停着，红字照样打印 | `sudo systemctl restart zsat-node`，再重跑 |
| 网站文件、nginx 配置、证书工具（节点已启动之后） | `nginx -t` 不过、certbot 装不上、硬盘满 | **在运行**；nginx 用的还是旧配置 | 修好重跑 |

证书申请本身失败不会让安装退出，只会在结尾提示。

## 节点签名密钥：从钱包导入（M6）

质押绑定的是节点签名密钥的公钥 `nodeSignPk`，密钥文件在 `/var/lib/zsat/node-sign.key`。新节点的密钥从钱包派生：在质押页面导出"节点 #i"的激活码（一行 `tzsnodesecret1…`，约 80 个字符，默认下载成 `ZSAT-NODE-SECRET-signet-<i>.txt`），安装时交给 `install.sh`，两种方式任选：

- 交互粘贴：直接运行 `./deploy.sh`，安装开头会在终端里提示粘贴（输入不显示，输错可以重试 5 次）。
- 文件：先 `scp ZSAT-NODE-SECRET-signet-<i>.txt <ssh 主机>:`，再 `NODE_KEY_FILE=/home/<用户>/ZSAT-NODE-SECRET-signet-<i>.txt ./deploy.sh`。文件必须是普通文件、权限 600，导入成功后脚本会删除它并确认已删掉（删不掉会打印醒目的 WARNING，要手动删）。写相对路径也可以，按服务器上的登录目录解析。

激活码不能放在环境变量或命令行参数里（会进日志和 shell 历史）。没有激活码、也不在终端里运行时，安装在开头就停下，什么都不改。想用服务器随机生成的密钥，显式写 `NODE_KEY_SOURCE=random`；这样的密钥只在这台服务器上，必须按下面的方法备份。

安装结束会打印"节点 #i，公钥指纹 xxxxxxxx…xxxxxxxx"，和质押页面上的指纹核对一致再质押。钱包派生的密钥随时可以在质押页面重新导出，服务器坏了重装时再导入一次即可，不需要备份密钥文件。`/etc/zsat/node-key.meta` 记录密钥来源（钱包派生 #i / 随机 / 来源未知），`sudo zsat-status` 会显示。

**已有的节点不受影响**：`node-sign.key` 已存在时，安装不读激活码、不写任何文件（包括 meta），照旧使用这把密钥。要换成别的密钥，用 `NODE_KEY_REPLACE=1` 加上新的激活码（或 `NODE_KEY_SOURCE=random`），旧文件会改名为 `node-sign.key.replaced-<UTC 时间>` 保留下来，用它的那笔质押还要靠它解除。

## 节点签名密钥：备份和恢复（随机生成或来源未知的密钥）

服务器生成的密钥（包括两台现有 signet 节点的密钥）**丢了这个文件，这笔质押就永远无法解除。** 安装结束和 `sudo zsat-status` 都会打印 `nodeSignPk`。

查看公钥：
```
ssh my-node 'cd /opt/zsat/e2e1 && sudo -u zsat node node-api/node-sign-key.mjs pubkey --in /var/lib/zsat/node-sign.key'
```

解除质押（UNSTAKE）的签名在服务器上生成，只输出签名，再粘贴到钱包的解除质押页面：
```
ssh my-node 'cd /opt/zsat/e2e1 && sudo -u zsat node node-api/node-sign-key.mjs unstake --in /var/lib/zsat/node-sign.key --stake-txid <质押交易的 txid>'
```

**备份**（在 Mac 上运行；装完、质押之前就做一次。这是私钥，只存在离线的加密盘上，不要放进云盘或仓库）：
```
umask 077
ssh my-node 'sudo cat /var/lib/zsat/node-sign.key' > ~/zsat-node-sign.key.backup
ssh my-node 'cd /opt/zsat/e2e1 && sudo -u zsat node node-api/node-sign-key.mjs pubkey --in /var/lib/zsat/node-sign.key'   # 记下公钥
```
把 `~/zsat-node-sign.key.backup` 移到加密盘，然后删掉 Mac 上的这份。

代付载体的种子和序号也一起备份（节点第一次启动新版本时会把旧格式的 key 文件自动改写成 v2，所以要在那之后备份）：
```
ssh my-node 'sudo tar -C /var/lib/zsat -cf - relay-carrier.key relay-carrier-index.json' > ~/zsat-relay-carrier.backup.tar
```
密钥文件和序号文件必须在同一次备份里。恢复时序号只能往大的方向走：恢复完先看一下序号文件里的 `next_index`，手工加 1000 的余量再启动节点（写回去的值必须比备份时大，否则会重复使用旧的载体密钥）。同一时间只能有一个节点进程用这两个文件，旧版和新版节点不能同时运行，所以升级一律先停再启（`install.sh` 已经这样做）。恢复时在第 2 步一起放回：`scp` 上传后执行 `sudo tar -C /var/lib/zsat -xf ~/zsat-relay-carrier.backup.tar && sudo chown zsat:zsat /var/lib/zsat/relay-carrier* && sudo chmod 600 /var/lib/zsat/relay-carrier*`，再重启节点。DIGEST 状态文件不用备份，丢了只会重发一次。

**重装系统后恢复**（顺序很重要）：
1. 跑一次 `NODE_KEY_SOURCE=random ./deploy.sh`。安装会先生成一把新的临时密钥，这把临时密钥没有绑定任何质押，下一步会被覆盖。（钱包派生的密钥不用这一节：重装时用激活码再导入一次。）
2. 把备份放回原路径，属主 zsat，权限 600，然后重启节点：
   ```
   scp ~/zsat-node-sign.key.backup my-node:node-sign.key.restore
   ssh my-node 'sudo install -o zsat -g zsat -m 600 ~/node-sign.key.restore /var/lib/zsat/node-sign.key && shred -u ~/node-sign.key.restore && sudo systemctl restart zsat-node'
   ```
3. 运行 `./deploy.sh status`，确认打印的 `nodeSignPk` 和备份时记下的公钥一致。

## 设置：HSTS（只对网站）

官方服务器的网站（443 端口）带 `Strict-Transport-Security: max-age=86400` 响应头。浏览器收到后，一天之内对这个主机名只走 HTTPS。

| 设置 | 说明 |
| --- | --- |
| `HSTS_MAX_AGE=<秒>` | 默认 86400（一天）。设为 `0` 或空值（`HSTS_MAX_AGE=`）就不发这个头 |

- 不加 `includeSubDomains`，也不加 `preload`。
- 设置的写法：
  - 和其他设置一样，写进服务器的 `/etc/zsat/deploy.conf`。
  - 改值就是再部署一次：`HSTS_MAX_AGE=<秒> ./deploy.sh`。
  - 没写这个变量的部署沿用上次的值。
- 只加在网站的 443 server 块：
  - 节点接口（8443）不发。浏览器按主机名记 HSTS，不分端口，所以 443 上发过一次，就已经覆盖同一主机名的 8443。
  - 80 端口的跳转和 Let's Encrypt 验证路径也不发。在 http 上发 HSTS，浏览器会忽略。
- 只装节点的服务器（`ROLE=node`）没有网站，不发这个头。
- 浏览器在两种情况下忽略这个头：主机名是 IP 地址；证书有错误，比如退回了自签证书。所以它只在有域名、有可信证书时生效。
- 风险：发过 HSTS 以后，如果证书失效，或者退回了自签证书，浏览器在有效期内不让用户点"继续访问"。所以有效期先设一天。

## 已知限制

- 网页必须走 HTTPS：钱包派生密钥用的浏览器加密接口在纯 http 的 IP 地址上不能用。
- 热钱包地址：`config.signet.json` 里现在的 `voucher_hot_payout_script` 不是这台服务器生成的。脚本结束时会打印服务器热钱包的脚本，内测铸造开始前要把配置换成它，否则从这台服务器发出的结算不算数。
- 节点代付只在验证器合并 M5 3a 之后启用（脚本自动识别）。自动结算（3b）还没写，环境变量名 `ZSAT_PAYOUT_BITCOIND_WALLET` 是给 3b 预留的。
- 节点重启后从起始块重放（节点 v0.1 不持久化），内测期间可以接受。
- 主网必须装在新装的系统上，不能从 signet 服务器转过去；主网路径还没有在真的服务器上跑过。

## 文件

- `deploy.sh`：在 Mac 上运行（打包、构建网页、上传、远程安装；`bundle` 生成只装节点的安装包）
- `server/install.sh`：在服务器上以 root 运行，可重复执行
- `server/render-config.sh`：各网络的参数和检查，以及生成的 bitcoin.conf、node.env、systemd 服务文件
- `server/status.sh`：只读检查，安装后也可以用 `sudo zsat-status`
