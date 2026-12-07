#!/usr/bin/env python3
"""Extract requested raw transactions from a saved regtest block directory for M2 sizing probes."""

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from vendor.bitcoin_commitments import _Reader, _parse_transaction


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--chain-dir', required=True)
    parser.add_argument('--txid', action='append', default=[])
    args = parser.parse_args()
    wanted = {txid.lower() for txid in args.txid}
    found = {}
    for path in sorted(Path(args.chain_dir).glob('chain-*.bin')):
        data = path.read_bytes()
        reader = _Reader(data)
        reader.take(80)
        count = reader.compact()
        for _ in range(count):
            start = reader.pos
            tx = _parse_transaction(reader)
            if tx.txid in wanted:
                found[tx.txid] = {
                    'rawHex': data[start:reader.pos].hex(),
                    'vsize': tx.vsize,
                    'inputs': len(tx.inputs),
                    'outputs': len(tx.outputs),
                }
    missing = sorted(wanted - set(found))
    if missing:
        raise SystemExit(f'missing txids in {args.chain_dir}: {", ".join(missing)}')
    print(json.dumps(found, separators=(',', ':')))


if __name__ == '__main__':
    main()
