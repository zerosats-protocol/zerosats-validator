// Fails when a TypeScript declaration file (.d.mts) has unbalanced braces, parentheses or brackets, for example a
// doubled `}>;` that makes a consumer's tsc stop with TS1128. TypeScript is not a validator dependency, so this
// dependency-free check runs in lint instead of `tsc --noEmit`. Comments, string literals and template literal types
// (with their `${...}` parts) are skipped.
import { readdir, readFile } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { isMainModule } from "../node-api/is-main-module.mjs";

const PAIRS = { "}": "{", ")": "(", "]": "[" };
const SKIPPED_DIRECTORIES = new Set(["node_modules", "archive", "build", "fixtures", "generated", ".git"]);

/** Syntax errors in `text` as { line, message }; an empty list when every bracket is balanced. */
export function findDeclarationSyntaxErrors(text) {
  const errors = [];
  const stack = [];
  let line = 1;
  let index = 0;
  const push = (char) => stack.push({ char, line });
  while (index < text.length) {
    const char = text[index];
    const next = text[index + 1];
    if (char === "\n") {
      line += 1;
      index += 1;
    } else if (char === "/" && next === "/") {
      while (index < text.length && text[index] !== "\n") index += 1;
    } else if (char === "/" && next === "*") {
      index += 2;
      while (index < text.length && !(text[index] === "*" && text[index + 1] === "/")) {
        if (text[index] === "\n") line += 1;
        index += 1;
      }
      index += 2;
    } else if (char === '"' || char === "'") {
      index += 1;
      while (index < text.length && text[index] !== char && text[index] !== "\n") {
        index += text[index] === "\\" ? 2 : 1;
      }
      index += 1;
    } else if (stack.at(-1)?.char === "`") {
      // Inside a template literal type: only its end and its `${` parts matter.
      if (char === "\\") index += 2;
      else if (char === "$" && next === "{") {
        push("${");
        index += 2;
      } else {
        if (char === "`") stack.pop();
        index += 1;
      }
    } else if (char === "`") {
      push("`");
      index += 1;
    } else if (char === "{" || char === "(" || char === "[") {
      push(char);
      index += 1;
    } else if (char === "}" || char === ")" || char === "]") {
      const open = stack.at(-1);
      const expected = PAIRS[char];
      if (open && (open.char === expected || (char === "}" && open.char === "${"))) {
        stack.pop();
      } else {
        errors.push({
          line,
          message: `unexpected "${char}"${open ? ` (open "${open.char}" from line ${open.line})` : ""}`,
        });
      }
      index += 1;
    } else {
      index += 1;
    }
  }
  for (const open of stack) errors.push({ line: open.line, message: `"${open.char}" is never closed` });
  return errors;
}

async function declarationFiles(directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRECTORIES.has(entry.name)) files.push(...(await declarationFiles(resolve(directory, entry.name))));
    } else if (entry.name.endsWith(".d.mts") || entry.name.endsWith(".d.ts")) {
      files.push(resolve(directory, entry.name));
    }
  }
  return files;
}

if (isMainModule(import.meta.url)) {
  const repositoryRoot = resolve(import.meta.dirname, "../..");
  const files = [
    ...(await declarationFiles(resolve(repositoryRoot, "e2e1"))),
    ...(await declarationFiles(resolve(repositoryRoot, "packages"))),
  ];
  const failures = [];
  for (const file of files) {
    for (const { line, message } of findDeclarationSyntaxErrors(await readFile(file, "utf8"))) {
      failures.push(`${relative(repositoryRoot, file)}:${line} ${message}`);
    }
  }
  if (failures.length > 0) {
    process.stderr.write(`declaration syntax errors:\n${failures.join("\n")}\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write(`declaration syntax check passed: ${files.length} declaration files balanced\n`);
  }
}
