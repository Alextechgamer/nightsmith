import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { DiffInspector } from "./types.js";

const execFileP = promisify(execFile);

/**
 * Git operations for nightsmith runs. Everything happens on a dedicated
 * work branch — never main. There is deliberately NO merge capability in
 * this module or anywhere else in the codebase (see tests/no-merge.spec.ts).
 */

export async function git(
  repoPath: string,
  args: string[]
): Promise<{ stdout: string; stderr: string }> {
  const { stdout, stderr } = await execFileP("git", args, {
    cwd: repoPath,
    maxBuffer: 16 * 1024 * 1024
  });
  return { stdout, stderr };
}

export async function currentBranch(repoPath: string): Promise<string> {
  const { stdout } = await git(repoPath, ["rev-parse", "--abbrev-ref", "HEAD"]);
  return stdout.trim();
}

/** Create (or reuse) the run's work branch off the current HEAD. */
export async function ensureWorkBranch(
  repoPath: string,
  branch: string
): Promise<void> {
  const existing = await git(repoPath, ["branch", "--list", branch]);
  if (existing.stdout.trim() === "") {
    await git(repoPath, ["checkout", "-b", branch]);
  } else {
    await git(repoPath, ["checkout", branch]);
  }
}

/** Refuse to operate when HEAD is on a protected branch. */
export async function assertNotProtected(repoPath: string): Promise<void> {
  const branch = await currentBranch(repoPath);
  if (branch === "main" || branch === "master") {
    throw new Error(
      `refusing to execute on protected branch '${branch}' — nightsmith works on a dedicated run branch only`
    );
  }
}

/**
 * Pathspec that leaves nightsmith's own in-repo state (transcripts, progress)
 * out of every staging, cleanliness and rollback decision: it is never part
 * of a task's change, and a rollback must never delete it.
 */
const STATE_EXCLUDE = ":(exclude).nightsmith*";

/** Stage everything and commit; returns false when there was nothing to commit. */
export async function commitAll(
  repoPath: string,
  message: string
): Promise<boolean> {
  await git(repoPath, ["add", "-A", "--", ".", STATE_EXCLUDE]);
  const { stdout } = await git(repoPath, ["diff", "--cached", "--name-only"]);
  if (stdout.trim() === "") return false;
  await git(repoPath, ["commit", "-m", message]);
  return true;
}

/** The commit HEAD points at. */
export async function headCommit(repoPath: string): Promise<string> {
  const { stdout } = await git(repoPath, ["rev-parse", "HEAD"]);
  return stdout.trim();
}

/**
 * Refuse to start on a working tree with uncommitted or untracked
 * (non-ignored) changes: a run commits whatever its tasks leave behind, so a
 * pre-existing edit would otherwise ride along into the PR unverified.
 */
export async function assertCleanTree(repoPath: string): Promise<void> {
  const { stdout } = await git(repoPath, ["status", "--porcelain", "--", ".", STATE_EXCLUDE]);
  if (stdout.trim() !== "") {
    throw new Error(
      `refusing to run on a dirty working tree — commit or stash these first:\n${stdout.trimEnd()}`
    );
  }
}

/**
 * Roll the working tree back to `ref`: drops commits after it, staged and
 * unstaged edits, and untracked (non-ignored) files. Used to discard a task
 * attempt that did not verify, so no later commit can pick its changes up.
 */
export async function discardChanges(repoPath: string, ref: string): Promise<void> {
  await git(repoPath, ["reset", "-q", "--hard", ref]);
  await git(repoPath, ["clean", "-fdq", "-e", ".nightsmith*"]);
}

/** Commits on `branch` that are not on `base`, oldest first. */
export async function commitsBetween(
  repoPath: string,
  base: string,
  branch: string
): Promise<string[]> {
  const { stdout } = await git(repoPath, ["rev-list", "--reverse", `${base}..${branch}`]);
  return stdout.split("\n").map((l) => l.trim()).filter((l) => l !== "");
}

export async function pushBranch(
  repoPath: string,
  branch: string
): Promise<void> {
  await git(repoPath, ["push", "-u", "origin", branch]);
}

/** Paths changed but not yet committed (working tree vs HEAD). */
export class GitDiffInspector implements DiffInspector {
  async changedPaths(repoPath: string): Promise<string[]> {
    const { stdout } = await git(repoPath, ["status", "--porcelain", "--", ".", STATE_EXCLUDE]);
    return stdout
      .split("\n")
      .filter((l) => l.trim() !== "")
      .map((l) => {
        // porcelain: XY <path> (or "XY old -> new" for renames)
        const rest = l.slice(3);
        const arrow = rest.indexOf(" -> ");
        return (arrow >= 0 ? rest.slice(arrow + 4) : rest).trim();
      });
  }
}

/** Diff of the run branch against a base branch (committed work). */
export async function branchDiffStat(
  repoPath: string,
  base: string,
  branch: string
): Promise<string> {
  const { stdout } = await git(repoPath, ["diff", "--stat", `${base}...${branch}`]);
  return stdout.trim();
}
