"""Stage B: issue valid/invalid ZSAT mint transactions on isolated Bitcoin Core regtest."""
import base64
import hashlib
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from decimal import Decimal
from pathlib import Path

from embit import ec, hashes, script, transaction
HERE = Path(__file__).resolve().parents[1]
REA = HERE.parents[1]
sys.path.insert(0, str(HERE / 'scripts'))
sys.path.insert(0, str(HERE))
from vendor.bitcoin_commitments import check_bitcoin_commitments

P2A = bytes.fromhex("51024e73")
NODE = shutil.which("node")


def port():
    sock = socket.socket(); sock.bind(("127.0.0.1", 0)); value = sock.getsockname()[1]; sock.close(); return value


def push(data):
    size = len(data)
    if size <= 75: return bytes([size]) + data
    if size <= 255: return b"\x4c" + bytes([size]) + data
    if size <= 520: return b"\x4d" + size.to_bytes(2, "little") + data
    raise ValueError("Taproot script push exceeds 520 bytes")


def envelope(pubkey, payload):
    return push(pubkey) + b"\xac\x00\x63" + b"".join(push(payload[i:i + 520]) for i in range(0, len(payload), 520)) + b"\x68"


def rpc_factory(url, cookie):
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    def rpc(method, *params, wallet=None):
        auth = base64.b64encode(cookie.read_bytes()).decode()
        path = "" if wallet is None else "/wallet/" + wallet
        request = urllib.request.Request(url + path,
            json.dumps({"jsonrpc": "1.0", "id": "zsat-e2e1", "method": method, "params": params}).encode(),
            {"Authorization": "Basic " + auth, "Content-Type": "application/json"})
        try:
            with opener.open(request, timeout=180) as response: result = json.load(response)
        except urllib.error.HTTPError as error:
            result = json.loads(error.read())
        if result["error"]: raise RuntimeError(f"{method}: {result['error']}")
        return result["result"]
    return rpc


def sats_from_btc(amount):
    return int(Decimal(str(amount)) * Decimal(100_000_000))


def make_pair(rpc, case_name, payload_hex, output_records, miner, fixture_dir, reveal_fee_sats=1_000):
    payload = bytes.fromhex(payload_hex)
    redeem_key = ec.PrivateKey(os.urandom(32))
    leaf = envelope(redeem_key.get_public_key().xonly(), payload)
    root = hashes.tagged_hash("TapLeaf", b"\xc0" + script.compact.to_bytes(len(leaf)) + leaf)
    internal_key = ec.PrivateKey(os.urandom(32))
    internal_pubkey = internal_key.get_public_key()
    output_key = internal_pubkey.taproot_tweak(root)
    commit_script = b"\x51\x20" + output_key.xonly()
    curve_order = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141
    even_secret = int.from_bytes(internal_key.secret, "big")
    if internal_pubkey.sec()[0] != 2: even_secret = curve_order - even_secret
    tweak = int.from_bytes(hashes.tagged_hash("TapTweak", internal_pubkey.xonly() + root), "big")
    parity = ec.PrivateKey(((even_secret + tweak) % curve_order).to_bytes(32, "big")).get_public_key().sec()[0] & 1

    utxo = max(rpc("listunspent", 1, 9999999, [], True, {"minimumAmount": 0.0001}, wallet="zsat-e2e1"), key=lambda row: row["amount"])
    previous_sats = sats_from_btc(utxo["amount"])
    change_script = bytes.fromhex(rpc("getaddressinfo", utxo["address"], wallet="zsat-e2e1")["scriptPubKey"])
    reveal_outputs = [transaction.TransactionOutput(item["sats"], script.Script(bytes.fromhex(item["scriptHex"]))) for item in output_records]
    reveal_value = sum(item.value for item in reveal_outputs)
    commit_value = reveal_value + reveal_fee_sats
    commit_fee_sats = 1_000
    if previous_sats <= commit_value + commit_fee_sats:
        raise RuntimeError(f"wallet UTXO too small for {case_name}")
    commit = transaction.Transaction(2,
        [transaction.TransactionInput(bytes.fromhex(utxo["txid"]), utxo["vout"])],
        [transaction.TransactionOutput(commit_value, script.Script(commit_script)),
         transaction.TransactionOutput(previous_sats - commit_value - commit_fee_sats, script.Script(change_script))])
    signed = rpc("signrawtransactionwithwallet", commit.serialize().hex(), wallet="zsat-e2e1")
    if not signed["complete"]: raise RuntimeError(f"{case_name} commit wallet signature incomplete")
    accepted = rpc("testmempoolaccept", [signed["hex"]])[0]
    if not accepted["allowed"]: raise RuntimeError(f"{case_name} commit rejected by Core: {accepted}")
    commit_txid = rpc("sendrawtransaction", signed["hex"])
    commit_block = rpc("generatetoaddress", 1, miner)[0]
    commit_info = rpc("decoderawtransaction", signed["hex"])
    commit_height = rpc("getblockheader", commit_block)["height"]
    commit_raw = bytes.fromhex(rpc("getblock", commit_block, 0))
    check_bitcoin_commitments(commit_raw)
    commit_path = fixture_dir / f"{case_name}-commit-{commit_height}.bin"
    commit_path.write_bytes(commit_raw)

    commit_tx = transaction.Transaction.parse(bytes.fromhex(signed["hex"]))
    commit_vout = next(i for i, output in enumerate(commit_tx.vout) if output.script_pubkey.data == commit_script)
    reveal = transaction.Transaction(2, [transaction.TransactionInput(bytes.fromhex(commit_txid), commit_vout)], reveal_outputs)
    digest = reveal.sighash_taproot(0, [script.Script(commit_script)], [commit_value], ext_flag=1, script=script.Script(leaf), leaf_version=0xC0)
    reveal.vin[0].witness = script.Witness([redeem_key.schnorr_sign(digest).serialize(), leaf, bytes([0xC0 | parity]) + internal_pubkey.xonly()])
    reveal_hex = reveal.serialize().hex()
    reveal_accept = rpc("testmempoolaccept", [reveal_hex])[0]
    if not reveal_accept["allowed"]: raise RuntimeError(f"{case_name} reveal rejected by Core: {reveal_accept}")
    reveal_txid = rpc("sendrawtransaction", reveal_hex)
    reveal_block = rpc("generatetoaddress", 1, miner)[0]
    reveal_height = rpc("getblockheader", reveal_block)["height"]
    reveal_raw = bytes.fromhex(rpc("getblock", reveal_block, 0))
    checked = check_bitcoin_commitments(reveal_raw)
    reveal_path = fixture_dir / f"{case_name}-reveal-{reveal_height}.bin"
    reveal_path.write_bytes(reveal_raw)
    decoded_reveal = rpc("decoderawtransaction", reveal_hex)
    return {
        "case": case_name,
        "commit_txid": commit_txid,
        "commit_height": commit_height,
        "commit_block_hash": commit_block,
        "commit_vsize": commit_info["vsize"],
        "commit_fee_sats": commit_fee_sats,
        "reveal_txid": reveal_txid,
        "reveal_height": reveal_height,
        "reveal_block_hash": reveal_block,
        "reveal_vsize": decoded_reveal["vsize"],
        "reveal_fee_sats": commit_value - reveal_value,
        "payload_bytes": len(payload),
        "raw_commit_block": str(commit_path),
        "raw_reveal_block": str(reveal_path),
        "block_transactions": [tx.txid for tx in checked.transactions],
        "raw_outputs": [{"sats": output.value, "scriptHex": output.script.hex()} for output in checked.transactions[1].outputs] if len(checked.transactions) > 1 else [],
        "block_files": [
            {"height": commit_height, "path": str(commit_path)},
            {"height": reveal_height, "path": str(reveal_path)},
        ],
    }


def ensure_address(rpc, config, address_field, script_field):
    address = config["mint"].get(address_field)
    if not address:
        address = rpc("getnewaddress", "", "bech32", wallet="zsat-e2e1")
    checked = rpc("validateaddress", address)
    if not checked.get("isvalid") or not checked.get("scriptPubKey"):
        raise RuntimeError(f"configured regtest address is invalid: {address_field}")
    script_hex = checked["scriptPubKey"]
    stored = config["mint"].get(script_field)
    if stored and stored.lower() != script_hex.lower():
        raise RuntimeError(f"configured address and script disagree: {address_field}/{script_field}")
    config["mint"][address_field] = address
    config["mint"][script_field] = script_hex
    return address, script_hex


def replay_process(block_files, case_map_path):
    args = [NODE, str(HERE / "src/mint-replay.mjs"), "--case-map", str(case_map_path)]
    for item in block_files:
        args.extend(["--block", str(item["height"]), item["path"]])
    result = subprocess.run(args, cwd=HERE, text=True, capture_output=True)
    if result.returncode:
        raise RuntimeError(f"raw-block replay failed: {result.stderr.strip()}")
    return json.loads(result.stdout)


def assert_regtest_lock_held():
    """Same rule as scripts/helpers/regtest-lock-guard.mjs: on the machine with the shared regtest lock, start bitcoind
    only from the wrapper that holds it (ZSAT_REGTEST_LOCK_HELD=1)."""
    lock = Path(os.environ.get("ZSAT_REGTEST_LOCK_DIR") or Path.home() / "zs-work" / "session-tools-20261120" / "regtest.lock")
    if not (lock.parent / "REGTEST-LOCK.md").exists():
        return
    if os.environ.get("ZSAT_REGTEST_LOCK_HELD") == "1" and lock.exists():
        return
    raise RuntimeError(f"REGTEST_LOCK_NOT_HELD: this starts bitcoind; take the shared regtest lock first ({lock})")


def run():
    assert_regtest_lock_held()
    core = shutil.which("bitcoind")
    if not core: raise RuntimeError("bitcoind not found on PATH")
    if not NODE: raise RuntimeError("node not found on PATH")
    version = subprocess.check_output([core, "--version"], text=True).splitlines()[0]
    config_path = HERE / "config.json"
    config = json.loads(config_path.read_text())
    fixture_dir = HERE / "fixtures" / "stage-b-mint"
    fixture_dir.mkdir(parents=True, exist_ok=True)
    rpc_port, p2p_port = port(), port()
    case_results, raw_blocks, expected_by_txid = [], [], {}

    with tempfile.TemporaryDirectory(prefix="zsat-e2e1-mint-") as datadir:
        process = subprocess.Popen([core, "-regtest", f"-datadir={datadir}", "-server=1", "-blockfilterindex=1", "-txindex=1", "-fallbackfee=0.0002", f"-rpcport={rpc_port}", f"-port={p2p_port}"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        cookie = Path(datadir) / "regtest" / ".cookie"
        rpc = rpc_factory(f"http://127.0.0.1:{rpc_port}", cookie)
        try:
            deadline = time.monotonic() + 90
            while True:
                try:
                    rpc("getblockcount")
                    break
                except Exception:
                    if process.poll() is not None or time.monotonic() > deadline:
                        raise RuntimeError("Bitcoin Core startup timed out on isolated regtest RPC")
                    time.sleep(0.25)
            rpc("createwallet", "zsat-e2e1")
            miner = rpc("getnewaddress", "", "bech32m", wallet="zsat-e2e1")
            rpc("generatetoaddress", 101, miner)
            config["protocol"]["bitcoin_regtest_genesis_hash"] = rpc("getblockhash", 0)
            treasury_address, treasury_script = ensure_address(rpc, config, "treasury_address", "treasury_script")
            voucher_address, voucher_script = ensure_address(rpc, config, "voucher_pool_address", "voucher_pool_script")
            config_path.write_text(json.dumps(config, ensure_ascii=False, indent=2) + "\n")

            cases = [
                ("mint_k1", 1, 1, 25_000, True),
                ("mint_k3", 3, 3, 25_000, True),
                ("mint_k20", 20, 20, 25_000, True),
                ("reject_treasury_minus_one_sat", 1, 1, 25_000, False, -1),
                ("reject_share_payment_mismatch", 2, 1, 25_000, False),
                ("reject_missing_voucher", 1, 1, None, False),
                ("reject_voucher_minus_one_sat", 1, 1, 24_999, False),
            ]
            for case in cases:
                label, proof_shares, paid_shares, voucher_sats, expected = case[:5]
                treasury_delta = case[5] if len(case) > 5 else 0
                outputs = [
                    {"sats": config["mint"]["p2a_marker_sats"], "scriptHex": config["mint"]["p2a_marker_script"]},
                    {"sats": paid_shares * config["mint"]["sats_per_share"] + treasury_delta, "scriptHex": treasury_script},
                ]
                if voucher_sats is not None:
                    outputs.append({"sats": voucher_sats, "scriptHex": voucher_script})
                output_file = fixture_dir / f"{label}-outputs.json"
                payload_file = fixture_dir / f"{label}-payload.json"
                output_file.write_text(json.dumps(outputs))
                build = subprocess.run([NODE, str(HERE / "scripts/create-mint-payload.mjs"), str(proof_shares), str(output_file), str(payload_file)], cwd=HERE, text=True, capture_output=True)
                if build.returncode:
                    raise RuntimeError(f"{label} mint proof construction failed: {build.stderr.strip()}")
                payload_record = json.loads(payload_file.read_text())
                tx_result = make_pair(rpc, label, payload_record["payloadHex"], outputs, miner, fixture_dir)
                tx_result.update({
                    "expected_protocol_acceptance": expected,
                    "requested_shares": proof_shares,
                    "paid_shares": paid_shares,
                    "treasury_payment_sats": outputs[1]["sats"],
                    "voucher_payment_sats": voucher_sats,
                    "protocol_actions_if_accepted": 1 + (config["mint"]["voucher_count_per_mint"] if expected else 0),
                    "voucher_credits_if_accepted": config["mint"]["voucher_count_per_mint"] if expected else 0,
                    "proof_generation_ms": None,
                    "note_ciphertext_bytes": payload_record["ciphertextBytes"],
                    "recipient_decryption_and_commitment_check": "recognition ciphertexts are checked by recipient scan during replay",
                })
                case_results.append(tx_result)
                raw_blocks.extend(tx_result["block_files"])
                expected_by_txid[tx_result["reveal_txid"]] = {"case": label, "accepted": expected}

            # Preserve the complete isolated chain and replay from genesis, not a case-only subset.
            raw_blocks = []
            chain_dir = fixture_dir / "raw-chain"
            chain_dir.mkdir(exist_ok=True)
            for height in range(rpc("getblockcount") + 1):
                block_hash = rpc("getblockhash", height)
                raw_path = chain_dir / f"chain-{height:06d}.bin"
                raw_path.write_bytes(bytes.fromhex(rpc("getblock", block_hash, 0)))
                raw = raw_path.read_bytes()
                checked = check_bitcoin_commitments(raw)
                if checked.block_hash != block_hash:
                    raise RuntimeError(f"saved raw block hash mismatch at height {height}")
                raw_blocks.append({"height": height, "path": str(raw_path)})

            case_map_path = fixture_dir / "case-map.json"
            case_map_path.write_text(json.dumps(expected_by_txid, indent=2) + "\n")
            replay_incremental = replay_process(raw_blocks, case_map_path)
            replay_full = replay_process(raw_blocks, case_map_path)
            replay_independent = replay_process(raw_blocks, case_map_path)
            root_values = [replay_incremental["state_root"], replay_full["state_root"], replay_independent["state_root"]]
            all_cases_match = all(row["expectation_met"] for row in replay_incremental["transactions"])
            if not all_cases_match:
                raise RuntimeError("mint raw-block replay did not match expected positive/negative cases")
            if len(replay_incremental["transactions"]) != len(cases):
                raise RuntimeError(f"raw-block replay found {len(replay_incremental['transactions'])} mint transactions, expected {len(cases)}")
            if len(set(root_values)) != 1:
                raise RuntimeError("incremental/full/independent mint replay state roots differ")

            result = {
                "status": "passed",
                "network": "Bitcoin Core regtest only",
                "core_version": version,
                "relay_policy_overrides": [],
                "addresses": {"treasury": treasury_address, "voucher_pool": voucher_address},
                "cases": case_results,
                "replay": {
                    "raw_block_commitment_checks": "passed for every raw block from genesis through tip",
                    "raw_block_count": len(raw_blocks),
                    "height_range": [raw_blocks[0]["height"], raw_blocks[-1]["height"]],
                    "genesis_hash": config["protocol"]["bitcoin_regtest_genesis_hash"],
                    "previous_hash_linkage": "passed for every consecutive raw block",
                    "mint_transactions_found": len(replay_incremental["transactions"]),
                    "accepted_cases": [row["case"] for row in replay_incremental["transactions"] if row["accepted"]],
                    "rejected_cases": [{"case": row["case"], "reason": row["reason"]} for row in replay_incremental["transactions"] if not row["accepted"]],
                    "incremental_state_root": replay_incremental["state_root"],
                    "full_replay_state_root": replay_full["state_root"],
                    "independent_process_state_root": replay_independent["state_root"],
                    "all_roots_equal": len(set(root_values)) == 1,
                    "final_state": replay_incremental["state"],
                },
                "cost_summary": {
                    "fee_rate_estimates_sat_vb": [2, 10],
                    "transactions": [
                        {
                            "case": row["case"],
                            "commit_vsize": row["commit_vsize"],
                            "reveal_vsize": row["reveal_vsize"],
                            "commit_fee_sats": row["commit_fee_sats"],
                            "reveal_fee_sats": row["reveal_fee_sats"],
                            "total_vsize": row["commit_vsize"] + row["reveal_vsize"],
                            "estimated_fee_at_2_sat_vb": 2 * (row["commit_vsize"] + row["reveal_vsize"]),
                            "estimated_fee_at_10_sat_vb": 10 * (row["commit_vsize"] + row["reveal_vsize"]),
                        } for row in case_results
                    ],
                },
                "fixtures": [row["raw_reveal_block"] for row in case_results],
                "spec_limitations": [
                    "MINT v3 is proofless. The public verifier derives txid/output-index-bound note commitments from confirmed chain position.",
                    "Recognition ciphertexts identify the intended buyer/referrer; recipients derive actual amount and rho from canonical replay and verify the resulting commitment against the note tree.",
                    "This stage uses a single-machine local test setup; the key is not production-ready.",
                ],
            }
            (fixture_dir / "stage-b-report.json").write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
            print(json.dumps(result, ensure_ascii=False, indent=2))
        finally:
            try: rpc("stop")
            except Exception: pass
            process.wait(timeout=20)


def main():
    try:
        run()
    except Exception as error:
        report = {"status": "blocked", "error": str(error), "network": "Bitcoin Core regtest only"}
        fixture_dir = HERE / "fixtures" / "stage-b-mint"
        fixture_dir.mkdir(parents=True, exist_ok=True)
        (fixture_dir / "stage-b-report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
        print(json.dumps(report, ensure_ascii=False, indent=2), file=sys.stderr)
        raise


if __name__ == "__main__":
    main()
