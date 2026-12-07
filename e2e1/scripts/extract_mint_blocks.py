#!/usr/bin/env python3
"""Extract ZSAT mint envelopes and exact outputs from commitment-checked raw blocks."""
import argparse
import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from vendor.bitcoin_commitments import check_bitcoin_commitments  # noqa: E402
from extract_chain_transactions import (  # noqa: E402
    extract_transaction_payloads,
    is_mint_payload,
)

P2A = bytes.fromhex('51024e73')


def extract_mint_payloads(witnesses, output_scripts):
    extracted = extract_transaction_payloads(witnesses, output_scripts)
    # Same rule as the market extractor: a transaction with more than one inline payload carries none.
    single_payload = extracted['payloads'] if len(extracted['payloads']) == 1 else []
    mint_payloads = [payload for payload in single_payload if is_mint_payload(payload)]
    return {
        'payloads': mint_payloads,
        'payload_rejection': extracted['payload_rejection'],
        'has_mint_payload': extracted['has_mint_payload'],
        'carrier_input_index': extracted['carrier_input_index'],
    }


def mint_rows_for_transaction(block_height, block_hash, tx_index, txid, vsize, inputs, outputs, extracted):
    rows = []
    for payload in extracted['payloads']:
        rows.append({
            'height': block_height,
            'block_hash': block_hash,
            'tx_index': tx_index,
            'txid': txid,
            'vsize': vsize,
            'inputs': inputs,
            'payload_hex': payload.hex(),
            **({'carrier_input_index': extracted['carrier_input_index']}
               if extracted['carrier_input_index'] is not None else {}),
            **({'payload_rejection': extracted['payload_rejection']} if extracted['payload_rejection'] else {}),
            'outputs': outputs,
        })
    if not extracted['payloads'] and extracted['has_mint_payload']:
        rows.append({
            'height': block_height,
            'block_hash': block_hash,
            'tx_index': tx_index,
            'txid': txid,
            'vsize': vsize,
            'payload_hex': '',
            'inputs': inputs,
            'payload_rejection': extracted['payload_rejection'],
            'outputs': outputs,
        })
    return rows


def extract(block_height, block_path):
    raw = Path(block_path).read_bytes()
    block = check_bitcoin_commitments(raw)
    rows = []
    transactions = []
    for tx_index, tx in enumerate(block.transactions):
        inputs = [{'txid': txid, 'vout': vout} for txid, vout in tx.inputs]
        outputs = [{'sats': output.value, 'scriptHex': output.script.hex()} for output in tx.outputs]
        transactions.append({'txid': tx.txid, 'inputs': inputs, 'outputs': outputs})
        if tx.outputs and tx.outputs[0].script == P2A:
            extracted = extract_mint_payloads(tx.witnesses, [output.script for output in tx.outputs])
            rows.extend(mint_rows_for_transaction(
                block_height, block.block_hash, tx_index, tx.txid, tx.vsize, inputs, outputs, extracted
            ))
    return {'height': block_height, 'block_hash': block.block_hash, 'transactions': transactions, 'mints': rows}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--block', nargs=2, action='append', metavar=('HEIGHT', 'RAW_BLOCK'), default=[])
    parser.add_argument('--manifest', help='JSON list of {height,path} entries, or - to read it from stdin')
    parser.add_argument('--genesis-hash')
    args = parser.parse_args()
    entries = args.block
    if args.manifest:
        manifest_text = sys.stdin.read() if args.manifest == '-' else Path(args.manifest).read_text()
        entries.extend([[str(item['height']), item['path']] for item in json.loads(manifest_text)])
    if not entries:
        parser.error('provide --block or --manifest')
    result = []
    previous_hash = None
    previous_height = None
    for height_text, path in sorted(entries, key=lambda item: int(item[0])):
        height = int(height_text)
        raw = Path(path).read_bytes()
        block = check_bitcoin_commitments(raw)
        if previous_height is None:
            if height != 0:
                raise ValueError(f'raw replay must start at height 0, got {height}')
            if args.genesis_hash and block.block_hash != args.genesis_hash:
                raise ValueError('raw replay genesis hash does not match configured Bitcoin regtest genesis')
        elif height != previous_height + 1 or block.previous_hash != previous_hash:
            raise ValueError(f'raw block linkage mismatch at height {height}')
        previous_height, previous_hash = height, block.block_hash
        result.append(extract(height, path))
    print(json.dumps({'blocks': result}, separators=(',', ':')))


if __name__ == '__main__':
    main()
