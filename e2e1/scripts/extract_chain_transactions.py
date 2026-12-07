#!/usr/bin/env python3
"""Export transaction inputs/outputs and ZSAT taproot reveals from verified raw blocks."""
import argparse
import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
try:
    from vendor.bitcoin_commitments import check_bitcoin_commitments  # noqa: E402
    from taproot_payload_carrier import extract_witness_payload  # noqa: E402
except ImportError as error:
    raise SystemExit(f'extractor dependency missing: {error.name}; install e2e1/requirements.txt') from error

P2A = bytes.fromhex('51024e73')
CLAIM_PAYLOAD_REJECTION_OUTSIDE_LEAF = 'CLAIM payload must be carried in tapscript leaf'
CLAIM_PAYLOAD_REJECTION_WITNESS_SHAPE = 'CLAIM inline carrier witness must contain exactly three elements'
MINT_PAYLOAD_REJECTION_OUTSIDE_LEAF = 'MINT payload must be carried in tapscript leaf'
CHAIN_LINKAGE_EXIT_CODE = 3
CHAIN_LINKAGE_ERROR_PREFIX = 'CHAIN_SYNC_ERROR: '


class ChainLinkageError(Exception):
    """A block range became discontinuous while Bitcoin Core was serving it."""


def taproot_payload(script):
    if len(script) < 36 or script[0] != 32 or script[33:36] != b'\xac\x00\x63': return None
    offset, chunks = 36, []
    while offset < len(script):
        opcode = script[offset]; offset += 1
        if opcode == 0x68:
            return b''.join(chunks) if offset == len(script) else None
        if 1 <= opcode <= 75:
            length = opcode
        elif opcode == 0x4c and offset < len(script):
            length = script[offset]
            offset += 1
        elif opcode == 0x4d and offset + 2 <= len(script):
            length = int.from_bytes(script[offset:offset + 2], 'little')
            offset += 2
        else:
            return None
        if length > 520 or offset + length > len(script):
            return None
        chunks.append(script[offset:offset + length])
        offset += length
    return None


def taproot_annex(witness):
    if len(witness) >= 2 and witness[-1].startswith(b'\x50'):
        return witness[-1][1:]
    return None


def outside_leaf_protocol_payloads(witness):
    """Protocol payloads a witness carries outside its tapscript leaf: in a BIP341 annex or an old witness-drop stack."""
    candidates = (taproot_annex(witness), extract_witness_payload(witness))
    return [payload for payload in candidates if payload is not None and protocol_payload(payload)]


def protocol_payload(payload):
    """Only the formal binary envelope is a protocol payload; the pre-binary JSON format is not recognised anywhere."""
    return payload.startswith(b'ZSAT')


def is_claim_payload(payload):
    """Recognize both CLAIM heads: the formal 8-byte header with type id 6 at byte 7 (the byte payloadFor reads), and
    the legacy head ZSAT, format 1, type 6 at byte 5, CLAIM version at byte 6. In a formal header bytes 5-6 are the u16
    rule version, so the legacy head is read only when byte 6 is non-zero: otherwise any payload with rule version 6
    would count as a CLAIM (Fable review 2026-11-22, finding 7)."""
    if not isinstance(payload, bytes) or not payload.startswith(b'ZSAT'):
        return False
    formal_claim = len(payload) > 7 and payload[7] == 6
    legacy_claim = len(payload) > 6 and payload[4] == 1 and payload[5] == 6 and payload[6] != 0
    return formal_claim or legacy_claim


def is_mint_payload(payload):
    return (
        isinstance(payload, bytes)
        and len(payload) >= 9
        and payload[:4] == b'ZSAT'
        and payload[4] == 1
        and payload[7] == 1
    )


TAPROOT_LEAF_VERSION = 0xc0
MAX_TAPROOT_CONTROL_DEPTH = 128


def is_taproot_control_block(item):
    """A BIP341 control block for leaf version 0xc0: first byte & 0xfe == 0xc0, length 33 + 32k with 0 <= k <= 128."""
    depth, remainder = divmod(len(item) - 33, 32)
    return (
        len(item) >= 33
        and remainder == 0
        and depth <= MAX_TAPROOT_CONTROL_DEPTH
        and item[0] & 0xfe == TAPROOT_LEAF_VERSION
    )


def inline_leaf_payload(witness):
    """The protocol payload of an inline tapscript leaf spend, or None. The leaf script is the second-to-last witness
    item and the last item must be a taproot control block: the signature inside the leaf binds the payload to its
    signer's key only when the leaf is executed as tapscript, so a carrier-shaped push in a P2WSH or other stack is not
    an inline carrier. An annex is not skipped, so an input with an annex has no inline payload.

    The extractor sees one block at a time without prevouts, so it reports the carrier input index and leaves the
    segwit v1 scriptPubKey check to replay, which resolves every input's prevout
    (packages/zsat-core/src/state/market-replay-implementation.mjs). JS isZsatCarrierInput is the cross-check of this
    function plus the v1 rule: no consensus path calls it, the shared vectors
    (e2e1/test/vectors/carrier-witness-vectors.json) hold both to the same answers."""
    if len(witness) < 2 or not is_taproot_control_block(witness[-1]):
        return None
    payload = taproot_payload(witness[-2])
    return payload if payload and protocol_payload(payload) else None


def extract_transaction_payloads(witnesses, outputs):
    """The inline-leaf protocol payloads of one transaction and its carrier rejection (R3).

    Every transaction type is accepted only from an inline tapscript leaf. A protocol payload anywhere outside a leaf
    (annex or witness-drop) rejects the whole transaction; a CLAIM inline witness must have exactly three elements.
    When several apply, the last witness that triggers one decides. The outside-leaf reason names MINT when the
    transaction carries a MINT payload (inline or outside), so a MINT is never refused with the CLAIM wording.
    The market and mint extractors both call this function, so they reject the same transactions for the same reason.
    """
    payloads = []
    carrier_input_indexes = []
    rejection = None
    has_mint_payload = False
    has_p2a = P2A in outputs
    for input_index, witness in enumerate(witnesses):
        outside_payloads = outside_leaf_protocol_payloads(witness)
        if outside_payloads:
            rejection = CLAIM_PAYLOAD_REJECTION_OUTSIDE_LEAF
            has_mint_payload = has_mint_payload or any(is_mint_payload(payload) for payload in outside_payloads)
        inline_payload = inline_leaf_payload(witness) if has_p2a else None
        if inline_payload is not None:
            has_mint_payload = has_mint_payload or is_mint_payload(inline_payload)
            if is_claim_payload(inline_payload) and len(witness) != 3:
                rejection = CLAIM_PAYLOAD_REJECTION_WITNESS_SHAPE
            else:
                payloads.append(inline_payload)
                carrier_input_indexes.append(input_index)
    if rejection == CLAIM_PAYLOAD_REJECTION_OUTSIDE_LEAF and has_mint_payload:
        rejection = MINT_PAYLOAD_REJECTION_OUTSIDE_LEAF
    carrier_input_index = carrier_input_indexes[0] if len(payloads) == 1 else None
    return {
        "payloads": payloads,
        "payload_rejection": rejection,
        "has_mint_payload": has_mint_payload,
        "carrier_input_index": carrier_input_index,
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--self-check', action='store_true')
    parser.add_argument('--block', nargs=2, action='append', default=[], metavar=('HEIGHT', 'RAW_BLOCK'))
    parser.add_argument(
        '--manifest',
        help='JSON list of {height,path} block entries, or - to read it from stdin; use for long chains',
    )
    parser.add_argument('--genesis-hash')
    # A node that follows the chain from a protocol start height extracts one block at a time; the first block must
    # then link to this hash instead of being the genesis block.
    parser.add_argument('--first-block-previous-hash')
    args = parser.parse_args()
    if args.self_check:
        print('ok')
        return
    if args.genesis_hash is None:
        parser.error('--genesis-hash is required')
    blocks = []
    previous_hash = None
    previous_height = None
    entries = args.block
    if args.manifest:
        manifest_text = sys.stdin.read() if args.manifest == '-' else Path(args.manifest).read_text()
        entries = [[str(item['height']), item['path']] for item in json.loads(manifest_text)]
    if not entries: parser.error('provide --block or --manifest')
    for height_text, path in sorted(entries, key=lambda item: int(item[0])):
        height = int(height_text)
        block = check_bitcoin_commitments(Path(path).read_bytes())
        if previous_height is None:
            if args.first_block_previous_hash is not None:
                if block.previous_hash != args.first_block_previous_hash:
                    raise ChainLinkageError(
                        f'raw block at height {height} does not link to the given previous hash'
                    )
            elif height != 0 or block.block_hash != args.genesis_hash:
                raise ValueError('raw C replay must start at configured regtest genesis')
        elif height != previous_height + 1 or block.previous_hash != previous_hash:
            raise ChainLinkageError(f'raw block linkage mismatch at height {height}')
        txs = []
        for tx_index, tx in enumerate(block.transactions):
            extracted = extract_transaction_payloads(
                tx.witnesses,
                [out.script for out in tx.outputs],
            )
            payloads = [payload.hex() for payload in extracted["payloads"]]
            txs.append({
                'txid': tx.txid, 'tx_index': tx_index,
                'inputs': [
                    {
                        'txid': txid,
                        'vout': vout,
                        'witness': [item.hex() for item in tx.witnesses[input_index]]
                        if input_index < len(tx.witnesses)
                        else [],
                    }
                    for input_index, (txid, vout) in enumerate(tx.inputs)
                ],
                'outputs': [{'sats': out.value, 'scriptHex': out.script.hex()} for out in tx.outputs],
                'zsat_payload_hex': payloads[0] if len(payloads) == 1 else None,
                'payload_count': len(payloads),
                **({'carrier_input_index': extracted['carrier_input_index']}
                   if extracted['carrier_input_index'] is not None else {}),
                **({'payload_rejection': extracted['payload_rejection']} if extracted['payload_rejection'] else {}),
            })
        blocks.append({
            'height': height,
            'block_hash': block.block_hash,
            'previous_hash': block.previous_hash,
            'transactions': txs,
        })
        previous_height, previous_hash = height, block.block_hash
    print(json.dumps({'blocks': blocks}, separators=(',', ':')))


if __name__ == '__main__':
    try:
        main()
    except ChainLinkageError as error:
        print(f'{CHAIN_LINKAGE_ERROR_PREFIX}{error}', file=sys.stderr)
        raise SystemExit(CHAIN_LINKAGE_EXIT_CODE)
