// snarkjs keeps its BN254 curve's worker threads alive, so a regtest script whose work is done never exits on its own
// (coordinator 2026-11-01). Each script ends through finishScript on both its success and its failure path.

/** Stops the cached BN254 curve's workers, then exits with `code`. */
export async function finishScript(code) {
  const curve = globalThis.curve_bn128;
  if (curve && typeof curve.terminate === "function") await curve.terminate();
  // A pipe takes stdout asynchronously: let a large report finish writing before the process ends.
  await new Promise((resolveFlush) => process.stdout.write("", resolveFlush));
  await new Promise((resolveFlush) => process.stderr.write("", resolveFlush));
  process.exit(code);
}

/** Reports an uncaught script error the way node would, and returns the failure exit code. */
export function reportScriptError(error) {
  process.stderr.write(`${error?.stack ?? String(error)}\n`);
  return 1;
}
