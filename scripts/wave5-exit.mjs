/**
 * Wave 5 exit check (live): a REAL run where the gate task is driven by the
 * pre-launch-audit pack — the Claude executor receives the pack instructions,
 * writes nightsmith-audit.md, and the pack's verify.sh decides the gate.
 *
 * Run: node scripts/wave5-exit.mjs
 */
import { execSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ClaudeCliProvider,
  CostMeter,
  Loop,
  ShellVerifier,
  loadPricing,
  loadSkillPacks,
  renderStatus,
  skimWarning
} from "../dist/index.js";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const packs = loadSkillPacks([join(here, "..", "skills")]);
const gate = packs.find((p) => p.name === "pre-launch-audit");
if (!gate?.verifyScript) throw new Error("pre-launch-audit pack not found");

console.log(skimWarning(gate));

// --- sandbox repo with a tiny completed "run" to audit ---------------------
const repo = mkdtempSync(join(tmpdir(), "ns-w5-"));
execSync("git init -q -b main", { cwd: repo });
writeFileSync(
  join(repo, "greet.mjs"),
  "export const greet = (n) => `hello ${n}`;\n"
);
writeFileSync(
  join(repo, "test.mjs"),
  [
    "import { greet } from './greet.mjs';",
    "import assert from 'node:assert';",
    "assert.strictEqual(greet('world'), 'hello world');",
    "console.log('tests pass');",
    ""
  ].join("\n")
);
writeFileSync(
  join(repo, "plan.md"),
  "# plan\n\n- T1 (done): greet() implemented, verify `node test.mjs`\n"
);
execSync("git add -A && git commit -q -m 'greet lib + test'", { cwd: repo });

// --- run: single gate task through the real CLI, pack-instructed -----------
const meter = new CostMeter({ caps: { runUSD: 5 } });
const provider = new ClaudeCliProvider({
  skillPacks: packs, // autonomous-loop (executor) + pre-launch-audit (gate)
  timeoutMs: 10 * 60 * 1000
});

const plan = [
  {
    id: "G1",
    outcome:
      "pre-launch audit of this repo per the gate pack: write nightsmith-audit.md with zero blockers if the repo is clean",
    type: "gate",
    dependsOn: [],
    verify: `bash ${gate.verifyScript}`
  }
];

const loop = new Loop(provider, new ShellVerifier(5 * 60 * 1000), {
  repoPath: repo,
  costMeter: meter,
  pricing: loadPricing(),
  model: "claude-fable-5",
  maxAttemptsPerTask: 2
});

const report = await loop.run(plan);

console.log("\n--- run ---");
console.log(JSON.stringify(report.tasks, null, 2));
console.log(renderStatus(meter, "subscription"));

let failures = 0;
const check = (ok, label) => {
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}`);
  if (!ok) failures++;
};

check(report.completed, "run completed (gate green)");
check(existsSync(join(repo, "nightsmith-audit.md")), "nightsmith-audit.md exists");
if (existsSync(join(repo, "nightsmith-audit.md"))) {
  const audit = readFileSync(join(repo, "nightsmith-audit.md"), "utf8");
  console.log("\n--- audit report (first 40 lines) ---");
  console.log(audit.split("\n").slice(0, 40).join("\n"));
  check(/## Blockers/i.test(audit), "report has a Blockers section");
  check(!/\[BLOCKER\]/.test(audit), "report has zero blockers");
}
check(meter.totalUSD() > 0, "gate session cost is metered and nonzero");

console.log(`\nWAVE 5 EXIT: ${failures === 0 ? "PASS" : "FAIL"}`);
process.exit(failures === 0 ? 0 : 1);
