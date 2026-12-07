"""Research prototype for replaying a proposed Umbra mint envelope from raw blocks.

This is deliberately not a Bitcoin consensus validator or a Sapling verifier.
"""

from dataclasses import dataclass
from hashlib import sha256


class BlockError(ValueError):
    pass


class ProtocolError(ValueError):
    pass


def _dsha(data):
    return sha256(sha256(data).digest()).digest()


class _Reader:
    def __init__(self, data):
        self.data = data
        self.pos = 0

    def take(self, size):
        if size < 0 or self.pos + size > len(self.data):
            raise BlockError("truncated raw block")
        value = self.data[self.pos:self.pos + size]
        self.pos += size
        return value

    def compact(self):
        first = self.take(1)[0]
        if first < 253:
            return first
        size = {253: 2, 254: 4, 255: 8}[first]
        number = int.from_bytes(self.take(size), "little")
        if number < {2: 253, 4: 65536, 8: 4294967296}[size]:
            raise BlockError("non-canonical compact size")
        return number


@dataclass(frozen=True)
class Output:
    value: int
    script: bytes


@dataclass(frozen=True)
class Transaction:
    txid: str
    wtxid: str
    outputs: tuple[Output, ...]
    witnesses: tuple[tuple[bytes, ...], ...]
    size: int
    stripped_size: int
    inputs: tuple[tuple[str, int], ...] = ()

    @property
    def vsize(self):
        return (3 * self.stripped_size + self.size + 3) // 4


@dataclass(frozen=True)
class Block:
    block_hash: str
    previous_hash: str
    transactions: tuple[Transaction, ...]


@dataclass(frozen=True)
class MintResult:
    total_paid: int
    allocations: dict[str, int]
    accepted: int
    ignored: int


def _parse_transaction(reader):
    start = reader.pos
    version = reader.take(4)
    with_witness = reader.data[reader.pos:reader.pos + 2] == b"\x00\x01"
    if with_witness:
        reader.take(2)
    body_start = reader.pos
    input_count = reader.compact()
    if input_count == 0:
        raise BlockError("transaction has no inputs")
    inputs = []
    for _ in range(input_count):
        outpoint = reader.take(36)
        inputs.append((outpoint[:32][::-1].hex(), int.from_bytes(outpoint[32:], "little")))
        reader.take(reader.compact())
        reader.take(4)
    output_count = reader.compact()
    outputs = []
    for _ in range(output_count):
        value = int.from_bytes(reader.take(8), "little")
        script = reader.take(reader.compact())
        outputs.append(Output(value, script))
    body_end = reader.pos
    witnesses = []
    if with_witness:
        for _ in range(input_count):
            witnesses.append(tuple(reader.take(reader.compact()) for _ in range(reader.compact())))
    locktime = reader.take(4)
    raw = reader.data[start:reader.pos]
    stripped = version + reader.data[body_start:body_end] + locktime
    return Transaction(
        _dsha(stripped)[::-1].hex(),
        _dsha(raw)[::-1].hex(),
        tuple(outputs),
        tuple(witnesses),
        len(raw),
        len(stripped),
        tuple(inputs),
    )


def parse_block(raw):
    reader = _Reader(raw)
    header = reader.take(80)
    count = reader.compact()
    if count == 0:
        raise BlockError("block has no transactions")
    transactions = tuple(_parse_transaction(reader) for _ in range(count))
    if reader.pos != len(raw):
        raise BlockError("trailing bytes after block")
    layer = [bytes.fromhex(tx.txid)[::-1] for tx in transactions]
    while len(layer) > 1:
        if len(layer) & 1:
            layer.append(layer[-1])
        layer = [_dsha(layer[i] + layer[i + 1]) for i in range(0, len(layer), 2)]
    if layer[0] != header[36:68]:
        raise BlockError("transaction merkle root mismatch")
    return Block(_dsha(header)[::-1].hex(), header[4:36][::-1].hex(), transactions)


def check_bitcoin_commitments(raw):
    """Check header PoW, tx Merkle root, and BIP141 witness commitment.

    This does not replace Bitcoin Core's full consensus validation.
    """
    block = parse_block(raw)
    header = raw[:80]
    bits = int.from_bytes(header[72:76], "little")
    exponent, mantissa = bits >> 24, bits & 0x007fffff
    if bits & 0x00800000 or mantissa == 0 or exponent < 3 or exponent > 32:
        raise BlockError("invalid proof-of-work target")
    target = mantissa << (8 * (exponent - 3))
    if int.from_bytes(_dsha(header), "little") > target:
        raise BlockError("insufficient proof of work")
    has_witness = any(tx.witnesses for tx in block.transactions)
    if has_witness:
        commitment = None
        for output in block.transactions[0].outputs:
            if output.script.startswith(bytes.fromhex("6a24aa21a9ed")) and len(output.script) >= 38:
                commitment = output.script[6:38]
        if commitment is None:
            raise BlockError("missing witness commitment")
        coinbase_witness = block.transactions[0].witnesses
        if not coinbase_witness or len(coinbase_witness[0]) != 1 or len(coinbase_witness[0][0]) != 32:
            raise BlockError("invalid coinbase witness reserved value")
        layer = [b"\x00" * 32] + [bytes.fromhex(tx.wtxid)[::-1] for tx in block.transactions[1:]]
        while len(layer) > 1:
            if len(layer) & 1:
                layer.append(layer[-1])
            layer = [_dsha(layer[i] + layer[i + 1]) for i in range(0, len(layer), 2)]
        expected = _dsha(layer[0] + coinbase_witness[0][0])
        if commitment != expected:
            raise BlockError("witness commitment mismatch")
    return block


def _op_return_payload(script):
    if not script.startswith(b"\x6a") or len(script) < 2:
        return None
    opcode = script[1]
    if opcode <= 75:
        length, offset = opcode, 2
    elif opcode == 76 and len(script) >= 3:
        length, offset = script[2], 3
    else:
        return None
    if len(script) != offset + length:
        return None
    return script[offset:]


def _witness_payloads(tx):
    payloads = []
    for stack in tx.witnesses:
        if len(stack) < 2:
            continue
        if stack[-1].startswith(b"\x50"):
            stack = stack[:-1]
        if len(stack) < 2 or len(stack[-1]) < 33:
            continue
        script = stack[-2]
        envelope = extract_taproot_envelope_script(script)
        if envelope is not None:
            payloads.append(envelope)
            continue
        if not script.startswith(b"\x00\x63") or not script.endswith(b"\x68"):
            continue
        embedded = script[2:-1]
        if not embedded:
            continue
        opcode = embedded[0]
        if opcode <= 75:
            length, offset = opcode, 1
        elif opcode == 76 and len(embedded) >= 2:
            length, offset = embedded[1], 2
        elif opcode == 77 and len(embedded) >= 3:
            length, offset = int.from_bytes(embedded[1:3], "little"), 3
        else:
            continue
        if len(embedded) == offset + length:
            payloads.append(embedded[offset:])
    return payloads


def extract_taproot_envelope_script(script):
    """Extract concatenated data pushes from `<xonly> CHECKSIG FALSE IF ... ENDIF`."""
    if len(script) < 36 or script[0] != 32 or script[33:36] != b"\xac\x00\x63":
        return None
    pos, chunks = 36, []
    while pos < len(script):
        opcode = script[pos]
        pos += 1
        if opcode == 0x68:
            if pos == len(script):
                payload = b"".join(chunks)
                return payload if payload.startswith((b"UMBR", b"UMB0", b"UMBT")) else None
            return None
        if 1 <= opcode <= 75:
            length = opcode
        elif opcode == 0x4C and pos < len(script):
            length = script[pos]
            pos += 1
        elif opcode == 0x4D and pos + 2 <= len(script):
            length = int.from_bytes(script[pos:pos + 2], "little")
            pos += 2
        else:
            return None
        if length > 520 or pos + length > len(script):
            return None
        chunks.append(script[pos:pos + length])
        pos += length
    return None


def _allocate(weights, supply):
    total = sum(weights.values())
    if total == 0:
        return {}
    allocation = {key: supply * weight // total for key, weight in weights.items()}
    remainder = supply - sum(allocation.values())
    # Lexicographic remainder rule gives every independent implementation the same answer.
    for key in sorted(weights)[:remainder]:
        allocation[key] += 1
    return allocation


def replay_mints(
    blocks,
    vault_script,
    start_height,
    end_height,
    supply,
    min_payment=10000,
    *,
    assume_valid_bitcoin=False,
    allow_incomplete=False,
):
    if not 0 <= start_height < end_height or supply <= 0:
        raise ValueError("invalid mint parameters")
    weights = {}
    bonus_weights = {}
    accepted = ignored = 0
    seen_notes = set()
    seen_heights = set()
    previous_height = previous_hash = None
    for height, raw in blocks:
        if height in seen_heights:
            raise ProtocolError("duplicate block height")
        seen_heights.add(height)
        parsed = parse_block(raw) if assume_valid_bitcoin else check_bitcoin_commitments(raw)
        if not assume_valid_bitcoin and previous_height is not None:
            if height != previous_height + 1 or parsed.previous_hash != previous_hash:
                raise BlockError("blocks are not a contiguous chain")
        previous_height, previous_hash = height, parsed.block_hash
        if not start_height <= height < end_height:
            continue
        for tx in parsed.transactions:
            payloads = [p for out in tx.outputs if (p := _op_return_payload(out.script)) and p.startswith(b"UMBR")]
            payloads.extend(p for p in _witness_payloads(tx) if p.startswith(b"UMBR"))
            if not payloads:
                continue
            if len(payloads) != 1:
                raise ProtocolError("multiple Umbra records in transaction")
            payload = payloads[0]
            if len(payload) < 5:
                raise ProtocolError("truncated Umbra record")
            if payload[4] == 2:
                raise ProtocolError("Sapling proof verifier is not implemented; private spend rejected")
            if payload[4] != 1 or len(payload) != 69:
                raise ProtocolError("unknown or malformed Umbra mint record")
            note = payload[5:37]
            if note in seen_notes:
                raise ProtocolError("duplicate mint note commitment")
            payment = sum(out.value for out in tx.outputs if out.script == vault_script)
            if payment < min_payment:
                ignored += 1
                continue
            seen_notes.add(note)
            weights[note.hex()] = payment
            referral = payload[37:69]
            beneficiary = note if referral == b"\x00" * 32 else referral
            bonus_weights[beneficiary.hex()] = bonus_weights.get(beneficiary.hex(), 0) + payment
            accepted += 1
    if not allow_incomplete and any(height not in seen_heights for height in range(start_height, end_height)):
        raise ProtocolError("mint window is incomplete")
    payer_supply = supply * 9 // 10
    payer_allocations = _allocate(weights, payer_supply)
    bonus_allocations = _allocate(bonus_weights, supply - payer_supply)
    allocations = dict(payer_allocations)
    for key, amount in bonus_allocations.items():
        allocations[key] = allocations.get(key, 0) + amount
    return MintResult(sum(weights.values()), allocations, accepted, ignored)
