import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import type { TaskRecord, TaskState } from "./types.js";

export interface ProgressData {
  version: 1;
  runId: string;
  tasks: Record<string, TaskRecord>;
  log: string[];
}

/**
 * progress.md is the loop's durable memory: a human-readable log plus a
 * machine-readable JSON block. A fresh session resumes from it with zero
 * re-discovery, and a corrupted file degrades to a fresh start rather than
 * crashing the run.
 */
export class ProgressStore {
  constructor(readonly filePath: string) {}

  load(): ProgressData | null {
    if (!existsSync(this.filePath)) return null;
    try {
      const text = readFileSync(this.filePath, "utf8");
      const match = text.match(/```json\r?\n([\s\S]*?)```/);
      if (!match) return null;
      const data = JSON.parse(match[1] ?? "") as ProgressData;
      if (data.version !== 1 || typeof data.tasks !== "object" || data.tasks === null) {
        return null;
      }
      // Sanity-check states; unknown values mean corruption.
      const valid: TaskState[] = ["pending", "running", "done", "failed", "bounced", "blocked"];
      for (const rec of Object.values(data.tasks)) {
        if (!valid.includes(rec.state)) return null;
        if (typeof rec.attempts !== "number" || rec.attempts < 0) return null;
        if (rec.fingerprint !== undefined && typeof rec.fingerprint !== "string") return null;
      }
      return data;
    } catch {
      return null; // corrupted progress degrades to fresh start
    }
  }

  save(data: ProgressData): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const lines = [
      "# nightsmith progress",
      "",
      `Run: ${data.runId}`,
      "",
      "| task | state | attempts |",
      "|---|---|---|",
      ...Object.entries(data.tasks).map(
        ([id, r]) => `| ${id} | ${r.state} | ${r.attempts} |`
      ),
      "",
      "## Log",
      "",
      ...data.log.map((l) => `- ${l}`),
      "",
      "<!-- machine state: do not edit below -->",
      "```json",
      JSON.stringify(data, null, 2),
      "```",
      ""
    ];
    // Atomic write: temp file + rename, so a crash mid-write never corrupts.
    const tmp = this.filePath + ".tmp";
    writeFileSync(tmp, lines.join("\n"));
    renameSync(tmp, this.filePath);
  }
}

/**
 * Kill switch: `nightsmith stop` writes a sentinel file; the runner checks it
 * between tasks (and between attempts) and halts gracefully.
 */
export class KillSwitch {
  readonly sentinelPath: string;

  constructor(stateDir: string, runId: string) {
    this.sentinelPath = join(stateDir, `${runId}.stop`);
  }

  requested(): boolean {
    return existsSync(this.sentinelPath);
  }

  trigger(): void {
    mkdirSync(dirname(this.sentinelPath), { recursive: true });
    writeFileSync(this.sentinelPath, new Date().toISOString());
  }

  clear(): void {
    rmSync(this.sentinelPath, { force: true });
  }
}
