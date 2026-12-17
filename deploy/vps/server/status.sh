#!/usr/bin/env bash
# Read-only health check for a Zerosats server. Changes nothing, prints no secret.
set -uo pipefail
NETWORK="$(sed -n 's/^NETWORK=//p' /etc/zsat/deploy.conf 2>/dev/null | tail -1)"; NETWORK="${NETWORK:-signet}"
# The rehearsal's bitcoind is a signet one (network_profile in render-config.sh).
BITCOIND_UNIT="bitcoind-$NETWORK"; if [[ "$NETWORK" == rehearsal ]]; then BITCOIND_UNIT=bitcoind-signet; fi
DATADIR="/var/lib/$BITCOIND_UNIT"
COINS="real BTC"; if [[ "$BITCOIND_UNIT" == bitcoind-signet ]]; then COINS="public test coins"; fi
cli() { sudo -u bitcoind bitcoin-cli -datadir="$DATADIR" -conf="$DATADIR/bitcoin.conf" "$@"; }
section() { printf '\n== %s\n' "$1"; }

section "services"
for unit in tor "$BITCOIND_UNIT" zsat-node nginx; do printf '  %-16s %s\n' "$unit" "$(systemctl is-active "$unit" 2>/dev/null)"; done

section "bitcoind"
if CHAIN="$(cli getblockchaininfo 2>&1)"; then
  jq -r '"  \(.chain): blocks \(.blocks) / headers \(.headers), progress \((.verificationprogress*100*100|floor)/100)%, ibd \(.initialblockdownload)"' <<<"$CHAIN"
  printf '  peers: %s\n' "$(cli getconnectioncount)"
else
  echo "  RPC not answering: $CHAIN"
fi

section "wallets (balances are $COINS)"
for wallet in $(cli listwallets 2>/dev/null | jq -r ".[]"); do
  printf '  %-11s %s BTC confirmed, %s confirmed unlocked UTXOs\n' "$wallet" \
    "$(cli -rpcwallet="$wallet" getbalance 2>/dev/null || echo '?')" \
    "$(cli -rpcwallet="$wallet" listunspent 1 2>/dev/null | jq length 2>/dev/null || echo '?')"
done
echo "  (zsat-relay needs at least 2 confirmed UTXOs or DIGESTs cannot be sent)"
for role in relay-funding voucher-hot; do
  [[ -s /etc/zsat/$role.address ]] && printf '  %-14s %s\n' "$role" "$(cat "/etc/zsat/$role.address")"
done

section "Zerosats node"
if STATUS="$(curl -fsS -m 5 http://127.0.0.1:8080/status 2>/dev/null)"; then
  jq -r '"  height \(.height), stateRoot \(.stateRoot), valid nodes \(.stats.validNodeCount // "?"), sync stopped at \(.syncStoppedAtHeight // "-")"' <<<"$STATUS"
  jq -r 'if .syncing then "  syncing: \(.progress // .syncProgress // "?")" else empty end' <<<"$STATUS"
  jq -r 'if .digest then "  digest: \(.digest.state // "?"), last accepted \(.digest.lastAcceptedHeight // "-"), last error \(.digest.lastError // "-")" else empty end' <<<"$STATUS"
else
  echo "  /status not answering (see: sudo journalctl -u zsat-node -n 50)"
  # systemd starts a node that refuses to run again every 30 seconds: say why it stopped.
  journalctl -u zsat-node -n 50 --no-pager -o cat 2>/dev/null | grep -iE 'failed to start|error|refused|mismatch' | tail -1 | sed 's/^/  last error: /'
fi
if [[ -s /var/lib/zsat/node-sign.key && -e /opt/zsat/e2e1/node-api/node-sign-key.mjs ]]; then
  PK="$(cd /opt/zsat/e2e1 && sudo -u zsat /usr/local/bin/node node-api/node-sign-key.mjs pubkey --in /var/lib/zsat/node-sign.key 2>/dev/null | tail -1)"
  # Key origin from /etc/zsat/node-key.meta (written by install.sh), read line by line, never sourced.
  ORIGIN="unknown origin"
  if [[ -f /etc/zsat/node-key.meta && ! -L /etc/zsat/node-key.meta ]] \
    && grep -qx "pubkey=${PK:-none}" /etc/zsat/node-key.meta; then
    case "$(grep -m1 -E '^source=(wallet-v1|random|unknown)$' /etc/zsat/node-key.meta)" in
      source=wallet-v1) ORIGIN="wallet-derived #$(grep -m1 -E '^index=[0-9]{1,10}$' /etc/zsat/node-key.meta | cut -d= -f2)" ;;
      source=random) ORIGIN="random (generated on this server)" ;;
    esac
  fi
  if [[ "$ORIGIN" == wallet-derived* ]]; then
    echo "  nodeSignPk: ${PK:-?}  ($ORIGIN; it can be exported again from the staking page)"
  else
    echo "  nodeSignPk: ${PK:-?}  ($ORIGIN; key file /var/lib/zsat/node-sign.key: keep a backup, without it the stake can never be withdrawn)"
  fi
  echo "  unstake signature: cd /opt/zsat/e2e1 && sudo -u zsat node node-api/node-sign-key.mjs unstake --in /var/lib/zsat/node-sign.key --stake-txid <txid>"
fi
[[ -f /etc/zsat/deployed-MANIFEST ]] && sed 's/^/  /' /etc/zsat/deployed-MANIFEST

# shellcheck disable=SC1091
. /etc/zsat/deploy.conf 2>/dev/null
section "HTTPS (${ROLE:-official})"
if [[ -n "${PUBLIC_IP:-}" ]]; then
  END="$(openssl x509 -enddate -noout -in /etc/zsat/tls/fullchain.pem 2>/dev/null | cut -d= -f2)"
  ISSUER="$(openssl x509 -issuer -noout -in /etc/zsat/tls/fullchain.pem 2>/dev/null | sed 's/^issuer=//')"
  echo "  https://$PUBLIC_IP/  certificate until $END ($ISSUER)"
  if [[ "${ROLE:-official}" == official ]]; then
    curl -fsS -k -m 5 -o /dev/null "https://127.0.0.1/" && echo "  site answers" || echo "  site NOT answering"
  fi
  curl -fsS -k -m 5 -o /dev/null "https://127.0.0.1:8443/status" && echo "  API via nginx answers" || echo "  API via nginx NOT answering"
fi
[[ -s /var/lib/tor/zsat-ssh/hostname ]] && echo "  SSH over Tor: $(cat /var/lib/tor/zsat-ssh/hostname)"

section "resources"
free -h | sed -n '1,3p'
df -h "$DATADIR" | tail -1
