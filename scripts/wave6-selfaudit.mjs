/**
 * Wave 6 exit check: run pre-launch-audit against nightsmith's OWN repo.
 * The audit report must exist with zero blockers (verify.sh decides).
 *
 * Run: node scripts/wave6-selfaudit.mjs
 */
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync, readFileSync } from "node:fs";
import {
  ClaudeCliProvider,
  CostMeter,
  Loop,
  ShellVerifier,
  loadPricing,
  loadSkillPacks,
  renderStatus
} from "../dist/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..");
const packs = loadSkillPacks([join(repo, "skills")]);
const gate = packs.find((p) => p.name === "pre-launch-audit");
if (!gate?.verifyScript) throw new Error("pre-launch-audit pack not found");

const meter = new CostMeter({ caps: { runUSD: 8 } });
const provider = new ClaudeCliProvider({
  skillPacks: packs,
  timeoutMs: 15 * 60 * 1000
});

const plan = [
  {
    id: "SELF-AUDIT",
    outcome:
      "pre-launch audit of the nightsmith repo itself per the gate pack: " +
      "audit correctness (npm test / lint / typecheck / build), secrets, " +
      "scope honesty, and loose ends across the whole repo; write " +
      "nightsmith-audit.md at the repo root",
    type: "gate",
    dependsOn: [],
    verify: `bash ${gate.verifyScript}`
  }
];

const loop = new Loop(provider, new ShellVerifier(10 * 60 * 1000), {
  repoPath: repo,
  costMeter: meter,
  pricing: loadPricing(),
  model: "claude-fable-5",
  maxAttemptsPerTask: 2
});

const report = await loop.run(plan);

console.log("--- run ---");
console.log(JSON.stringify(report.tasks, null, 2));
console.log(renderStatus(meter, "subscription"));

const auditPath = join(repo, "nightsmith-audit.md");
if (existsSync(auditPath)) {
  console.log("\n--- nightsmith-audit.md ---");
  console.log(readFileSync(auditPath, "utf8"));
}

const ok = report.completed;
console.log(`\nWAVE 6 SELF-AUDIT: ${ok ? "PASS (zero blockers)" : "FAIL"}`);
process.exit(ok ? 0 : 1);
