#!/usr/bin/env bash
# Rehearsal of the whole ceremony on one machine with a THROWAWAY phase-1 file. Never use its output anywhere.
# Usage (from e2e1/): bash ceremony/dry-run.sh <test-ptau> <work dir>
set -euo pipefail
PTAU="$1"
W="$2"
B="$W/build"
C="$W/ceremony"
HASH=$(shasum -a 256 "$PTAU" | cut -d' ' -f1)
node ceremony/build.mjs --out="$B" > /dev/null
node ceremony/init.mjs --build="$B" --ptau="$PTAU" --ptau-sha256="$HASH" --out="$C" > /dev/null
node ceremony/verify-round.mjs --ceremony="$C" --build="$B" --ptau="$PTAU" --round=0000
prev=0000
for i in 1 2 3; do
  round=$(printf "%04d" "$i")
  node ceremony/contribute.mjs --in="$C/rounds/$prev" --out="$C/rounds/$round" --name="rehearsal-$i" > /dev/null
  node ceremony/verify-round.mjs --ceremony="$C" --build="$B" --ptau="$PTAU" --round="$round" --prev="$prev"
  prev=$round
done
node ceremony/announce-beacon.mjs --ceremony="$C" --height=900144 --current-tip=900000
# Any 32-byte value stands in for the block hash in a rehearsal.
node ceremony/beacon.mjs --ceremony="$C" --build="$B" --ptau="$PTAU" --last="$prev" \
  --block-height=900144 --block-hash=00000000000000000001a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f7
echo "Rehearsal finished in $C"
