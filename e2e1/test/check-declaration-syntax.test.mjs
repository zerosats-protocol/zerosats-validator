import test from "node:test";
import assert from "node:assert/strict";
import { findDeclarationSyntaxErrors } from "../scripts/check-declaration-syntax.mjs";

test("the declaration syntax check finds a doubled closing line and unclosed brackets", () => {
  const valid = [
    "/** braces in a comment { ( [ */",
    "// and here }",
    'export function f(options: { readonly a: "}" }): Promise<{',
    "  readonly list: ReadonlyArray<{ readonly id: string }>;",
    "  readonly key: `prefix-${string}-{`;",
    "}>;",
  ].join("\n");
  assert.deepEqual(findDeclarationSyntaxErrors(valid), []);
  // The a4fdc41c5 defect: one more "}>;" than was opened.
  assert.deepEqual(findDeclarationSyntaxErrors(`${valid}\n}>;\n`), [{ line: 7, message: 'unexpected "}"' }]);
  assert.deepEqual(findDeclarationSyntaxErrors("export interface A {\n  b: string;\n"), [
    { line: 1, message: '"{" is never closed' },
  ]);
  assert.deepEqual(findDeclarationSyntaxErrors("export type T = [string);"), [
    { line: 1, message: 'unexpected ")" (open "[" from line 1)' },
    { line: 1, message: '"[" is never closed' },
  ]);
});
