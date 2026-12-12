# 内测 VPS 一键部署（signet）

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
| Bitcoin Core | 自动取最新版，核对 SHA256 和至少 3 位构建者签名，任何一项不过就停；signet、修剪到 10 GB |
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
- my-node 上实测没有 swap（`free` 显示 0），尽管上表"系统"一行写的是 2 GB swap。内存紧的机器不要指望 swap。这一条尚未查明原因。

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

## 秘密

RPC 密码、代付载体种子、两个钱包的私钥都在服务器上生成，不打印、不回传、不进仓库。新节点的签名私钥默认来自钱包的激活码（见下一节），只有显式写 `NODE_KEY_SOURCE=random` 才在服务器上随机生成。服务器上的位置：`/etc/zsat/bitcoind-rpc.credentials`、`/var/lib/zsat/relay-carrier.key`、`/var/lib/zsat/node-sign.key`、bitcoind 钱包目录。

节点每天自动发 DIGEST（验证器带 `node-sign-key.mjs` 的版本才有）：安装结尾打印 `nodeSignPk`，质押（STAKE）时用这个公钥登记节点；DIGEST 手续费从代付钱包（zsat-relay）出，所以代付钱包要先打入 signet 币，**而且至少分成 2 笔**（至少 2 个已确认的 UTXO，只有 1 个时 DIGEST 发不出去）。用 `ZSAT_NODE_STAKE_TXID` 列了 N 笔质押时，每笔都要自己的 DIGEST，同一个区块里可能一起发，所以至少要 2N 个已确认的 UTXO。`sudo zsat-status` 会显示已确认的 UTXO 个数。代付钱包是 bitcoind 的 descriptor 钱包，不加密；signet 常常估不出手续费，所以 bitcoind 设置了 `fallbackfee`（2 sat/vB）。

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
- 只支持 signet。上主网前重装系统，另写主网版本。

## 文件

- `deploy.sh`：在 Mac 上运行（打包、构建网页、上传、远程安装；`bundle` 生成只装节点的安装包）
- `server/install.sh`：在服务器上以 root 运行，可重复执行
- `server/status.sh`：只读检查，安装后也可以用 `sudo zsat-status`
