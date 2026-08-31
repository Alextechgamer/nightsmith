import { describe, expect, it } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FakeProvider,
  Loop,
  ShellVerifier,
  buildPlannerPrompt,
  buildTaskPrompt,
  loadSkillPack,
  loadSkillPacks,
  renderPacksForPrompt,
  selectPacks,
  skimWarning
} from "../src/index.js";
import type { RepoAnalysis, SkillPack, TaskSpec } from "../src/index.js";

const BUNDLED = join(__dirname, "..", "skills");

function packDir(frontmatter: string, body = "Body text.", extra?: { verifySh?: string }): string {
  const dir = mkdtempSync(join(tmpdir(), "ns-pack-"));
  const inner = join(dir, "the-pack");
  mkdirSync(inner);
  writeFileSync(join(inner, "SKILL.md"), `---\n${frontmatter}\n---\n\n${body}\n`);
  if (extra?.verifySh) {
    writeFileSync(join(inner, "verify.sh"), extra.verifySh);
    chmodSync(join(inner, "verify.sh"), 0o755);
  }
  return inner;
}

const mkAnalysis = (over: Partial<RepoAnalysis> = {}): RepoAnalysis => ({
  stacks: ["node"],
  manifests: {},
  tree: [],
  testCommands: [],
  hasTestInfra: true,
  sampledFiles: {},
  ...over
});

// ---------------------------------------------------------------------------
// loader
// ---------------------------------------------------------------------------

describe("skill pack loader", () => {
  it("loads a valid pack", () => {
    const dir = packDir(
      "name: my-pack\ndescription: Does things.\napplies_to: executor\nstack_match: [node*]"
    );
    const pack = loadSkillPack(dir);
    expect(pack.name).toBe("my-pack");
    expect(pack.appliesTo).toBe("executor");
    expect(pack.stackMatch).toEqual(["node*"]);
    expect(pack.body).toContain("Body text.");
  });

  it("rejects missing SKILL.md, frontmatter, name, description, role", () => {
    const noFm = mkdtempSync(join(tmpdir(), "ns-nofm-"));
    mkdirSync(join(noFm, "p"));
    writeFileSync(join(noFm, "p", "SKILL.md"), "no frontmatter here");
    expect(() => loadSkillPack(join(noFm, "p"))).toThrow(/no yaml frontmatter/);

    expect(() =>
      loadSkillPack(packDir("name: Bad Name\ndescription: x\napplies_to: executor"))
    ).toThrow(/invalid or missing name/);
    expect(() =>
      loadSkillPack(packDir("name: ok\napplies_to: executor"))
    ).toThrow(/missing description/);
    expect(() =>
      loadSkillPack(packDir("name: ok\ndescription: x\napplies_to: wizard"))
    ).toThrow(/applies_to must be one of/);
  });

  it("gate packs must ship verify.sh", () => {
    expect(() =>
      loadSkillPack(packDir("name: g\ndescription: x\napplies_to: gate"))
    ).toThrow(/gate packs must ship a verify.sh/);
    const ok = loadSkillPack(
      packDir("name: g\ndescription: x\napplies_to: gate", "Gate body", {
        verifySh: "#!/bin/bash\nexit 0\n"
      })
    );
    expect(ok.verifyScript).toBeDefined();
  });

  it("rejects duplicate pack names across roots", () => {
    const a = packDir("name: dupe\ndescription: x\napplies_to: executor");
    const b = packDir("name: dupe\ndescription: y\napplies_to: planner");
    expect(() =>
      loadSkillPacks([join(a, ".."), join(b, "..")])
    ).toThrow(/duplicate pack name/);
  });
});

// ---------------------------------------------------------------------------
// selection + prompt injection
// ---------------------------------------------------------------------------

describe("pack selection and prompt injection", () => {
  const packs: SkillPack[] = [
    {
      name: "exec-any",
      description: "d",
      appliesTo: "executor",
      stackMatch: [],
      body: "EXEC-ANY-METHOD",
      dir: "/x",
      scripts: []
    },
    {
      name: "exec-py",
      description: "d",
      appliesTo: "executor",
      stackMatch: ["python*"],
      body: "PY-ONLY",
      dir: "/x",
      scripts: []
    },
    {
      name: "plan-pack",
      description: "d",
      appliesTo: "planner",
      stackMatch: [],
      body: "PLANNER-HEURISTICS",
      dir: "/x",
      scripts: []
    }
  ];

  it("selects by role and stack globs", () => {
    expect(selectPacks(packs, "executor", ["node"]).map((p) => p.name)).toEqual([
      "exec-any"
    ]);
    expect(
      selectPacks(packs, "executor", ["python", "flask"]).map((p) => p.name)
    ).toEqual(["exec-any", "exec-py"]);
    expect(selectPacks(packs, "planner").map((p) => p.name)).toEqual(["plan-pack"]);
  });

  it("executor packs land in task prompts; planner packs in planner prompts", () => {
    const task: TaskSpec = {
      id: "T1",
      outcome: "x",
      type: "new-behavior",
      dependsOn: [],
      verify: "true"
    };
    const prompt = buildTaskPrompt(task, packs);
    expect(prompt).toContain("EXEC-ANY-METHOD");
    expect(prompt).not.toContain("PLANNER-HEURISTICS");

    const plannerPrompt = buildPlannerPrompt(mkAnalysis(), "goal", null, packs);
    expect(plannerPrompt).toContain("PLANNER-HEURISTICS");
    expect(plannerPrompt).not.toContain("EXEC-ANY-METHOD");
  });

  it("renderPacksForPrompt is empty for roles with no packs", () => {
    expect(renderPacksForPrompt(packs, "verifier")).toBe("");
  });

  it("skim warning names the pack and its SKILL.md path", () => {
    const w = skimWarning(packs[0] as SkillPack);
    expect(w).toContain("exec-any");
    expect(w).toContain("SKILL.md");
  });
});

// ---------------------------------------------------------------------------
// bundled packs
// ---------------------------------------------------------------------------

describe("bundled packs", () => {
  it("all three bundled packs load and cover the three roles", () => {
    const packs = loadSkillPacks([BUNDLED]);
    const byName = new Map(packs.map((p) => [p.name, p]));
    expect(byName.get("autonomous-loop")?.appliesTo).toBe("executor");
    expect(byName.get("project-skill-template")?.appliesTo).toBe("planner");
    expect(byName.get("pre-launch-audit")?.appliesTo).toBe("gate");
    expect(byName.get("pre-launch-audit")?.verifyScript).toContain("verify.sh");
  });
});

// ---------------------------------------------------------------------------
// Wave 5 exit: a run uses pre-launch-audit as its gate task
// ---------------------------------------------------------------------------

describe("Wave 5 exit: gate task driven by the pre-launch-audit pack", () => {
  const gatePack = (): SkillPack => {
    const packs = loadSkillPacks([BUNDLED]);
    const p = packs.find((x) => x.name === "pre-launch-audit");
    if (!p?.verifyScript) throw new Error("pre-launch-audit pack missing");
    return p;
  };

  const plan = (_repo: string): TaskSpec[] => [
    {
      id: "T1",
      outcome: "feature lands",
      type: "bootstrap-check",
      dependsOn: [],
      verify: "true"
    },
    {
      id: "T2",
      outcome: "pre-launch audit passes with zero blockers",
      type: "gate",
      dependsOn: ["T1"],
      verify: `bash ${gatePack().verifyScript}`
    }
  ];

  it("gate FAILS while the audit report is missing", async () => {
    const repo = mkdtempSync(join(tmpdir(), "ns-gate-"));
    const provider = new FakeProvider({
      tasks: {
        T1: { failuresBeforeSuccess: 0, transcript: "ok" },
        T2: { failuresBeforeSuccess: 0, transcript: "claims audit done, wrote nothing" }
      }
    });
    // Real ShellVerifier so verify.sh actually runs in the repo.
    const loop = new Loop(provider, new ShellVerifier(), {
      repoPath: repo,
      maxAttemptsPerTask: 1,
      maxConsecutiveFailures: 5
    });
    const report = await loop.run(plan(repo));
    expect(report.tasks[1]?.state).toBe("failed");
    expect(report.completed).toBe(false);
  });

  it("gate FAILS when the report contains a blocker", async () => {
    const repo = mkdtempSync(join(tmpdir(), "ns-gate-"));
    writeFileSync(
      join(repo, "nightsmith-audit.md"),
      "# audit\n\n## Blockers\n- [BLOCKER] committed API key in config.js\n\n## Warnings\nNONE\n"
    );
    const v = new ShellVerifier();
    const result = await v.run(`bash ${gatePack().verifyScript}`, repo);
    expect(result.ok).toBe(false);
    expect(result.output).toContain("blockers present");
  });

  it("run completes when the gate task produces a zero-blocker report", async () => {
    const repo = mkdtempSync(join(tmpdir(), "ns-gate-"));
    // Provider that "does the audit work" on its T2 session, like a real
    // executor following the pack's SKILL.md instructions.
    const provider = new (class extends FakeProvider {
      override async runTask(
        ...args: Parameters<FakeProvider["runTask"]>
      ): ReturnType<FakeProvider["runTask"]> {
        const [spec] = args;
        if (spec.id === "T2") {
          writeFileSync(
            join(repo, "nightsmith-audit.md"),
            [
              "# nightsmith pre-launch audit",
              "",
              "- date: 2026-08-30",
              "- scope: T1",
              "",
              "## Blockers",
              "NONE",
              "",
              "## Warnings",
              "- [WARN] one TODO left in fake.ts",
              "",
              "## Checks run",
              "- true: exit 0",
              ""
            ].join("\n")
          );
        }
        return super.runTask(...args);
      }
    })({
      tasks: {
        T1: { failuresBeforeSuccess: 0, transcript: "ok" },
        T2: { failuresBeforeSuccess: 0, transcript: "audit written" }
      }
    });

    const loop = new Loop(provider, new ShellVerifier(), {
      repoPath: repo,
      maxAttemptsPerTask: 1
    });
    const report = await loop.run(plan(repo));
    expect(report.completed).toBe(true);
    expect(report.tasks[1]?.state).toBe("done");
  });

  it("gate pack instructions reach the executor prompt on gate tasks", () => {
    const packs = loadSkillPacks([BUNDLED]);
    const gateTask: TaskSpec = {
      id: "T2",
      outcome: "audit",
      type: "gate",
      dependsOn: [],
      verify: "bash verify.sh"
    };
    const prompt = buildTaskPrompt(gateTask, packs);
    expect(prompt).toContain("nightsmith-audit.md");
    expect(prompt).toContain("Blockers");
    // Executor packs also present (autonomous-loop applies to every task).
    expect(prompt).toContain("skill pack: autonomous-loop");
  });
});
