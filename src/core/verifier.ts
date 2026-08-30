import { spawn } from "node:child_process";
import type { Verifier, VerifyResult } from "./types.js";

/**
 * Runs verify commands as real subprocesses — a session separate from the
 * executor. The exit code is the only truth: a task is done because its
 * check passed, never because the executor claimed success.
 */
export class ShellVerifier implements Verifier {
  constructor(private timeoutMs = 10 * 60 * 1000) {}

  run(command: string, cwd: string): Promise<VerifyResult> {
    const started = Date.now();
    return new Promise((resolve) => {
      const child = spawn("bash", ["-c", command], {
        cwd,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, NIGHTSMITH_VERIFY: "1" }
      });

      let output = "";
      const cap = 64 * 1024;
      const collect = (chunk: Buffer): void => {
        if (output.length < cap) output += chunk.toString();
      };
      child.stdout.on("data", collect);
      child.stderr.on("data", collect);

      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        output += "\n[nightsmith] verify timed out";
      }, this.timeoutMs);

      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({
          ok: code === 0,
          exitCode: code,
          output: output.slice(0, cap),
          durationMs: Date.now() - started
        });
      });
      child.on("error", (err) => {
        clearTimeout(timer);
        resolve({
          ok: false,
          exitCode: null,
          output: `[nightsmith] verify spawn error: ${err.message}`,
          durationMs: Date.now() - started
        });
      });
    });
  }
}

/** Scriptable verifier for tests: returns queued results per command. */
export class FakeVerifier implements Verifier {
  readonly calls: Array<{ command: string; cwd: string }> = [];
  private queues = new Map<string, boolean[]>();
  private fallback: boolean;

  constructor(opts: { fallback?: boolean } = {}) {
    this.fallback = opts.fallback ?? true;
  }

  /** Queue results for a command; consumed in order, last value repeats. */
  script(command: string, results: boolean[]): void {
    this.queues.set(command, [...results]);
  }

  run(command: string, cwd: string): Promise<VerifyResult> {
    this.calls.push({ command, cwd });
    const queue = this.queues.get(command);
    let ok = this.fallback;
    if (queue && queue.length > 0) {
      ok = queue.length === 1 ? (queue[0] as boolean) : (queue.shift() as boolean);
    }
    return Promise.resolve({
      ok,
      exitCode: ok ? 0 : 1,
      output: ok ? "fake verify: pass" : "fake verify: fail",
      durationMs: 1
    });
  }
}
