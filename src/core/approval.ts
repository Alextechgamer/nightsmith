import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { parsePlanMarkdown } from "./plan.js";
import type { TaskSpec } from "./types.js";

/**
 * Plan-approval checkpoint (§2.4): in non-autonomous runs the generated plan
 * is written to disk, the run pauses, and a human approves it — THE human
 * touchpoint. Approval is recorded as a marker line so a resumed process can
 * tell an approved plan from a draft.
 */

const APPROVAL_MARKER = "<!-- nightsmith:approved -->";

export function writeDraftPlan(path: string, planMarkdown: string): void {
  writeFileSync(path, planMarkdown);
}

export function isApproved(path: string): boolean {
  if (!existsSync(path)) return false;
  return readFileSync(path, "utf8").includes(APPROVAL_MARKER);
}

export function approvePlan(path: string): void {
  const text = readFileSync(path, "utf8");
  if (text.includes(APPROVAL_MARKER)) return;
  writeFileSync(path, text + "\n" + APPROVAL_MARKER + "\n");
}

/** Load an approved plan; throws if the file is missing or unapproved. */
export function loadApprovedPlan(path: string): TaskSpec[] {
  if (!existsSync(path)) {
    throw new Error(`plan not found: ${path}`);
  }
  if (!isApproved(path)) {
    throw new Error(
      `plan at ${path} is not approved yet — review it, then approve (nightsmith plan --approve)`
    );
  }
  return parsePlanMarkdown(readFileSync(path, "utf8"));
}

/**
 * Interactive approval for TTY use: shows a task summary and asks y/n.
 * Non-TTY (cron/CI) callers must use the explicit approve path instead.
 */
export async function promptApproval(
  path: string,
  tasks: TaskSpec[]
): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  process.stdout.write(
    [
      "",
      `Generated plan (${tasks.length} tasks):`,
      ...tasks.map(
        (t) =>
          `  ${t.id} [${t.type}] ${t.outcome}\n      verify: ${t.verify}` +
          (t.dependsOn.length ? `\n      after: ${t.dependsOn.join(", ")}` : "")
      ),
      "",
      `Approve this plan? [y/N] `
    ].join("\n")
  );
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer: string = await new Promise((res) => rl.question("", res));
  rl.close();
  const ok = /^y(es)?$/i.test(answer.trim());
  if (ok) approvePlan(path);
  return ok;
}
