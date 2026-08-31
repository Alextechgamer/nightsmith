import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * The no-merge-codepath test (§2.5): the merge capability is ABSENT from the
 * nightsmith codebase. This test greps every source file for invocations
 * that could merge a branch or a PR. If you are reading this because it
 * failed: nightsmith never merges, by design — remove the capability.
 */

const SRC = join(__dirname, "..", "src");

function allSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...allSourceFiles(full));
    else if (entry.endsWith(".ts")) out.push(full);
  }
  return out;
}

const FORBIDDEN = [
  /\bgit\b[^\n]*\bmerge\b/, // git merge invocations
  /"merge"/, // gh pr merge / git merge as exec args
  /'merge'/,
  /\bpr\b[^\n]*\bmerge\b/i, // gh pr merge in any arg order
  /mergePullRequest/i, // API-based merges
  /\/merge\b/, // REST merge endpoints
  /squash.*merge|merge.*squash/i
];

describe("no-merge codepath (grep-able assertion)", () => {
  const files = allSourceFiles(SRC);

  it("scans a non-trivial source tree", () => {
    expect(files.length).toBeGreaterThan(10);
  });

  for (const file of allSourceFiles(SRC)) {
    it(`contains no merge capability: ${file.split("/src/")[1]}`, () => {
      const text = readFileSync(file, "utf8");
      // Strip comments — the WORD merge may appear in prose ("never merges").
      const code = text
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/\/\/[^\n]*/g, "");
      for (const pattern of FORBIDDEN) {
        expect(code).not.toMatch(pattern);
      }
    });
  }
});
