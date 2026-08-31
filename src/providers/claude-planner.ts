import { spawn } from "node:child_process";
import type { UsageEvent } from "../core/types.js";
import type { PlannerBackend } from "../core/planner.js";
import { parseUsage, parseReportedCost } from "./claude-cli.js";

/**
 * Claude planning backend: one headless CLI session per planning iteration.
 * Read-only intent — the planner analyzes and writes a plan, it must not
 * modify the repo, so the session runs with default (restricted) permissions
 * and no working-directory write expectation.
 */
export class ClaudeCliPlannerBackend implements PlannerBackend {
  readonly id = "claude-cli";

  constructor(
    private opts: {
      binary?: string;
      timeoutMs?: number;
      cwd?: string;
      extraArgs?: string[];
    } = {}
  ) {}

  generate(prompt: string): Promise<{
    text: string;
    usage: UsageEvent;
    reportedCostUSD?: number;
  }> {
    const binary = this.opts.binary ?? "claude";
    const args = [
      "-p",
      "--output-format",
      "json",
      ...(this.opts.extraArgs ?? [])
    ];
    return new Promise((resolve, reject) => {
      const child = spawn(binary, args, {
        cwd: this.opts.cwd ?? process.cwd(),
        stdio: ["pipe", "pipe", "pipe"]
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (c: Buffer) => (stdout += c.toString()));
      child.stderr.on("data", (c: Buffer) => (stderr += c.toString()));
      const timer = setTimeout(
        () => child.kill("SIGKILL"),
        this.opts.timeoutMs ?? 15 * 60 * 1000
      );
      child.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on("close", () => {
        clearTimeout(timer);
        let parsed: { result?: string } | null = null;
        try {
          parsed = JSON.parse(stdout) as { result?: string };
        } catch {
          parsed = null;
        }
        const usage = parseUsage(parsed, stdout || stderr);
        const text =
          parsed && typeof parsed.result === "string" ? parsed.result : stdout;
        const reported = parseReportedCost(parsed);
        resolve(
          reported !== undefined
            ? { text, usage, reportedCostUSD: reported }
            : { text, usage }
        );
      });
      child.stdin.write(prompt);
      child.stdin.end();
    });
  }
}

/** Scripted planning backend for tests: returns queued responses in order. */
export class FakePlannerBackend implements PlannerBackend {
  readonly id = "fake-planner";
  readonly prompts: string[] = [];
  private queue: string[];

  constructor(
    responses: string[],
    private usage: UsageEvent = { inputTokens: 5000, outputTokens: 1500, estimated: false }
  ) {
    this.queue = [...responses];
  }

  generate(prompt: string): Promise<{ text: string; usage: UsageEvent }> {
    this.prompts.push(prompt);
    const text = this.queue.length > 1 ? (this.queue.shift() as string) : (this.queue[0] ?? "");
    return Promise.resolve({ text, usage: { ...this.usage } });
  }
}
