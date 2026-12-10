# Stage 1: Bitcoin Core for signet

A Zerosats node reads Bitcoin blocks from a Bitcoin Core node on the same machine. This page sets up that Bitcoin Core
node on an Ubuntu 22.04 or 24.04 server as the systemd service `bitcoind-signet`, which `deploy/signet/setup.sh`
(stage 2) expects. To run a node on your own computer without systemd, see
[`docs/OBSERVER-NODE.md`](../../docs/OBSERVER-NODE.md) instead.

Run everything below as root. Nothing in this stage touches Zerosats keys or coins.

## 1. Download and verify Bitcoin Core

Use a current release from <https://bitcoincore.org/en/download/>. Verify it before you install it. The release page
explains the checks: compare the archive's SHA-256 with `SHA256SUMS`, and check that `SHA256SUMS.asc` has valid
signatures from several builder keys you trust (the keys are listed in the `guix.sigs` repository).

```bash
VERSION=<release, for example 32.1>
ARCH=x86_64-linux-gnu
cd /tmp
curl -fsSLO "https://bitcoincore.org/bin/bitcoin-core-$VERSION/bitcoin-$VERSION-$ARCH.tar.gz"
curl -fsSLO "https://bitcoincore.org/bin/bitcoin-core-$VERSION/SHA256SUMS"
curl -fsSLO "https://bitcoincore.org/bin/bitcoin-core-$VERSION/SHA256SUMS.asc"
sha256sum --ignore-missing --check SHA256SUMS          # must print "OK" for the archive
gpg --verify SHA256SUMS.asc SHA256SUMS                  # after importing builder keys you trust
tar -xzf "bitcoin-$VERSION-$ARCH.tar.gz"
install -m 0755 -o root -g root "bitcoin-$VERSION"/bin/bitcoind "bitcoin-$VERSION"/bin/bitcoin-cli /usr/local/bin/
```

`deploy/vps/server/install.sh` does the same thing automatically. It requires at least three valid builder signatures.

## 2. Service user, data directory and RPC account

```bash
useradd --system --home /var/lib/bitcoind-signet --shell /usr/sbin/nologin bitcoind
install -d -o bitcoind -g bitcoind -m 0750 /var/lib/bitcoind-signet
```

Create an RPC account for the Zerosats node with `rpcauth.py`. It ships in the Bitcoin Core source tree as
`share/rpcauth/rpcauth.py`; you can download that one file from the Bitcoin Core GitHub repository at the tag of your
release. The script prints an `rpcauth=` line for `bitcoin.conf` and a password.

```bash
python3 rpcauth.py zsatnode
```

- Put the `rpcauth=zsatnode:...` line into the config below.
- Store the password for stage 2 in `/etc/zsat/bitcoind-rpc.credentials`, as one line: `zsatnode:<password>`.
  `setup.sh` sets the owner and mode of this file.
- Do not paste the password into a shell command that is saved in your history.

```bash
install -d -m 0755 /etc/zsat
install -m 0600 /dev/null /etc/zsat/bitcoind-rpc.credentials
nano /etc/zsat/bitcoind-rpc.credentials                 # one line: zsatnode:<password>
```

## 3. Configuration

1. Copy [`bitcoin.conf`](bitcoin.conf) to `/var/lib/bitcoind-signet/bitcoin.conf`, with owner `bitcoind` and mode `0640`.
2. Replace the `rpcauth=` placeholder with your line.

```bash
install -o bitcoind -g bitcoind -m 0640 deploy/signet/bitcoin.conf /var/lib/bitcoind-signet/bitcoin.conf
nano /var/lib/bitcoind-signet/bitcoin.conf
```

**Pruning.** The Zerosats node replays every block from the signet start height (330980) each time it starts. So
Bitcoin Core must keep all blocks from that height onward. `prune=10000` (about 10 GB) keeps them today. On signet in
December 2026 it kept blocks back to about height 314600. If `getblockchaininfo` ever shows a `pruneheight` above
330980, the node can no longer replay from the start. Then raise `prune` and resynchronise, or use `prune=0`.

## 4. Start and wait for the sync

```bash
install -m 0644 deploy/signet/bitcoind.service /etc/systemd/system/bitcoind-signet.service
systemctl daemon-reload
systemctl enable --now bitcoind-signet
sudo -u bitcoind bitcoin-cli -datadir=/var/lib/bitcoind-signet getblockchaininfo
```

Wait until `initialblockdownload` is `false` and `blocks` equals `headers`. The Zerosats node also waits for this by
itself, so you can start stage 2 earlier.

For scale: a fresh signet sync in December 2026 downloaded about 22 GB and took about 17 minutes on a fast
connection. A small server can take hours.

If the node finds no peers, add reachable signet peers to `bitcoin.conf` with `addnode=<host>:38333`.

Next: stage 2, [`setup.sh`](setup.sh) as described in [`docs/OBSERVER-NODE.md`](../../docs/OBSERVER-NODE.md#b-ubuntu-server-with-systemd).
