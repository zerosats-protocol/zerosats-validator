#!/usr/bin/env python3
"""Independent implementation of the M6 wallet-derived node signing key (ENCODING.md "Wallet-derived node signing
keys"), with Python hmac/hashlib and embit's secp256k1. Writes fixtures/node-sign-key-vectors.json, which
test/node-key-derivation.test.mjs checks the JavaScript implementation against.

    python3 scripts/generate_node_sign_key_vectors.py      (in e2e1, with the e2e1/requirements.txt environment)
"""
import hashlib
import hmac
import json
import os
import unicodedata

from embit import bech32, ec

ORDER = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141
DOMAIN = b"ZSAT-NODE-SIGN-v1\x00"
NETWORKS = ["mainnet", "signet", "regtest", "rehearsal"]
INDEXES = [0, 1, 2, 2**31 - 1]
SEED_HEX = "5a" * 16 + "a5" * 16
# A BIP-137 compact signature shape: header 31, then r || s = bytes 1..64 (as in scripts/browser-runtime-cases.mjs).
SIGNATURE = bytes([31] + list(range(1, 65)))
ACTIVATION_CODE_HRP = {
    "mainnet": "zsnodesecret",
    "signet": "tzsnodesecret",
    "regtest": "rzsnodesecret",
    "rehearsal": "pzsnodesecret",
}
OUTPUT = os.path.join(os.path.dirname(__file__), "..", "fixtures", "node-sign-key-vectors.json")


def _salsa20_8(block):
    """Salsa20/8 core over 16 little-endian words (RFC 7914 section 3)."""
    x = list(block)
    mask = 0xFFFFFFFF

    def rotl(value, count):
        return ((value << count) & mask) | (value >> (32 - count))

    for _ in range(4):
        for a, b, c, d in ((0, 4, 8, 12), (5, 9, 13, 1), (10, 14, 2, 6), (15, 3, 7, 11)):
            x[b] ^= rotl((x[a] + x[d]) & mask, 7)
            x[c] ^= rotl((x[b] + x[a]) & mask, 9)
            x[d] ^= rotl((x[c] + x[b]) & mask, 13)
            x[a] ^= rotl((x[d] + x[c]) & mask, 18)
        for a, b, c, d in ((0, 1, 2, 3), (5, 6, 7, 4), (10, 11, 8, 9), (15, 12, 13, 14)):
            x[b] ^= rotl((x[a] + x[d]) & mask, 7)
            x[c] ^= rotl((x[b] + x[a]) & mask, 9)
            x[d] ^= rotl((x[c] + x[b]) & mask, 13)
            x[a] ^= rotl((x[d] + x[c]) & mask, 18)
    return [(x[i] + block[i]) & mask for i in range(16)]


def _block_mix(words, r):
    previous = words[-16:]
    even, odd = [], []
    for index in range(2 * r):
        previous = _salsa20_8([previous[i] ^ words[16 * index + i] for i in range(16)])
        (even if index % 2 == 0 else odd).extend(previous)
    return even + odd


def scrypt(password, salt, n, r, p, dklen):
    """RFC 7914 scrypt in plain Python (this interpreter's hashlib has no scrypt); slow but independent."""
    blocks = hashlib.pbkdf2_hmac("sha256", password, salt, 1, p * 128 * r)
    output = bytearray()
    for part in range(p):
        chunk = blocks[part * 128 * r : (part + 1) * 128 * r]
        x = [int.from_bytes(chunk[i : i + 4], "little") for i in range(0, len(chunk), 4)]
        table = []
        for _ in range(n):
            table.append(x)
            x = _block_mix(x, r)
        for _ in range(n):
            j = x[-16] % n
            x = _block_mix([a ^ b for a, b in zip(x, table[j])], r)
        output += b"".join(word.to_bytes(4, "little") for word in x)
    return hashlib.pbkdf2_hmac("sha256", password, bytes(output), 1, dklen)


def node_secret(seed, network, index):
    message = DOMAIN + network.encode("ascii") + b"\x00" + index.to_bytes(4, "little")
    digest = hmac.new(seed, message, hashlib.sha256).digest()
    return int.from_bytes(digest, "big") % (ORDER - 1) + 1


def public_key(secret):
    key = ec.PrivateKey(secret.to_bytes(32, "big"))
    return key.xonly().hex(), key.get_public_key().sec()[0] == 3


def seed_from_signature(signature, passphrase):
    sig_key = hashlib.sha256(b"ZSAT-SIG-v1" + signature[1:]).digest()
    if passphrase == "":
        return hmac.new(sig_key, b"ZSAT-SEED-v1", hashlib.sha256).digest()
    stretched = scrypt(unicodedata.normalize("NFKC", passphrase).encode("utf-8"), sig_key, 2**15, 8, 4, 32)
    return hmac.new(sig_key, b"ZSAT-SEED-PW-scrypt-v1" + stretched, hashlib.sha256).digest()


def activation_code(network, index, secret):
    data = bytes([1]) + index.to_bytes(4, "little") + secret.to_bytes(32, "big")
    return bech32.bech32_encode(
        bech32.Encoding.BECH32M, ACTIVATION_CODE_HRP[network], bech32.convertbits(data, 8, 5, True)
    )


def vector(seed, network, index):
    secret = node_secret(seed, network, index)
    pubkey, odd_y = public_key(secret)
    return {
        "network": network,
        "nodeIndex": index,
        "secretHex": format(secret, "064x"),
        "publicKeyHex": pubkey,
        "oddY": odd_y,
        "activationCode": activation_code(network, index, secret),
    }


def main():
    seed = bytes.fromhex(SEED_HEX)
    vectors = [vector(seed, network, index) for network in NETWORKS for index in INDEXES]
    if not any(entry["oddY"] for entry in vectors) or all(entry["oddY"] for entry in vectors):
        raise SystemExit("vectors must include both even and odd Y")
    from_signature = []
    for passphrase in ["", "correct horse"]:
        wallet_seed = seed_from_signature(SIGNATURE, passphrase)
        from_signature.append(
            {"passphrase": passphrase, "seedHex": wallet_seed.hex(), **vector(wallet_seed, "signet", 0)}
        )
    document = {
        "description": "M6 wallet-derived node signing keys, generated by scripts/generate_node_sign_key_vectors.py",
        "domain": "ZSAT-NODE-SIGN-v1\\0",
        "seedHex": SEED_HEX,
        "vectors": vectors,
        "signatureHex": SIGNATURE.hex(),
        "fromSignature": from_signature,
    }
    with open(OUTPUT, "w", encoding="utf-8") as handle:
        json.dump(document, handle, indent=2)
        handle.write("\n")


if __name__ == "__main__":
    main()
