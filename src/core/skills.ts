import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";

/**
 * Skill packs (§ Wave 5): reusable method/heuristic documents loaded into
 * planner, executor, verifier, or gate sessions.
 *
 * Pack layout:
 *   <dir>/SKILL.md        — yaml frontmatter + markdown body (required)
 *   <dir>/scripts/        — optional helper scripts referenced by the body
 *   <dir>/verify.sh       — optional; gate packs use it as the gate check
 *
 * Frontmatter fields:
 *   name         (required) pack id, [a-z0-9-]
 *   description  (required) one-liner shown in listings
 *   applies_to   (required) planner | executor | verifier | gate
 *   stack_match  (optional) globs matched against detected stacks
 */

export type SkillRole = "planner" | "executor" | "verifier" | "gate";

export interface SkillPack {
  name: string;
  description: string;
  appliesTo: SkillRole;
  stackMatch: string[];
  body: string;
  dir: string;
  /** Present when the pack ships a verify.sh (gate packs). */
  verifyScript?: string;
  scripts: string[];
}

export class SkillLoadError extends Error {
  constructor(
    readonly packDir: string,
    message: string
  ) {
    super(`skill pack at ${packDir}: ${message}`);
    this.name = "SkillLoadError";
  }
}

const ROLES: readonly SkillRole[] = ["planner", "executor", "verifier", "gate"];

/** Load one pack directory; throws SkillLoadError on malformed packs. */
export function loadSkillPack(dir: string): SkillPack {
  const mdPath = join(dir, "SKILL.md");
  if (!existsSync(mdPath)) {
    throw new SkillLoadError(dir, "missing SKILL.md");
  }
  const raw = readFileSync(mdPath, "utf8");
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) {
    throw new SkillLoadError(dir, "SKILL.md has no yaml frontmatter block");
  }

  let fm: Record<string, unknown>;
  try {
    fm = (parseYaml(match[1] ?? "") ?? {}) as Record<string, unknown>;
  } catch (err) {
    throw new SkillLoadError(dir, `frontmatter parse error: ${(err as Error).message}`);
  }

  const name = typeof fm.name === "string" ? fm.name : "";
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) {
    throw new SkillLoadError(dir, `invalid or missing name: ${JSON.stringify(fm.name)}`);
  }
  const description = typeof fm.description === "string" ? fm.description.trim() : "";
  if (!description) {
    throw new SkillLoadError(dir, "missing description");
  }
  const appliesTo = fm.applies_to as SkillRole;
  if (!ROLES.includes(appliesTo)) {
    throw new SkillLoadError(
      dir,
      `applies_to must be one of ${ROLES.join("|")}, got ${JSON.stringify(fm.applies_to)}`
    );
  }
  const stackMatch = Array.isArray(fm.stack_match) ? fm.stack_match.map(String) : [];

  const scriptsDir = join(dir, "scripts");
  const scripts = existsSync(scriptsDir)
    ? readdirSync(scriptsDir)
        .filter((f) => statSync(join(scriptsDir, f)).isFile())
        .map((f) => join(scriptsDir, f))
    : [];

  const verifyPath = join(dir, "verify.sh");
  const pack: SkillPack = {
    name,
    description,
    appliesTo,
    stackMatch,
    body: (match[2] ?? "").trim(),
    dir,
    scripts
  };
  if (existsSync(verifyPath)) pack.verifyScript = verifyPath;

  if (appliesTo === "gate" && !pack.verifyScript) {
    throw new SkillLoadError(dir, "gate packs must ship a verify.sh (the gate check)");
  }
  return pack;
}

/** Load every pack under one or more roots. Malformed packs throw. */
export function loadSkillPacks(roots: string[]): SkillPack[] {
  const packs: SkillPack[] = [];
  const seen = new Set<string>();
  for (const root of roots) {
    if (!existsSync(root)) continue;
    for (const entry of readdirSync(root).sort()) {
      const dir = join(root, entry);
      if (!statSync(dir).isDirectory()) continue;
      if (!existsSync(join(dir, "SKILL.md"))) continue;
      const pack = loadSkillPack(dir);
      if (seen.has(pack.name)) {
        throw new SkillLoadError(dir, `duplicate pack name '${pack.name}'`);
      }
      seen.add(pack.name);
      packs.push(pack);
    }
  }
  return packs;
}

/** Select packs for a role, honoring stack_match globs when stacks given. */
export function selectPacks(
  packs: SkillPack[],
  role: SkillRole,
  stacks?: string[]
): SkillPack[] {
  return packs.filter((p) => {
    if (p.appliesTo !== role) return false;
    if (p.stackMatch.length === 0 || !stacks) return true;
    return p.stackMatch.some((pattern) =>
      stacks.some((s) => globMatch(pattern, s))
    );
  });
}

function globMatch(pattern: string, value: string): boolean {
  const re = new RegExp(
    "^" +
      pattern
        .split("*")
        .map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
        .join(".*") +
      "$"
  );
  return re.test(value);
}

/**
 * Skim-before-trust: packs are prompt-injected instructions. Render a
 * warning banner the CLI shows the first time a pack (by content) is used,
 * so users skim what they are about to hand their agent.
 */
export function skimWarning(pack: SkillPack): string {
  return [
    `⚠ skill pack '${pack.name}' (${pack.appliesTo}) will be injected into agent sessions.`,
    `  ${pack.description}`,
    `  Packs are instructions — skim ${join(pack.dir, "SKILL.md")} before trusting it.`
  ].join("\n");
}

/** Render packs as a prompt section for a session of the given role. */
export function renderPacksForPrompt(packs: SkillPack[], role: SkillRole): string {
  const chosen = packs.filter((p) => p.appliesTo === role);
  if (chosen.length === 0) return "";
  const sections = chosen.map((p) =>
    [`=== skill pack: ${p.name} ===`, p.body].join("\n")
  );
  return [
    `The following ${role} skill pack(s) define the method you must follow:`,
    "",
    ...sections
  ].join("\n");
}
