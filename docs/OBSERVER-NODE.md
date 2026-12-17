# Running an observer node on signet

An **observer node** is a Zerosats node that holds no stake. It reads every Bitcoin signet block from its own Bitcoin
Core node and replays the Zerosats rules from the start height. That includes verifying every Groth16 proof. It then
serves the resulting state on a read-only HTTP API.

You need no ZSAT, no keys and no permission from anyone. Because every node computes its state root from the Bitcoin
chain alone, an observer node lets you check the public nodes yourself. Your node's state root at a given height must
be byte-identical to theirs.

An observer node does not relay transactions, sign DIGESTs, appear in the `/nodes` list or earn fees. To become a
*valid node*, you also stake. That is a separate step, covered at the end.

For the rehearsal of the mainnet launch, see [`REHEARSAL-NODE.md`](REHEARSAL-NODE.md) instead.

There are three ways to run one:

- **A. From a checkout, on Linux or macOS.** The shortest route. Good for a one-off check.
- **B. On an Ubuntu server with systemd.** A long-running node, using `deploy/signet`.
- **C. The one-command installer.** `deploy/vps` sets up a full node that is ready to be staked later.

## Requirements

- **Bitcoin Core** (`bitcoind`), fully synced on signet, on the same machine. Pruning is fine, but it must keep every
  block from height 330980 onward (see "Pruning" in [`deploy/signet/BITCOIND.md`](../deploy/signet/BITCOIND.md)).
- **Node.js 22.23.5 exactly.** The node refuses to start on any other release. Get it from <https://nodejs.org/dist/v22.23.5/>,
  or use a version manager such as `nvm install 22.23.5`.
- **Python 3 with `venv`**, for the block extractor. On Debian and Ubuntu, `apt install python3-venv`.
- **git, curl.**
- **Memory**: at least 4 GB, 8 GB recommended. Each start replays all blocks from the start height. In December 2026
  the replay peaked at about 1.55 GB for the node process, and that grows with the chain. Bitcoin Core needs its own
  memory on top.
- **Disk**: about 20 GB, mostly Bitcoin Core with `prune=10000`.

The node keeps no ledger on disk. Every restart replays from height 330980, which takes a few minutes, and during
that time the API answers `NODE_SYNCING`.

## A. From a checkout (Linux or macOS)

### 1. Bitcoin Core

Install a verified Bitcoin Core release (step 1 of [`deploy/signet/BITCOIND.md`](../deploy/signet/BITCOIND.md)). Run
it on signet with RPC on this machine only, for example with this `bitcoin.conf` in its data directory:

```
signet=1
server=1
prune=10000
[signet]
rpcbind=127.0.0.1
rpcallowip=127.0.0.1
rpcport=38332
```

Wait until `bitcoin-cli -signet getblockchaininfo` shows `"initialblockdownload": false`. Without an `rpcauth` line,
Bitcoin Core writes a cookie file, `signet/.cookie`, in its data directory. The Zerosats node can read that file
directly.

### 2. Code, dependencies and verification keys

```bash
git clone https://github.com/zerosats-protocol/zerosats-validator.git
cd zerosats-validator
node --version                                    # must print v22.23.5
npm ci --omit=dev
python3 -m venv .venv
.venv/bin/python -m pip install -r e2e1/requirements.txt
mkdir -p e2e1/build && cp -R e2e1/keys/signet/. e2e1/build/
shasum -a 256 e2e1/build/*/verification_key.json  # compare with the table in README.md ("Circuit keys")
```

- **Why a venv.** Recent Debian and Ubuntu releases refuse `pip install` into the system Python (PEP 668,
  "externally-managed-environment"). The venv avoids that, and it needs no root.
- **The three `verification_key.json` files are all the node needs.** The node checks each one against the hash pinned
  in the consensus code and refuses to start on a mismatch.
- **What a node does not need.** The proving keys (`.zkey`) and witness `.wasm` files are only for wallets and tests.

### 3. Start the node

Put the venv first on `PATH`, so the node's `python3` is the one with `embit`. Then start the node from `e2e1/`:

```bash
cd e2e1
env PATH="$PWD/../.venv/bin:$PATH" \
  ZSAT_NETWORK=signet \
  ZSAT_CONFIG="$PWD/config.signet.json" \
  ZSAT_API_HOST=127.0.0.1 ZSAT_API_PORT=8080 \
  ZSAT_BITCOIND_RPC_URL=http://127.0.0.1:38332 \
  ZSAT_BITCOIND_CREDENTIALS=<Bitcoin Core data directory>/signet/.cookie \
  ZSAT_POLL_SECONDS=15 \
  ZSAT_RELAY_ENABLED=false \
  ZSAT_PRESIGN_FORWARDING=off \
  node node-api/main.mjs
```

What the settings do:

- **`ZSAT_RELAY_ENABLED=false`**: no relay and no hot wallet.
- **No `ZSAT_NODE_SIGN_KEY_FILE`**: the node holds no signing key and sends no DIGEST.
- **`ZSAT_PRESIGN_FORWARDING=off`**: the node does not pass listing presignatures on to other nodes.

Together these make the node read-only, so it never sends a Bitcoin transaction. The full list of settings is in
[`deploy/signet/node.env.example`](../deploy/signet/node.env.example) and in the
[node API README](../e2e1/node-api/README.md#running-a-node).

Bitcoin Core's default signet data directory:

- **Linux**: `~/.bitcoin`, so the cookie file is `~/.bitcoin/signet/.cookie`.
- **macOS**: `~/Library/Application Support/Bitcoin`.

When `curl -s http://127.0.0.1:8080/status` stops showing `"syncing": true`, the replay has finished. Then compare
your node with the public nodes, as described below.

If the node stops with an out-of-memory error during replay, give it a larger heap:
`NODE_OPTIONS=--max-old-space-size=1600` or more.

## B. Ubuntu server with systemd

1. **Stage 1:** Bitcoin Core as the service `bitcoind-signet`. See [`deploy/signet/BITCOIND.md`](../deploy/signet/BITCOIND.md).
2. **Node.js 22.23.5 at `/usr/bin/node`.** The unit runs `/usr/bin/node`. If you installed Node elsewhere, override
   `ExecStart` in step 5.
3. **In the checkout, prepare the code as in step A.2,** but leave out the venv. `setup.sh` copies the whole checkout,
   including `node_modules` and `e2e1/build`, to `/opt/zsat`. Then create the venv outside that directory, because
   `setup.sh` replaces `/opt/zsat` each time it runs:
   ```bash
   python3 -m venv /opt/zsat-venv
   /opt/zsat-venv/bin/python -m pip install -r e2e1/requirements.txt
   ```
4. **Stage 2:**
   ```bash
   sudo ALLOW_IPS="127.0.0.1" ./deploy/signet/setup.sh
   ```
   - `ALLOW_IPS` lists the addresses that may reach the node API through `ufw`. Use `127.0.0.1` to keep it private.
   - The installed `/etc/zsat/node.env` already has `ZSAT_RELAY_ENABLED=false` and no signing key.
   - Add `ZSAT_PRESIGN_FORWARDING=off` to `/etc/zsat/node.env`.
5. **Tell the service where the venv is, and give it enough memory,** with a systemd drop-in:
   ```bash
   sudo systemctl edit zsat-node
   ```
   ```
   [Service]
   Environment=PATH=/opt/zsat-venv/bin:/usr/local/bin:/usr/bin:/bin
   Environment=NODE_OPTIONS=--max-old-space-size=1600
   MemoryMax=2400M
   ```
   - The shipped unit sets `MemoryMax=1500M`. That is below the replay peak seen in December 2026 (about 1.55 GB), so
     without this drop-in the replay can be killed. The values above are the ones the one-command installer uses.
   - If `node` is not at `/usr/bin/node`, also add `ExecStart=` followed by `ExecStart=<path to node> node-api/main.mjs`.

   Then run `sudo systemctl restart zsat-node`.
6. **Check:** `sudo deploy/signet/diagnose.sh` and `journalctl -u zsat-node -f`.

## C. The one-command installer

[`deploy/vps`](../deploy/vps/README.md) installs Bitcoin Core (verified), Node.js, the dependencies, the node, a TLS
reverse proxy on port 8443 and a firewall, from one command run on your workstation:

```bash
cd deploy/vps
NODE_KEY_SOURCE=random ZSAT_SSH_HOST=<ssh host> ROLE=node ./deploy.sh
```

What this sets up:

- **A full node, not a strict observer.** The node gets a relay wallet and a random node signing key.
- **No stake, so no role.** It is not listed in `/nodes`, it sends no DIGEST, and its relay has no coins until you fund
  it. Until then it only replays and serves the API.
- **`NODE_KEY_SOURCE=random` is needed** when you have no wallet activation code. Without it, a non-interactive install
  stops at the start.
- **The rest of `deploy/vps/README.md` is still in Chinese.** Its English quick start covers this case.

## Comparing with the public nodes

Every node answers `GET /digests/<height>` with:

- `localRoot`: its own state root after that block.
- `digests`: the DIGESTs that valid nodes signed for that height. Each one carries the signing node's state root and
  whether it matches.

`GET /explorer/block/<height>` also includes `stateRoot`. Compare your node with a public node at several heights.
Pick heights below your node's tip, and wait for six or more confirmations so a reorg does not change them:

```bash
MINE=http://127.0.0.1:8080
PUBLIC=https://signet.zerosats.com:8443
for h in 331000 332000 333000 334000; do
  a=$(curl -s "$MINE/digests/$h"); b=$(curl -s "$PUBLIC/digests/$h")
  if [ "$a" = "$b" ]; then echo "$h same"; else echo "$h DIFFERENT"; echo " mine:   $a"; echo " public: $b"; fi
  sleep 1
done
```

How to read the result:

- **Identical responses.** Both nodes replayed the same Bitcoin blocks to the same state.
- **A different `localRoot`.** The two nodes disagree. Check that both run the same rule version (`GET /status`,
  `upgrade.runningVersion`) and that your node finished its replay.
- **Rate limits.** Public nodes may answer `429` to fast requests. Pause between requests.
- **Other nodes.** `GET /nodes` on any node lists the other valid nodes' API addresses. Check against more than one.

## Becoming a valid node (staking)

A valid node needs four things:

- A STAKE of at least 1,000 ZSAT on signet, made from a wallet.
- A node signing key whose public key the STAKE registers.
- A DIGEST signed and sent at least once per DIGEST interval. The node pays its fees from its relay wallet, so that
  wallet needs signet coins.
- A public HTTPS address, so wallets can find the node.

The one-command installer prepares all of the server side. Its README (`deploy/vps/README.md`) explains the
activation code, key backup and funding, in Chinese for now.
