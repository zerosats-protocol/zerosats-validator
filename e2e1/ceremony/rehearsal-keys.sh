#!/usr/bin/env bash
# Make the rehearsal network's own proof keys on one machine, from the frozen circuits. This is not a ceremony: the
# project is the only contributor, so it could forge proofs with these keys. They are marked rehearsal-only in the
# transcript, in every contribution and in the zkey file names, and the launch guard refuses them on mainnet.
# Usage (from e2e1/): bash ceremony/rehearsal-keys.sh <public phase-1 file> <new work dir>
# Then: node ceremony/pin.mjs --ceremony=<work dir>/ceremony --build=<work dir>/build --ptau=<phase-1 file>
set -euo pipefail
[[ $# -eq 2 ]] || { echo "usage: bash ceremony/rehearsal-keys.sh <public phase-1 file> <new work dir>" >&2; exit 1; }
PTAU="$1"
W="$2"
B="$W/build"
C="$W/ceremony"
[[ ! -e "$W" ]] || { echo "$W exists already" >&2; exit 1; }
node ceremony/build.mjs --out="$B" > /dev/null
node ceremony/init.mjs --purpose=rehearsal-only --build="$B" --ptau="$PTAU" --out="$C" > /dev/null
node ceremony/verify-round.mjs --ceremony="$C" --build="$B" --ptau="$PTAU" --round=0000
# The secret is random bytes in the memory of this process, never written down.
node ceremony/contribute.mjs --in="$C/rounds/0000" --out="$C/rounds/0001" --name="rehearsal-only (project)" > /dev/null
node ceremony/verify-round.mjs --ceremony="$C" --build="$B" --ptau="$PTAU" --round=0001 --prev=0000 \
  --external=no
# A beacon adds nothing when the only contributor is the project. These scripts need one, so this is a fixed text's hash.
BEACON=$(printf 'zerosats rehearsal-only proof keys' | shasum -a 256 | cut -d' ' -f1)
node ceremony/announce-beacon.mjs --ceremony="$C" --height=432 --current-tip=0 > /dev/null
node ceremony/beacon.mjs --ceremony="$C" --build="$B" --ptau="$PTAU" --last=0001 --block-height=432 --block-hash="$BEACON"
echo "Rehearsal-only keys are in $C"
