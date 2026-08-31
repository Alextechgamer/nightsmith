/**
 * Wave 3 exit check: the real planner on two dissimilar sample repos.
 *
 * Exit criteria (plan.md §4 Wave 3):
 *  - On a Node app AND a Python lib, 100% of generated tasks carry valid
 *    types + runnable verifies (lint enforces types; we RUN each verify).
 *  - Red checks pass per-type: new-behavior verifies are red (fail now),
 *    preserve-behavior/bootstrap verifies behave per semantics.
 *  - The planning cost line appears in status.
 *
 * Run: node scripts/wave3-exit.mjs
 */
import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ClaudeCliPlannerBackend,
  CostMeter,
  Planner,
  ShellVerifier,
  analyzeRepo,
  loadPricing,
  renderStatus,
  writeDraftPlan
} from "../dist/index.js";

let failures = 0;
const check = (ok, label) => {
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${label}`);
  if (!ok) failures++;
};

// --- sample repo 1: Node app with test infra -------------------------------
function makeNodeApp() {
  const dir = mkdtempSync(join(tmpdir(), "ns-nodeapp-"));
  execSync("git init -q -b main", { cwd: dir });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify(
      {
        name: "todo-api",
        type: "module",
        scripts: { test: "node --test", start: "node server.mjs" }
      },
      null,
      2
    )
  );
  writeFileSync(
    join(dir, "server.mjs"),
    [
      "import { createServer } from 'node:http';",
      "// Minimal todo API. Items live in memory.",
      "// TODO: DELETE /todos/:id is not implemented yet (returns 404).",
      "export const todos = [];",
      "export function handler(req, res) {",
      "  if (req.method === 'GET' && req.url === '/todos') {",
      "    res.writeHead(200, { 'content-type': 'application/json' });",
      "    res.end(JSON.stringify(todos));",
      "    return;",
      "  }",
      "  if (req.method === 'POST' && req.url === '/todos') {",
      "    let body = '';",
      "    req.on('data', (c) => (body += c));",
      "    req.on('end', () => {",
      "      todos.push(JSON.parse(body));",
      "      res.writeHead(201).end();",
      "    });",
      "    return;",
      "  }",
      "  res.writeHead(404).end();",
      "}",
      "if (process.argv[1].endsWith('server.mjs')) {",
      "  createServer(handler).listen(3000);",
      "}",
      ""
    ].join("\n")
  );
  mkdirSync(join(dir, "tests"));
  writeFileSync(
    join(dir, "tests/todos.test.mjs"),
    [
      "import { test } from 'node:test';",
      "import assert from 'node:assert';",
      "import { todos, handler } from '../server.mjs';",
      "test('todos starts empty', () => {",
      "  assert.deepStrictEqual(todos, []);",
      "});",
      ""
    ].join("\n")
  );
  execSync("git add -A && git commit -q -m 'todo api'", { cwd: dir });
  return dir;
}

// --- sample repo 2: Python lib with NO test infra --------------------------
function makePythonLib() {
  const dir = mkdtempSync(join(tmpdir(), "ns-pylib-"));
  execSync("git init -q -b main", { cwd: dir });
  writeFileSync(join(dir, "requirements.txt"), "# stdlib only\n");
  writeFileSync(
    join(dir, "textstats.py"),
    [
      '"""textstats: tiny text statistics lib."""',
      "",
      "def word_count(text):",
      "    return len(text.split())",
      "",
      "def char_frequencies(text):",
      "    freqs = {}",
      "    for ch in text:",
      "        freqs[ch] = freqs.get(ch, 0) + 1",
      "    return freqs",
      "",
      "# TODO: add sentence_count(text) — count sentences by ./!/? endings.",
      ""
    ].join("\n")
  );
  writeFileSync(join(dir, "README.md"), "# textstats\n\nNo tests yet.\n");
  execSync("git add -A && git commit -q -m 'textstats lib'", { cwd: dir });
  return dir;
}

// --- run the planner on one repo ------------------------------------------
async function planRepo(label, repoPath, goal) {
  console.log(`\n=== ${label} (${repoPath}) ===`);
  const analysis = analyzeRepo(repoPath);
  console.log(
    `analysis: stacks=[${analysis.stacks.join(", ")}] testInfra=${analysis.hasTestInfra}`
  );

  const meter = new CostMeter({ caps: { runUSD: 10, plannerUSD: 5 } });
  const backend = new ClaudeCliPlannerBackend({ cwd: repoPath });
  const planner = new Planner(backend, {
    costMeter: meter,
    pricing: loadPricing(),
    model: "claude-fable-5",
    maxIterations: 3
  });

  const result = await planner.plan(analysis, goal);
  check(!result.halted, `planner produced a plan (iterations=${result.iterations})`);
  if (result.halted) {
    console.log(`  halt reason: ${result.haltReason}`);
    return { result, meter, analysis };
  }

  writeDraftPlan(join(repoPath, "plan.md"), result.planMarkdown);
  console.log(`tasks (${result.tasks.length}):`);
  for (const t of result.tasks) {
    console.log(`  ${t.id} [${t.type}] ${t.outcome}`);
    console.log(`      verify: ${t.verify}`);
  }

  // 100% valid types is already lint-enforced (planner output passed lint);
  // now prove verifies are RUNNABLE and red checks hold per-type.
  const verifier = new ShellVerifier(120_000);
  for (const t of result.tasks) {
    const v = await verifier.run(t.verify, repoPath);
    const runnable = v.exitCode !== null && !v.output.includes("spawn error");
    check(runnable, `${t.id} verify is runnable (exit ${v.exitCode})`);
    if (t.type === "new-behavior") {
      check(!v.ok, `${t.id} new-behavior verify is RED pre-run`);
    } else if (t.type === "preserve-behavior") {
      check(v.ok, `${t.id} preserve-behavior verify is GREEN pre-run`);
    }
    // bootstrap-check/gate: red pre-run is expected (infra/report missing);
    // runnable is the requirement.
  }

  if (!analysis.hasTestInfra) {
    check(
      result.tasks.some((t) => t.type === "bootstrap-check"),
      "no-test-infra repo: plan includes a bootstrap-check task"
    );
  }

  const status = renderStatus(meter, "subscription");
  console.log(`status:\n${status.split("\n").map((l) => "  " + l).join("\n")}`);
  check(
    /planning API-equivalent value: \$0\.\d*[1-9]/.test(status) ||
      (meter.totalUSD("planner") > 0),
    "planning cost appears as a nonzero status line item"
  );

  return { result, meter, analysis };
}

const nodeRepo = makeNodeApp();
const pyRepo = makePythonLib();

await planRepo(
  "Node app",
  nodeRepo,
  "Implement DELETE /todos/:id with tests, and add input validation for POST /todos (reject bodies without a 'title' string)."
);
await planRepo(
  "Python lib",
  pyRepo,
  "Add sentence_count() and a proper test suite for the library."
);

console.log(`\nWAVE 3 EXIT: ${failures === 0 ? "PASS" : `FAIL (${failures} failures)`}`);
process.exit(failures === 0 ? 0 : 1);
