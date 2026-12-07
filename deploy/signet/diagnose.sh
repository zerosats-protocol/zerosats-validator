#!/usr/bin/env bash
# Connection diagnosis for the internal test server. Safe to run any time; it changes nothing.
set -uo pipefail
CLI=(bitcoin-cli -datadir=/var/lib/bitcoind-signet -conf=/var/lib/bitcoind-signet/bitcoin.conf)
API_PORT="$(sed -n 's/^ZSAT_API_PORT=//p' /etc/zsat/node.env 2>/dev/null)"
API_PORT="${API_PORT:-8080}"

section() { printf '\n== %s\n' "$1"; }

section "services"
systemctl is-active bitcoind-signet zsat-node 2>/dev/null | paste -sd' ' - | sed 's/^/bitcoind-signet, zsat-node: /'

section "chain"
if ! sudo -u bitcoind "${CLI[@]}" getblockchaininfo >/tmp/zsat-chain.json 2>/tmp/zsat-chain.err; then
  echo "bitcoind RPC not answering: $(cat /tmp/zsat-chain.err)"
else
  node -e '
    const c = JSON.parse(require("fs").readFileSync("/tmp/zsat-chain.json", "utf8"));
    console.log(`chain ${c.chain}, blocks ${c.blocks}, headers ${c.headers}, ibd ${c.initialblockdownload}, ` +
      `progress ${(c.verificationprogress * 100).toFixed(2)}%, pruned ${c.pruned}`);
  '
fi

section "RPC credentials"
CREDENTIALS=/etc/zsat/bitcoind-rpc.credentials
if [[ ! -f "$CREDENTIALS" ]]; then
  echo "  $CREDENTIALS missing: write zsatnode:<password> there (stage 2)"
elif sudo -u zsat test -r "$CREDENTIALS" 2>/dev/null; then
  echo "  zsat can read the credentials file"
else
  echo "  zsat cannot read $CREDENTIALS: expected owner root:zsat, mode 0640"
fi

section "peers"
PEERS="$(sudo -u bitcoind "${CLI[@]}" getpeerinfo 2>/dev/null || echo '[]')"
node -e '
  const peers = JSON.parse(process.argv[1]);
  const outbound = peers.filter((peer) => !peer.inbound).length;
  console.log(`${peers.length} peers (${outbound} outbound)`);
  for (const peer of peers.slice(0, 8)) {
    console.log(`  ${peer.network} ping ${peer.pingtime ?? "?"}s height ${peer.synced_blocks} ${peer.subver}`);
  }
  if (peers.length === 0) {
    console.log("  no peers: add reachable signet nodes as addnode=<host>:38333 in /var/lib/bitcoind-signet/bitcoin.conf");
  }
' "$PEERS"

section "outbound reachability"
SEED=seed.signet.bitcoin.sprovoost.nl
mapfile -t SEED_PEERS < <(getent ahostsv4 "$SEED" | awk '{print $1}' | sort -u | head -3)
if [[ ${#SEED_PEERS[@]} -eq 0 ]]; then
  echo "  DNS seed ${SEED} returned no peers (DNS blocked or slow): use addnode"
fi
for peer in "${SEED_PEERS[@]}"; do
  if timeout 5 bash -c "</dev/tcp/${peer}/38333" 2>/dev/null; then echo "  ${peer}:38333 reachable"; else echo "  ${peer}:38333 NOT reachable"; fi
done

section "node API"
if curl -fsS -m 5 "http://127.0.0.1:${API_PORT}/status"; then echo; else echo "node API not answering on port ${API_PORT}"; fi

section "resources"
free -h | sed -n '1,3p'
df -h /var/lib/bitcoind-signet | tail -1
