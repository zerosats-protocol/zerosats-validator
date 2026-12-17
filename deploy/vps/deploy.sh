#!/usr/bin/env bash
# One command, run on the Mac: package the Zerosats node (and website), upload to a server and install.
#   ./deploy.sh                                   official server (website + node + hot wallet), ssh host "my-node"
#   (the Zerosats node starts by itself once the validator commit has a frozen signet start height)
#   ZSAT_SSH_HOST=my-node2 ROLE=node ./deploy.sh   node only, on another server
#   ./deploy.sh bundle                            write a node-only package to ./out/ for an operator without this Mac
#   ./deploy.sh status                            read-only health check on the server
# Optional: VALIDATOR_DIR (checkout of VALIDATOR_REF, default $REA/zerosats_validator; REA defaults to the parent of this checkout), PUBLIC_IP (default: HostName of the ssh host), VALIDATOR_REF / WEB_REF (default main), TOR_MODE (onion|all),
# DOMAIN (a name whose A record points at the server; default: the bare IP), WEB_ALLOW_IPS ("ip ip"), TLS (letsencrypt|selfsigned), NODE_PAYOUT_ADDRESS (node's own payout address),
# NODE_URLS ("https://<ip>:8443,..." other nodes the website should also use; official server only).
# NETWORK (signet, the default, rehearsal or mainnet). The last two need an explicit ZSAT_SSH_HOST and refuse to start
# without their launch parameters; ORIGIN_INDEX and RELAY (on|off) override the network's defaults, see server/install.sh.
# HSTS_MAX_AGE (seconds of Strict-Transport-Security on the website; default 86400, 0 = no header; official only).
# Nothing secret leaves the Mac or comes back: every key and password is generated on the server.
set -euo pipefail

NETWORK="${NETWORK:-signet}"
HOST="${ZSAT_SSH_HOST:-my-node}"
REA="${REA:-$(cd "$(dirname "$0")/../../.." && pwd)}"   # directory holding the validator and website checkouts
VALIDATOR="${VALIDATOR_DIR:-$REA/zerosats_validator}"   # a checkout whose HEAD is VALIDATOR_REF (its build/ keys are shipped)
WEB="${WEB_DIR:-$REA/zerosats_web}"
VALIDATOR_REF="${VALIDATOR_REF:-main}"
WEB_REF="${WEB_REF:-main}"
ROLE="${ROLE:-official}"
HERE="$(cd "$(dirname "$0")" && pwd)"
MODE="${1:-install}"
die() { printf '\nSTOP: %s\n' "$1" >&2; exit 1; }
[[ "$ROLE" == official || "$ROLE" == node ]] || die "ROLE must be official or node"
[[ "$MODE" == install || "$MODE" == bundle || "$MODE" == status ]] || die "usage: ./deploy.sh [bundle|status]"
[[ "$NETWORK" == signet || "$NETWORK" == rehearsal || "$NETWORK" == mainnet ]] || die "NETWORK must be signet, rehearsal or mainnet"
if [[ "$NETWORK" != signet && "$MODE" != bundle && -z "${ZSAT_SSH_HOST:-}" ]]; then
  die "name the $NETWORK server: ZSAT_SSH_HOST=<ssh host> (the default host is the signet server)"
fi
[[ -z "${START_HEIGHT:-}" ]] || die "START_HEIGHT is no longer used: the start height is frozen in the validator code"

check_checkout() {  # before anything is sent: the checkout is VALIDATOR_REF and has what this network needs
  # The node reads its verification keys from e2e1/build. They are published in e2e1/keys; copy them in a checkout that
  # is exactly VALIDATOR_REF, or the node refuses to start ("verification key hash mismatch").
  [[ "$(git -C "$VALIDATOR" rev-parse HEAD)" == "$(git -C "$VALIDATOR" rev-parse "$VALIDATOR_REF^{commit}")" ]] \
    || die "$VALIDATOR is not checked out at $VALIDATOR_REF; point VALIDATOR_DIR at a clean checkout of it (e.g. a git worktree)"
  if git -C "$VALIDATOR" cat-file -e "$VALIDATOR_REF:e2e1/scripts/check-deploy-keys.mjs" 2>/dev/null; then
    VK_DIRS="$(node "$VALIDATOR/e2e1/scripts/check-deploy-keys.mjs" --network "$NETWORK" --build "$VALIDATOR/e2e1/build")" \
      || die "the verification keys in $VALIDATOR/e2e1/build are not the ones pinned for $NETWORK; copy the published ones from e2e1/keys (README.md, Circuit keys)"
  elif [[ "$NETWORK" == signet ]]; then  # a validator from before the check
    VK_DIRS="transfer2x2-referral claim-owner hold"
    for vk in $VK_DIRS; do
      [[ -s "$VALIDATOR/e2e1/build/$vk/verification_key.json" ]] || die "missing e2e1/build/$vk/verification_key.json (cp -R e2e1/keys/signet/. e2e1/build/)"
    done
  else
    die "$VALIDATOR_REF cannot check its verification keys for $NETWORK (e2e1/scripts/check-deploy-keys.mjs)"
  fi
  git -C "$VALIDATOR" cat-file -e "$VALIDATOR_REF:e2e1/config.$NETWORK.json" 2>/dev/null \
    || die "$VALIDATOR_REF has no e2e1/config.$NETWORK.json: this validator version is not ready for $NETWORK"
  if [[ "$NETWORK" != signet ]]; then  # the node would refuse to start on an open value, after the whole installation
    git -C "$VALIDATOR" show "$VALIDATOR_REF:e2e1/config.$NETWORK.json" \
      | node "$VALIDATOR/e2e1/scripts/check-launch-parameters.mjs" --network "$NETWORK" \
      || die "the launch parameters of $NETWORK are not all set in $VALIDATOR_REF"
  fi
}
# Mainnet and the rehearsal check their parameters before they contact any server.
if [[ "$NETWORK" != signet && "$MODE" != status ]]; then check_checkout; fi

if [[ "$MODE" != bundle ]]; then
  ssh -o BatchMode=yes -o ConnectTimeout=15 "$HOST" true 2>/dev/null \
    || die "cannot ssh to '$HOST' with a key: add it to ~/.ssh/config and check 'ssh $HOST' works"
fi
if [[ "$MODE" == status ]]; then exec ssh -t "$HOST" "sudo zsat-status"; fi
if [[ "$MODE" == bundle ]]; then ROLE=node; fi

if [[ "$MODE" == install ]]; then
  PUBLIC_IP="${PUBLIC_IP:-$(ssh -G "$HOST" | awk '$1 == "hostname" { print $2 }')}"
  [[ "$PUBLIC_IP" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || die "HostName of '$HOST' is not an IPv4 address; set PUBLIC_IP=<server ip>"
fi
if [[ "$NETWORK" == signet ]]; then check_checkout; fi
if [[ "$ROLE" == official ]]; then
  # The website is built from the working tree, so it must be exactly WEB_REF with no local edits.
  [[ "$(git -C "$WEB" rev-parse HEAD)" == "$(git -C "$WEB" rev-parse "$WEB_REF")" ]] \
    || die "zerosats_web is not checked out at $WEB_REF"
  [[ -z "$(git -C "$WEB" status --porcelain --untracked-files=no)" ]] || die "zerosats_web has uncommitted changes"
  # The browser proof builder comes from the validator archive that node_modules/zerosats-validator points to;
  # the caller names the commit it expects and the archive must carry exactly that one.
  [[ "${WEB_VALIDATOR_REF:-}" =~ ^[0-9a-f]{9,40}$ ]] || die "set WEB_VALIDATOR_REF to the validator commit the website links (9+ hex chars)"
  WEB_VALIDATOR_ARCHIVE="$(cd -P "$WEB/node_modules/zerosats-validator/.." 2>/dev/null && pwd -P)" \
    || die "$WEB/node_modules/zerosats-validator is not linked"
  [[ -s "$WEB_VALIDATOR_ARCHIVE/.zsat-validator-commit" ]] || die "$WEB_VALIDATOR_ARCHIVE/.zsat-validator-commit is missing"
  [[ "$(<"$WEB_VALIDATOR_ARCHIVE/.zsat-validator-commit")" == "$WEB_VALIDATOR_REF"* ]] \
    || die "linked validator archive is not at WEB_VALIDATOR_REF $WEB_VALIDATOR_REF"
  export WEB_VALIDATOR_REF
fi

pack_bundle() {  # <archive>: every entry belongs to user and group 0, without names, so it does not say who packed it
  # bsdtar (macOS) also stores extended attributes, and the server's tar prints two warnings per file about them.
  local options=(--uid 0 --gid 0 --numeric-owner --no-xattrs)
  if [[ "$(tar --version)" == *"GNU tar"* ]]; then options=(--owner=0 --group=0 --numeric-owner); fi
  COPYFILE_DISABLE=1 tar "${options[@]}" -czf "$1" -C "$WORK" zsat-bundle
}

WORK="$(mktemp -d)"; trap 'rm -rf "$WORK"' EXIT
STAGE="$WORK/zsat-bundle"; mkdir -p "$STAGE/validator" "$STAGE/deploy"
VALIDATOR_COMMIT="$(git -C "$VALIDATOR" rev-parse --short=9 "$VALIDATOR_REF")"

echo "== node code: zerosats_validator $VALIDATOR_REF ($VALIDATOR_COMMIT)"
git -C "$VALIDATOR" archive --format=tar "$VALIDATOR_REF" | tar -x -C "$STAGE/validator"
# Signet also carries the development keys of the retired circuits; the others ship just the keys they pin.
if [[ "$NETWORK" == signet ]]; then VK_DIRS="$(cd "$VALIDATOR/e2e1/build" && dirname */verification_key.json)"; fi
while IFS= read -r dir; do
  mkdir -p "$STAGE/validator/e2e1/build/$dir"
  cp "$VALIDATOR/e2e1/build/$dir/verification_key.json" "$STAGE/validator/e2e1/build/$dir/"
done <<<"$VK_DIRS"

if [[ "$ROLE" == official ]]; then
  SITE_HOST="${DOMAIN:-$PUBLIC_IP}"
  ALL_NODE_URLS="https://$SITE_HOST:8443${NODE_URLS:+,$NODE_URLS}"
  echo "== website: $NETWORK build for https://$SITE_HOST (nodes: $ALL_NODE_URLS)"
  mkdir -p "$STAGE/web"
  EXTRA_ORIGINS=""
  # The website refuses it on mainnet; the rehearsal has no other origin, so without it no wallet connects.
  if [[ "$NETWORK" != mainnet ]]; then EXTRA_ORIGINS="https://$SITE_HOST"; fi
  (cd "$WEB" && VITE_ZSAT_NETWORK="$NETWORK" VITE_ZSAT_DATA_SOURCE=nodes \
    VITE_ZSAT_NODE_URLS="$ALL_NODE_URLS" ZSAT_EXTRA_SIGNET_ORIGINS="$EXTRA_ORIGINS" \
    nice -n 10 node scripts/build.mjs "$STAGE/web")
fi

cp "$HERE/server/install.sh" "$HERE/server/render-config.sh" "$HERE/server/node-key-setup.sh" "$HERE/server/status.sh" "$STAGE/deploy/"
{
  echo "built $(date -u +%Y-%m-%dT%H:%M:%SZ) role $ROLE"
  echo "validator $VALIDATOR_REF $VALIDATOR_COMMIT"
  if [[ "$ROLE" == official ]]; then
    echo "web $WEB_REF $(git -C "$WEB" rev-parse --short=9 HEAD)"
    echo "web uses validator $(cd "$WEB/node_modules/zerosats-validator" 2>/dev/null && pwd -P || echo '?')"
  fi
} > "$STAGE/MANIFEST"

if [[ "$MODE" == bundle ]]; then
  mkdir -p "$HERE/out"
  OUT="$HERE/out/zsat-node-$NETWORK-$VALIDATOR_COMMIT.tgz"
  pack_bundle "$OUT"
  (cd "$HERE/out" && shasum -a 256 "$(basename "$OUT")" > "$(basename "$OUT").sha256")
  echo "== wrote $OUT"
  NETWORK_ARG=""; if [[ "$NETWORK" != signet ]]; then NETWORK_ARG="NETWORK=$NETWORK "; fi
  echo "   on the server: tar -xzf $(basename "$OUT") && sudo ${NETWORK_ARG}PUBLIC_IP=<server ip> bash zsat-bundle/deploy/install.sh zsat-bundle"
  exit 0
fi

pack_bundle "$WORK/zsat-bundle.tgz"
echo "== upload to $HOST ($(du -h "$WORK/zsat-bundle.tgz" | cut -f1))"
scp -q "$WORK/zsat-bundle.tgz" "$HOST:zsat-bundle.tgz"
ssh "$HOST" 'rm -rf ~/zsat-bundle && tar -xzf ~/zsat-bundle.tgz -C ~ && rm ~/zsat-bundle.tgz'

echo "== install on the server ($ROLE)"
pass=(NETWORK="$NETWORK" ROLE="$ROLE" PUBLIC_IP="$PUBLIC_IP")
if [[ "$ROLE" == official ]]; then pass+=("NODE_URLS=$(printf '%q' "$ALL_NODE_URLS")"); fi
# NODE_KEY_FILE is a path on the server (the activation code file copied there); NODE_KEY_SOURCE=random and
# NODE_KEY_REPLACE=1, STOP_NODE_FIRST=1 as in install.sh. They, and BITCOIN_VERSION, apply to this run only and are never
# stored in deploy.conf.
for key in DOMAIN TOR_MODE WEB_ALLOW_IPS TLS NODE_PAYOUT_ADDRESS BITCOIN_VERSION NODE_VERSION ONION_SSH ORIGIN_INDEX RELAY HSTS_MAX_AGE \
  NODE_KEY_FILE NODE_KEY_SOURCE NODE_KEY_REPLACE STOP_NODE_FIRST; do
  if [[ -n "${!key+x}" ]]; then pass+=("$key=$(printf '%q' "${!key}")"); fi
done
ssh -t "$HOST" "sudo ${pass[*]} bash ~/zsat-bundle/deploy/install.sh ~/zsat-bundle"
