import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** Resolves symlinks before deciding whether this module is the CLI entry point. */
export function isMainModule(importMetaUrl, argv1 = process.argv[1]) {
  if (typeof argv1 !== "string") return false;

  const modulePath = fileURLToPath(importMetaUrl);
  try {
    return realpathSync(argv1) === realpathSync(modulePath);
  } catch {
    const error = new Error("CLI_ENTRY_UNRESOLVED");
    error.code = "CLI_ENTRY_UNRESOLVED";
    throw error;
  }
}
