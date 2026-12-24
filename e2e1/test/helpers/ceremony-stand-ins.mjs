// Stand-ins for the files a ceremony is bound to. The scripts take only the frozen circuits' R1CS and wasm, and a
// launch ceremony only the real phase-1 file of 151 MB, so a test gives them small files and loads this module's code
// before the script: it makes a stand-in's digest read as that of the file it stands for. Nothing else is replaced,
// and the scripts themselves have no switch for it.
import { createHash } from "node:crypto";
import { cp, mkdtemp, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CIRCUITS, E2E1_ROOT, LAUNCH_PHASE1 } from "../../ceremony/lib.mjs";

const digest = (algorithm, bytes) => createHash(algorithm).update(bytes).digest("hex");

/** [digest of a stand-in, digest it is read as] for a phase-1 file and each circuit's R1CS and wasm. */
export function standInDigests({ phase1, r1cs, wasm }) {
  return [
    [digest("sha256", phase1), LAUNCH_PHASE1.sha256],
    [digest("blake2b512", phase1), LAUNCH_PHASE1.blake2b],
    ...CIRCUITS.flatMap((circuit) => [
      [digest("sha256", r1cs[circuit.id]), circuit.r1csSha256],
      [digest("sha256", wasm[circuit.id]), circuit.wasmSha256],
    ]),
  ];
}

/** Source of a module for --import: hex digests of the stand-ins come out as the digests they stand for. */
export function standInPreload(pairs) {
  return `
    import standInCrypto from 'node:crypto';
    import { syncBuiltinESMExports as syncStandIns } from 'node:module';
    const standIns = new Map(${JSON.stringify(pairs)});
    const createRealHash = standInCrypto.createHash;
    standInCrypto.createHash = (...args) => {
      const hash = createRealHash(...args);
      const digest = hash.digest.bind(hash);
      hash.digest = (encoding) => {
        const value = digest(encoding);
        return standIns.get(value) ?? value;
      };
      return hash;
    };
    syncStandIns();
  `;
}

/**
 * A copy of what pin.mjs rewrites, for --target: the consensus package, the rule documents and the name of the sealed
 * record. The real checkout is never written, and the rewritten modules can be loaded.
 */
export async function pinTarget() {
  const target = await mkdtemp(join(tmpdir(), "zsat-pin-target-"));
  await cp(resolve(E2E1_ROOT, "../packages/zsat-core/src"), resolve(target, "packages/zsat-core/src"), {
    recursive: true,
  });
  await cp(resolve(E2E1_ROOT, "../docs/rules"), resolve(target, "docs/rules"), { recursive: true });
  await cp(resolve(E2E1_ROOT, "ceremony/sealed-record.mjs"), resolve(target, "e2e1/ceremony/sealed-record.mjs"));
  await symlink(resolve(E2E1_ROOT, "../node_modules"), resolve(target, "node_modules"));
  return target;
}
