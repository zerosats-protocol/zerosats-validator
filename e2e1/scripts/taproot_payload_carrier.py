"""Build and sign a minimal BIP341 script-path reveal carrying a ZSAT payload."""

from embit import compact, ec, hashes, script, transaction
from embit.util import secp256k1

LEAF_VERSION = 0xC0
MAX_PUSH_BYTES = 520
MAX_WITNESS_PAYLOAD_CHUNKS = 180
MAX_WITNESS_PAYLOAD_CHUNK_SIZE = 80


def push_data(data):
    data = bytes(data)
    size = len(data)
    if size == 0:
        return b"\x00"
    if size <= 75:
        return bytes([size]) + data
    if size <= 0xFF:
        return b"\x4c" + bytes([size]) + data
    if size <= 0xFFFF:
        return b"\x4d" + size.to_bytes(2, "little") + data
    raise ValueError("tapscript push exceeds PUSHDATA2 limit")


def build_payload_leaf(payload, signing_pubkey_x):
    payload = bytes(payload)
    signing_pubkey_x = bytes(signing_pubkey_x)
    if len(signing_pubkey_x) != 32:
        raise ValueError("tapscript signing key must be x-only 32-byte public key")
    chunks = [payload[i:i + MAX_PUSH_BYTES] for i in range(0, len(payload), MAX_PUSH_BYTES)]
    body = b"".join(push_data(chunk) for chunk in chunks)
    # CHECKSIG succeeds; FALSE IF skips all pushed payload bytes at execution.
    return script.Script(b"\x20" + signing_pubkey_x + b"\xac\x00\x63" + body + b"\x68")


def build_taproot_payload_output(internal_secret, payload, signing_pubkey_x):
    internal = ec.PrivateKey(bytes(internal_secret))
    leaf = build_payload_leaf(payload, signing_pubkey_x)
    leaf_hash = hashes.tagged_hash("TapLeaf", bytes([LEAF_VERSION]) + compact.to_bytes(len(leaf.data)) + leaf.data)
    internal_pub = internal.sec()
    even_secret = internal.secret if internal_pub[0] == 0x02 else secp256k1.ec_privkey_negate(internal.secret)
    tweak = hashes.tagged_hash("TapTweak", internal.xonly() + leaf_hash)
    tweaked_secret = secp256k1.ec_privkey_add(even_secret, tweak)
    output_pub = ec.PrivateKey(tweaked_secret).sec()
    script_pubkey = script.Script(b"\x51\x20" + output_pub[1:])
    control = bytes([LEAF_VERSION | (output_pub[0] & 1)]) + internal.xonly()
    return {
        "leaf_script": leaf,
        "leaf_hash": leaf_hash,
        "script_pubkey": script_pubkey,
        "control_block": control,
        "output_key_x": output_pub[1:],
    }


def build_witness_payload_leaf(signing_pubkey_x, max_chunks=MAX_WITNESS_PAYLOAD_CHUNKS):
    """Fixed Tapscript leaf: drop bounded witness data, then verify its signer."""
    signing_pubkey_x = bytes(signing_pubkey_x)
    if len(signing_pubkey_x) != 32: raise ValueError('tapscript signing key must be x-only 32-byte public key')
    if not 1 <= max_chunks <= 200: raise ValueError('witness payload chunk count must be between 1 and 200')
    return script.Script(b'\x75' * max_chunks + b'\x20' + signing_pubkey_x + b'\xac')


def build_taproot_witness_payload_output(internal_secret, signing_pubkey_x, max_chunks=MAX_WITNESS_PAYLOAD_CHUNKS):
    internal = ec.PrivateKey(bytes(internal_secret))
    leaf = build_witness_payload_leaf(signing_pubkey_x, max_chunks)
    leaf_hash = hashes.tagged_hash('TapLeaf', bytes([LEAF_VERSION]) + compact.to_bytes(len(leaf.data)) + leaf.data)
    internal_pub = internal.sec()
    even_secret = internal.secret if internal_pub[0] == 0x02 else secp256k1.ec_privkey_negate(internal.secret)
    tweak = hashes.tagged_hash('TapTweak', internal.xonly() + leaf_hash)
    tweaked_secret = secp256k1.ec_privkey_add(even_secret, tweak)
    output_pub = ec.PrivateKey(tweaked_secret).sec()
    return {
        'leaf_script':leaf, 'leaf_hash':leaf_hash,
        'script_pubkey':script.Script(b'\x51\x20' + output_pub[1:]),
        'control_block':bytes([LEAF_VERSION | (output_pub[0] & 1)]) + internal.xonly(),
        'output_key_x':output_pub[1:],
    }


def encode_witness_payload(payload, max_chunks=MAX_WITNESS_PAYLOAD_CHUNKS):
    payload = bytes(payload)
    encoded = len(payload).to_bytes(4, 'little') + payload
    capacity = max_chunks * MAX_WITNESS_PAYLOAD_CHUNK_SIZE
    if len(encoded) > capacity: raise ValueError(f'witness payload exceeds {capacity - 4} bytes')
    encoded += bytes(capacity - len(encoded))
    return [encoded[i:i + MAX_WITNESS_PAYLOAD_CHUNK_SIZE] for i in range(0, capacity, MAX_WITNESS_PAYLOAD_CHUNK_SIZE)]


def extract_witness_payload(witness):
    if len(witness) < 4: return None
    leaf = bytes(witness[-2])
    if len(leaf) < 34 or leaf[-34] != 0x20 or leaf[-1] != 0xac: return None
    prefix = leaf[:-34]
    if not prefix or any(op != 0x75 for op in prefix): return None
    count = len(prefix)
    if len(witness) != count + 3: return None
    chunks = [bytes(item) for item in witness[1:-2]]
    if any(len(item) > MAX_WITNESS_PAYLOAD_CHUNK_SIZE for item in chunks): return None
    data = b''.join(chunks)
    if len(data) < 4: return None
    size = int.from_bytes(data[:4], 'little')
    if size > len(data) - 4 or any(data[4 + size:]): return None
    return data[4:4 + size]


def sign_taproot_witness_payload_spend(tx, input_index, prev_scripts, prev_values, leaf_script, control_block, signing_secret, payload, max_chunks=MAX_WITNESS_PAYLOAD_CHUNKS):
    if len(prev_scripts) != len(tx.vin) or len(prev_values) != len(tx.vin): raise ValueError('every taproot input needs its prevout script and value')
    key = ec.PrivateKey(bytes(signing_secret))
    message = tx.sighash_taproot(input_index, [x if isinstance(x, script.Script) else script.Script(bytes(x)) for x in prev_scripts], [int(x) for x in prev_values],
        sighash=transaction.SIGHASH.DEFAULT, ext_flag=1, script=leaf_script, leaf_version=LEAF_VERSION)
    signature = key.schnorr_sign(message).serialize()
    chunks = encode_witness_payload(payload, max_chunks)
    tx.vin[input_index].witness = transaction.Witness([signature, *chunks, leaf_script.data, bytes(control_block)])
    return signature


def sign_taproot_payload_spend(tx, input_index, prev_scripts, prev_values, leaf_script, control_block, signing_secret):
    if len(prev_scripts) != len(tx.vin) or len(prev_values) != len(tx.vin):
        raise ValueError("every taproot input needs its prevout script and value")
    key = ec.PrivateKey(bytes(signing_secret))
    message = tx.sighash_taproot(
        input_index,
        [script.Script(bytes(x)) for x in prev_scripts],
        [int(x) for x in prev_values],
        sighash=transaction.SIGHASH.DEFAULT,
        ext_flag=1,
        script=leaf_script,
        leaf_version=LEAF_VERSION,
    )
    signature = key.schnorr_sign(message).serialize()
    tx.vin[input_index].witness = transaction.Witness([signature, leaf_script.data, bytes(control_block)])
    return signature
