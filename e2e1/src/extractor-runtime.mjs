import { spawnSync } from "node:child_process";

const STDERR_SUMMARY_LIMIT = 1000;
const CHAIN_LINKAGE_EXIT_CODE = 3;
const CHAIN_LINKAGE_ERROR_PREFIX = "CHAIN_SYNC_ERROR: ";

function extractorError(code, message, cause) {
  return Object.assign(new Error(message, { cause }), { code });
}

export function runExtractor({ args, cwd, maxBuffer, spawn = spawnSync }) {
  let result;
  try {
    result = spawn("python3", args, { cwd, encoding: "utf8", maxBuffer });
  } catch (error) {
    throw extractorError("EXTRACTOR_FAILED", `extractor could not start: ${error.message}`, error);
  }
  if (result.error) {
    throw extractorError("EXTRACTOR_FAILED", `extractor could not start: ${result.error.message}`, result.error);
  }
  if (result.status !== 0) {
    const rawStderr = String(result.stderr ?? "").trim();
    if (result.status === CHAIN_LINKAGE_EXIT_CODE && rawStderr.startsWith(CHAIN_LINKAGE_ERROR_PREFIX)) {
      throw extractorError("CHAIN_SYNC_ERROR", rawStderr.slice(CHAIN_LINKAGE_ERROR_PREFIX.length));
    }
    const stderr = rawStderr.slice(0, STDERR_SUMMARY_LIMIT);
    throw extractorError(
      "EXTRACTOR_FAILED",
      `extractor exited with status ${result.status}${stderr ? `: ${stderr}` : ""}`,
    );
  }
  try {
    return JSON.parse(result.stdout);
  } catch (error) {
    throw extractorError("EXTRACTOR_FAILED", `extractor output is not valid JSON: ${error.message}`, error);
  }
}

export function checkExtractorDependencies({ cwd, spawn = spawnSync }) {
  let result;
  try {
    result = spawn("python3", ["scripts/extract_chain_transactions.py", "--self-check"], {
      cwd,
      encoding: "utf8",
      maxBuffer: 16 * 1024,
    });
  } catch (error) {
    throw extractorError("EXTRACTOR_DEPENDENCY_MISSING", `python3 extractor check failed: ${error.message}`, error);
  }
  if (result.error || result.status !== 0) {
    const details = String(result.stderr || result.error?.message || "unknown error")
      .trim()
      .slice(0, STDERR_SUMMARY_LIMIT);
    const installCommand = "python3 -m pip install -r e2e1/requirements.txt";
    const message = `Python extractor dependencies are unavailable; install with ${installCommand}`;
    throw extractorError("EXTRACTOR_DEPENDENCY_MISSING", details ? `${message}: ${details}` : message, result.error);
  }
  if (String(result.stdout).trim() !== "ok") {
    throw extractorError("EXTRACTOR_DEPENDENCY_MISSING", "Python extractor self-check returned unexpected output");
  }
}

export function exitAfterExtractorFailure(error, { closeServer, exit = process.exit }) {
  if (error?.code !== "EXTRACTOR_FAILED") return false;
  closeServer(() => {});
  exit(1);
  return true;
}
