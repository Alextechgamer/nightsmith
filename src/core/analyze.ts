import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

/**
 * Manifest-driven repo analysis (project-skill-template logic): read the
 * ACTUAL dependency manifests, not vibes. On large repos the planner works
 * from manifests + tree + sampled files, never a full-repo read.
 */

export interface RepoAnalysis {
  stacks: string[];
  /** Manifest file name -> raw content (truncated). */
  manifests: Record<string, string>;
  /** Relative paths, capped. */
  tree: string[];
  /** Detected test/check commands, best first. */
  testCommands: string[];
  /** True when no test infrastructure was detected (bootstrap path). */
  hasTestInfra: boolean;
  sampledFiles: Record<string, string>;
}

const MANIFEST_FILES = [
  "package.json",
  "pyproject.toml",
  "setup.py",
  "requirements.txt",
  "Cargo.toml",
  "go.mod",
  "composer.json",
  "Gemfile",
  "pom.xml",
  "build.gradle"
] as const;

const IGNORE_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "target",
  ".venv",
  "venv",
  "__pycache__",
  ".next",
  "coverage",
  "vendor"
]);

const MANIFEST_CAP = 6_000;
const SAMPLE_CAP = 4_000;
const TREE_CAP = 400;

export function analyzeRepo(repoPath: string): RepoAnalysis {
  const manifests: Record<string, string> = {};
  for (const name of MANIFEST_FILES) {
    const p = join(repoPath, name);
    if (existsSync(p)) {
      manifests[name] = readFileSync(p, "utf8").slice(0, MANIFEST_CAP);
    }
  }

  const tree = walkTree(repoPath, repoPath, TREE_CAP);
  const stacks = detectStacks(manifests, tree);
  const { testCommands, hasTestInfra } = detectTestInfra(repoPath, manifests, tree);
  const sampledFiles = sampleFiles(repoPath, tree);

  return { stacks, manifests, tree, testCommands, hasTestInfra, sampledFiles };
}

function walkTree(root: string, dir: string, cap: number): string[] {
  const out: string[] = [];
  const stack = [dir];
  while (stack.length > 0 && out.length < cap) {
    const current = stack.pop() as string;
    let entries: string[];
    try {
      entries = readdirSync(current);
    } catch {
      continue;
    }
    for (const entry of entries.sort()) {
      if (out.length >= cap) break;
      const full = join(current, entry);
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        if (!IGNORE_DIRS.has(entry) && !entry.startsWith(".")) stack.push(full);
      } else {
        out.push(relative(root, full));
      }
    }
  }
  return out.sort();
}

function detectStacks(
  manifests: Record<string, string>,
  tree: string[]
): string[] {
  const stacks: string[] = [];
  if (manifests["package.json"]) {
    stacks.push("node");
    try {
      const pkg = JSON.parse(manifests["package.json"]) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      const deps = { ...pkg.dependencies, ...pkg.devDependencies };
      if (deps["typescript"]) stacks.push("typescript");
      if (deps["react"]) stacks.push("react");
      if (deps["next"]) stacks.push("nextjs");
      if (deps["express"] || deps["fastify"] || deps["koa"]) stacks.push("node-server");
    } catch {
      /* malformed package.json: stack detection stays coarse */
    }
  }
  if (manifests["pyproject.toml"] || manifests["setup.py"] || manifests["requirements.txt"]) {
    stacks.push("python");
    const py = (manifests["pyproject.toml"] ?? "") + (manifests["requirements.txt"] ?? "");
    if (/django/i.test(py)) stacks.push("django");
    if (/flask/i.test(py)) stacks.push("flask");
    if (/fastapi/i.test(py)) stacks.push("fastapi");
  }
  if (manifests["Cargo.toml"]) stacks.push("rust");
  if (manifests["go.mod"]) stacks.push("go");
  if (stacks.length === 0 && tree.some((f) => f.endsWith(".sh"))) stacks.push("shell");
  return stacks;
}

function detectTestInfra(
  repoPath: string,
  manifests: Record<string, string>,
  tree: string[]
): { testCommands: string[]; hasTestInfra: boolean } {
  const commands: string[] = [];

  if (manifests["package.json"]) {
    try {
      const pkg = JSON.parse(manifests["package.json"]) as {
        scripts?: Record<string, string>;
      };
      const test = pkg.scripts?.["test"];
      if (test && !/no test specified/.test(test)) commands.push("npm test");
      if (pkg.scripts?.["lint"]) commands.push("npm run lint");
      if (pkg.scripts?.["build"]) commands.push("npm run build");
    } catch {
      /* ignore */
    }
  }

  const pyTests = tree.filter(
    (f) => /(^|\/)test_[^/]+\.py$/.test(f) || /(^|\/)[^/]+_test\.py$/.test(f) || /^tests?\//.test(f)
  );
  if (manifests["pyproject.toml"] || manifests["requirements.txt"] || manifests["setup.py"]) {
    const py = manifests["pyproject.toml"] ?? "";
    if (/pytest/.test(py) || pyTests.some((f) => f.endsWith(".py"))) {
      commands.push("python -m pytest");
    }
  }
  if (manifests["Cargo.toml"]) commands.push("cargo test");
  if (manifests["go.mod"] && tree.some((f) => f.endsWith("_test.go"))) {
    commands.push("go test ./...");
  }
  if (existsSync(join(repoPath, "Makefile"))) {
    const mk = readFileSync(join(repoPath, "Makefile"), "utf8");
    if (/^test:/m.test(mk)) commands.push("make test");
  }

  // "Test infra exists" means a test RUNNER is wired, not just a build script.
  const hasTestInfra = commands.some((c) => /test|pytest/.test(c));
  return { testCommands: commands, hasTestInfra };
}

function sampleFiles(repoPath: string, tree: string[]): Record<string, string> {
  const interesting = [
    "README.md",
    "readme.md",
    "src/index.ts",
    "src/main.ts",
    "src/index.js",
    "index.js",
    "main.py",
    "src/main.py",
    "app.py",
    "src/lib.rs",
    "main.go"
  ];
  const sampled: Record<string, string> = {};
  for (const f of interesting) {
    if (tree.includes(f)) {
      try {
        sampled[f] = readFileSync(join(repoPath, f), "utf8").slice(0, SAMPLE_CAP);
      } catch {
        /* skip unreadable */
      }
    }
    if (Object.keys(sampled).length >= 4) break;
  }
  return sampled;
}

/** Render the analysis as planner-prompt context. */
export function renderAnalysis(a: RepoAnalysis): string {
  const lines: string[] = [
    `Detected stacks: ${a.stacks.join(", ") || "unknown"}`,
    `Test infrastructure: ${a.hasTestInfra ? `present (${a.testCommands.join("; ")})` : "NONE DETECTED"}`,
    "",
    "File tree (capped):",
    ...a.tree.slice(0, 200).map((f) => `  ${f}`),
    ""
  ];
  for (const [name, content] of Object.entries(a.manifests)) {
    lines.push(`--- ${name} ---`, content, "");
  }
  for (const [name, content] of Object.entries(a.sampledFiles)) {
    lines.push(`--- sampled: ${name} ---`, content, "");
  }
  return lines.join("\n");
}
