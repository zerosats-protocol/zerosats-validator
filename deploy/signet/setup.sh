#!/usr/bin/env bash
# Stage 2: install the Zerosats node service on a server where stage 1 (deploy/signet/BITCOIND.md) already
# runs bitcoind-signet. Prepare the checkout first (npm ci, verification keys in e2e1/build, Python venv outside
# /opt/zsat): docs/OBSERVER-NODE.md, section B. Ubuntu 22.04 or 24.04, run as root from the unpacked code directory:
#   ALLOW_IPS="<ip> <ip>" ./deploy/signet/setup.sh
# Before running, write the rpcauth account to /etc/zsat/bitcoind-rpc.credentials yourself, one line
# "zsatnode:<password from rpcauth.py>", so the password never passes through this script or its output.
# SSH password login is not touched here; stage 1 leaves it to you.
set -euo pipefail

: "${ALLOW_IPS:?set ALLOW_IPS, the addresses allowed to reach the node API}"
API_PORT="${API_PORT:-8080}"
HERE="$(cd "$(dirname "$0")" && pwd)"
CODE_ROOT="$(cd "$HERE/../.." && pwd)"
CREDENTIALS=/etc/zsat/bitcoind-rpc.credentials

if [[ $EUID -ne 0 ]]; then echo "run as root" >&2; exit 1; fi
step() { printf '\n== %s\n' "$1"; }

step "checks"
systemctl is-active --quiet bitcoind-signet || { echo "bitcoind-signet is not running: finish stage 1 first" >&2; exit 1; }
if ! command -v node >/dev/null || [[ "$(node -p 'process.version')" != "v22.23.5" ]]; then
  echo "Node.js v22.23.5 exactly is required (the node refuses to start on any other release)" >&2
  exit 1
fi
for ip in $ALLOW_IPS; do
  if ! [[ "$ip" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}(/[0-9]{1,2})?$ ]]; then
    echo "ALLOW_IPS entry '$ip' is not an IPv4 address or CIDR range" >&2
    exit 1
  fi
done
if [[ ! -s "$CREDENTIALS" ]] || ! grep -Eq '^[^:[:space:]]+:[^[:space:]]+$' "$CREDENTIALS"; then
  echo "write the rpcauth account to $CREDENTIALS first (one line: zsatnode:<password>)" >&2
  exit 1
fi

step "service user and code"
command -v rsync >/dev/null || apt-get install -y -q rsync
id zsat >/dev/null 2>&1 || useradd --system --home /opt/zsat --shell /usr/sbin/nologin zsat
install -d -o root -g root -m 0755 /opt/zsat
rsync -a --delete --exclude .git "$CODE_ROOT/" /opt/zsat/
chown -R root:root /opt/zsat
chown root:zsat "$CREDENTIALS"
chmod 0640 "$CREDENTIALS"

step "node settings"
install -d -m 0755 /etc/zsat
[[ -f /etc/zsat/node.env ]] || install -o root -g zsat -m 0640 "$HERE/node.env.example" /etc/zsat/node.env
sed -i "s/^ZSAT_API_PORT=.*/ZSAT_API_PORT=${API_PORT}/; s/^ZSAT_START_HEIGHT=.*/ZSAT_START_HEIGHT=/" /etc/zsat/node.env
grep -q '^ZSAT_PUBLIC_API_URL=' /etc/zsat/node.env || echo 'ZSAT_PUBLIC_API_URL=' >> /etc/zsat/node.env

step "firewall: node API for the allowed addresses only"
for ip in $ALLOW_IPS; do ufw allow from "$ip" to any port "$API_PORT" proto tcp; done
echo "if the provider has its own firewall, allow port $API_PORT for the same addresses there"

step "systemd"
install -m 0644 "$HERE/zsat-node.service" /etc/systemd/system/zsat-node.service
systemctl daemon-reload
systemctl enable --now zsat-node
echo "node started; check with $HERE/diagnose.sh"
