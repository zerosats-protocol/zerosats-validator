import json
import unittest
import sys
from pathlib import Path

from embit import ec

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parents[3]))

from scripts.taproot_payload_carrier import (build_payload_leaf, build_taproot_payload_output,
    build_taproot_witness_payload_output, build_witness_payload_leaf, encode_witness_payload,
    sign_taproot_witness_payload_spend, extract_witness_payload)
from scripts.extract_chain_transactions import (
    is_claim_payload,
    CLAIM_PAYLOAD_REJECTION_OUTSIDE_LEAF,
    CLAIM_PAYLOAD_REJECTION_WITNESS_SHAPE,
    MINT_PAYLOAD_REJECTION_OUTSIDE_LEAF,
    extract_transaction_payloads,
    taproot_payload,
)
from scripts.extract_mint_blocks import extract_mint_payloads, mint_rows_for_transaction
from embit import script, transaction


class TaprootPayloadCarrierTests(unittest.TestCase):
    def test_mint_type_is_recognized_before_rule_version_validation(self):
        unsupported_rule_version_mint = b'ZSAT' + bytes([1, 2, 0, 1, 0xaa])
        signer = ec.PrivateKey((2).to_bytes(32, 'big'))
        leaf = build_payload_leaf(unsupported_rule_version_mint, signer.xonly()).data
        control = b'\xc0' + b'\x22' * 32
        extracted = extract_mint_payloads([[b'\x01' * 64, leaf, control]], [b'\x51\x02\x4e\x73'])
        self.assertEqual(extracted['payloads'], [unsupported_rule_version_mint])

    def test_claim_recognition_reads_the_type_byte_not_the_rule_version(self):
        claim = b'ZSAT' + bytes([1, 1, 0, 6]) + b'\xaa' * 8
        self.assertTrue(is_claim_payload(claim))
        for type_id in (1, 2, 3, 4):
            rule_version_six = b'ZSAT' + bytes([1, 6, 0, type_id]) + b'\xaa' * 8
            self.assertFalse(is_claim_payload(rule_version_six))
        self.assertFalse(is_claim_payload(b'ZSAT' + bytes([1, 6])))
        # The legacy head (type 6 at byte 5, CLAIM version at byte 6) is still recognized.
        self.assertTrue(is_claim_payload(b'ZSAT' + bytes([1, 6, 3]) + b'claim-inline'))

    def test_shared_carrier_vectors_include_payload_indexes(self):
        vector_path = Path(__file__).parent / 'vectors' / 'carrier-witness-vectors.json'
        vectors = json.loads(vector_path.read_text())['vectors']
        for vector in vectors:
            witnesses = [[bytes.fromhex(item) for item in witness] for witness in vector['witnesses']]
            extracted = extract_transaction_payloads(witnesses, [b'\x51\x02\x4e\x73'])
            expected_index = None
            if len(vector['payloads']) == 1:
                expected_index = vector['inlineCarrierByInput'].index(True)
            self.assertEqual([payload.hex() for payload in extracted['payloads']], vector['payloads'])
            self.assertEqual(extracted['payload_rejection'], vector['payloadRejection'])
            self.assertEqual(extracted['carrier_input_index'], expected_index)

    def test_relay_carrier_sweep_without_p2a_carries_no_payload_and_no_rejection(self):
        # RB4: the node sweeps an expired relay carrier through its payload leaf with no P2A output. The extractor
        # reads inline leaf payloads only next to a P2A, so the sweep is not a ZSAT transaction at all.
        transfer = b'ZSAT' + bytes([1, 1, 0, 3]) + b'\xaa' * 64
        signer = ec.PrivateKey((2).to_bytes(32, 'big'))
        leaf = build_payload_leaf(transfer, signer.xonly()).data
        control = b'\xc0' + b'\x22' * 32
        sweep_witness = [b'\x01' * 64, leaf, control]
        wallet_output = b'\x00\x14' + b'\x33' * 20
        swept = extract_transaction_payloads([sweep_witness], [wallet_output])
        self.assertEqual(swept, {
            'payloads': [],
            'payload_rejection': None,
            'has_mint_payload': False,
            'carrier_input_index': None,
        })
        # The same witness next to a P2A output is the relay's reveal and does carry the payload.
        revealed = extract_transaction_payloads([sweep_witness], [wallet_output, b'\x51\x02\x4e\x73'])
        self.assertEqual(revealed['payloads'], [transfer])
        self.assertEqual(revealed['carrier_input_index'], 0)

    def test_payload_is_revealed_from_the_tapleaf_after_data_branch_is_skipped(self):
        payload = b'ZSAT' + bytes(range(256)) * 3
        signer = ec.PrivateKey((2).to_bytes(32, 'big'))
        leaf = build_payload_leaf(payload, signer.xonly())
        self.assertEqual(taproot_payload(leaf.data), payload)

    def test_taproot_commitment_returns_matching_control_block_and_p2tr_script(self):
        payload = b'ZSATmarket-event'
        signer = ec.PrivateKey((2).to_bytes(32, 'big'))
        commitment = build_taproot_payload_output((1).to_bytes(32, 'big'), payload, signer.xonly())
        self.assertEqual(commitment['script_pubkey'].data[:2], b'\x51\x20')
        self.assertEqual(len(commitment['control_block']), 33)
        self.assertEqual(commitment['control_block'][0] & 0xfe, 0xc0)
        self.assertEqual(taproot_payload(commitment['leaf_script'].data), payload)

    def test_formal_extractor_rejects_claim_payload_in_annex_even_with_inline_payload(self):
        annex_payload = b'ZSAT' + bytes([1, 6, 3]) + b'claim-annex'
        inline_payload = b'ZSAT' + bytes([1, 6, 3]) + b'claim-inline'
        signer = ec.PrivateKey((2).to_bytes(32, 'big'))
        inline_leaf = build_payload_leaf(inline_payload, signer.xonly()).data
        witnesses = [
            [b'\x01' * 64, b'\x50' + annex_payload],
            [b'\x01' * 64, inline_leaf, b'\xc0' + b'\x22' * 32],
        ]

        extracted = extract_transaction_payloads(witnesses, [b'\x51\x02\x4e\x73'])

        self.assertEqual(extracted['payload_rejection'], CLAIM_PAYLOAD_REJECTION_OUTSIDE_LEAF)
        self.assertEqual(extracted['payloads'], [inline_payload])

    def test_formal_extractor_rejects_claim_payload_in_witness_drop_carrier(self):
        payload = b'ZSAT' + bytes([1, 6, 3]) + b'claim-witness'
        signer = ec.PrivateKey((2).to_bytes(32, 'big'))
        leaf = build_witness_payload_leaf(signer.xonly())
        witness = [b'\x01' * 64, *encode_witness_payload(payload), leaf.data, b'\xc0' + b'\x22' * 32]

        extracted = extract_transaction_payloads([witness], [b'\x51\x02\x4e\x73'])

        self.assertEqual(extracted['payload_rejection'], CLAIM_PAYLOAD_REJECTION_OUTSIDE_LEAF)
        self.assertEqual(extracted['payloads'], [])

    def test_formal_extractor_rejects_inline_claim_with_wrong_witness_shape(self):
        payload = b'ZSAT' + bytes([1, 6, 3]) + b'claim-inline'
        signer = ec.PrivateKey((2).to_bytes(32, 'big'))
        leaf = build_payload_leaf(payload, signer.xonly()).data

        extracted = extract_transaction_payloads(
            [[b'\x01' * 64, b'extra', leaf, b'\xc0' + b'\x22' * 32]],
            [b'\x51\x02\x4e\x73'],
        )

        self.assertEqual(extracted['payload_rejection'], CLAIM_PAYLOAD_REJECTION_WITNESS_SHAPE)
        self.assertEqual(extracted['payloads'], [])

    def test_formal_extractor_accepts_inline_mint_and_rejects_annex_and_witness_drop(self):
        payload = b'ZSAT' + bytes([1, 1, 0, 1]) + b'mint'
        signer = ec.PrivateKey((2).to_bytes(32, 'big'))
        inline_leaf = build_payload_leaf(payload, signer.xonly()).data
        inline = extract_transaction_payloads(
            [[b'\x01' * 64, inline_leaf, b'\xc0' + b'\x22' * 32]], [b'\x51\x02\x4e\x73']
        )
        self.assertEqual(
            inline,
            {
                'payloads': [payload],
                'payload_rejection': None,
                'has_mint_payload': True,
                'carrier_input_index': 0,
            },
        )

        annex = extract_transaction_payloads(
            [[b'\x01' * 64, inline_leaf, b'\xc0' + b'\x22' * 32, b'\x50' + payload]],
            [b'\x51\x02\x4e\x73'],
        )
        self.assertEqual(annex['payload_rejection'], MINT_PAYLOAD_REJECTION_OUTSIDE_LEAF)

        leaf = build_witness_payload_leaf(signer.xonly())
        witness_drop = extract_transaction_payloads(
            [[b'\x01' * 64, *encode_witness_payload(payload), leaf.data, b'\xc0' + b'\x22' * 32]],
            [b'\x51\x02\x4e\x73'],
        )
        self.assertEqual(witness_drop['payload_rejection'], MINT_PAYLOAD_REJECTION_OUTSIDE_LEAF)
        self.assertEqual(witness_drop['payloads'], [])

    def test_mint_rows_carry_the_transaction_rejection_from_another_input(self):
        mint = b'ZSAT' + bytes([1, 1, 0, 1, 0xaa])
        claim = b'ZSAT' + bytes([1, 1, 0, 6, 0xbb])
        signer = ec.PrivateKey((2).to_bytes(32, 'big'))
        control = b'\xc0' + b'\x22' * 32
        extracted = extract_transaction_payloads(
            [
                [b'\x01' * 64, build_payload_leaf(mint, signer.xonly()).data, control],
                [b'\x01' * 64, b'\x00', build_payload_leaf(claim, signer.xonly()).data, control],
            ],
            [b'\x51\x02\x4e\x73'],
        )
        rows = mint_rows_for_transaction(
            7, 'aa' * 32, 2, 'bb' * 32, 123, [], [{'sats': 240, 'scriptHex': '51024e73'}], extracted
        )
        self.assertEqual(extracted['payload_rejection'], CLAIM_PAYLOAD_REJECTION_WITNESS_SHAPE)
        self.assertEqual([row['payload_hex'] for row in rows], [mint.hex()])
        self.assertEqual(rows[0]['payload_rejection'], CLAIM_PAYLOAD_REJECTION_WITNESS_SHAPE)
        self.assertEqual(rows[0]['carrier_input_index'], 0)

    def test_formal_extractor_rejects_any_outside_leaf_payload_next_to_an_inline_claim(self):
        claim = b'ZSAT' + bytes([1, 1, 0, 6, 0xbb])
        listing = b'ZSAT' + bytes([1, 1, 0, 3, 0xcc])
        signer = ec.PrivateKey((2).to_bytes(32, 'big'))
        control = b'\xc0' + b'\x22' * 32
        extracted = extract_transaction_payloads(
            [
                [b'\x01' * 64, build_payload_leaf(claim, signer.xonly()).data, control],
                [b'\x01' * 64, build_payload_leaf(claim, signer.xonly()).data, control, b'\x50' + listing],
            ],
            [b'\x51\x02\x4e\x73'],
        )
        self.assertEqual(extracted['payload_rejection'], CLAIM_PAYLOAD_REJECTION_OUTSIDE_LEAF)

    def test_legacy_json_payload_is_not_a_protocol_payload_inline_or_in_an_annex(self):
        legacy = b'{"type": "TRANSFER", "version": 1}'
        signer = ec.PrivateKey((2).to_bytes(32, 'big'))
        control = b'\xc0' + b'\x22' * 32
        inline = extract_transaction_payloads(
            [[b'\x01' * 64, build_payload_leaf(legacy, signer.xonly()).data, control]], [b'\x51\x02\x4e\x73']
        )
        annex = extract_transaction_payloads(
            [[b'\x01' * 64, b'\x20' + b'\x33' * 32 + b'\xac', control, b'\x50' + legacy]], [b'\x51\x02\x4e\x73']
        )
        self.assertEqual((inline['payloads'], inline['payload_rejection']), ([], None))
        self.assertEqual((annex['payloads'], annex['payload_rejection']), ([], None))

    def test_mint_extractor_ignores_a_transaction_with_two_inline_payloads_like_the_market_extractor(self):
        mint = b'ZSAT' + bytes([1, 1, 0, 1, 0xaa])
        listing = b'ZSAT' + bytes([1, 1, 0, 3, 0xbb])
        signer = ec.PrivateKey((2).to_bytes(32, 'big'))
        control = b'\xc0' + b'\x22' * 32
        witnesses = [
            [b'\x01' * 64, build_payload_leaf(mint, signer.xonly()).data, control],
            [b'\x01' * 64, build_payload_leaf(listing, signer.xonly()).data, control],
        ]
        market = extract_transaction_payloads(witnesses, [b'\x51\x02\x4e\x73'])
        minted = extract_mint_payloads(witnesses, [b'\x51\x02\x4e\x73'])
        self.assertEqual((len(market['payloads']), market['carrier_input_index']), (2, None))
        self.assertEqual(minted['payloads'], [])

    def test_fixed_tapscript_leaf_carries_variable_payload_in_bounded_witness_items(self):
        signing_secret = (2).to_bytes(32, 'big')
        signing_key = ec.PrivateKey(signing_secret)
        carrier = build_taproot_witness_payload_output((3).to_bytes(32, 'big'), signing_key.sec()[1:])
        tx = transaction.Transaction(
            2,
            [transaction.TransactionInput(b'\x11' * 32, 0)],
            [transaction.TransactionOutput(900, script.Script(b'\x51\x20' + b'\x22' * 32))],
        )
        payload = b'ZSAT' + bytes([1, 6, 1]) + bytes(range(256)) * 4
        sign_taproot_witness_payload_spend(
            tx,
            0,
            [carrier['script_pubkey']],
            [1000],
            carrier['leaf_script'],
            carrier['control_block'],
            signing_secret,
            payload,
        )
        self.assertEqual(extract_witness_payload(tx.vin[0].witness.items), payload)


if __name__ == '__main__':
    unittest.main()
