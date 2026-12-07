import { basename, dirname, join } from "node:path";
import { randomUUID } from "node:crypto";

export async function writeFileAtomically(fsOperations, filePath, contents, { mode = 0o600 } = {}) {
  const directoryPath = dirname(filePath);
  const temporaryPath = join(directoryPath, `.${basename(filePath)}.${randomUUID()}.tmp`);
  const temporaryHandle = await fsOperations.open(temporaryPath, "wx", mode);
  try {
    try {
      await temporaryHandle.writeFile(contents);
      await temporaryHandle.sync();
    } finally {
      await temporaryHandle.close();
    }
    await fsOperations.rename(temporaryPath, filePath);
  } catch (error) {
    // A failed write must not leave its temporary file behind: these files hold key material (relay journal, carrier
    // key), and a write that keeps failing would otherwise leave one copy per attempt.
    await removeTemporaryFile(fsOperations, temporaryPath);
    throw error;
  }

  const directoryHandle = await fsOperations.open(directoryPath, "r");
  try {
    await directoryHandle.sync();
  } finally {
    await directoryHandle.close();
  }
}

async function removeTemporaryFile(fsOperations, temporaryPath) {
  try {
    await fsOperations.unlink(temporaryPath);
  } catch (unlinkError) {
    // Already renamed or never created: nothing is left to remove. Any other failure is reported with the path only.
    if (unlinkError?.code !== "ENOENT") {
      process.stderr.write(`zerosats node: could not remove temporary file ${temporaryPath}\n`);
    }
  }
}
