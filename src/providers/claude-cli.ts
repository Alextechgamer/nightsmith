import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  PreflightResult,
  PricingTable,
  ProviderAdapter,
  RunCtx,
  TaskRunResult,
  TaskSpec,
  UsageEvent
} from "../core/types.js";
import { renderPacksForPrompt, type SkillPack } from "../core/skills.js";

/**
 * Shape of the `claude -p --output-format json` result payload (the fields we
 * read; verified against Claude Code 2.x). Everything is optional — usage
 * parsing failure degrades to an estimate, never a crash.
 */
interface ClaudeJsonResult {
  is_error?: boolean;
  subtype?: string;
  result?: string;
  session_id?: string;
  total_cost_usd?: number;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
  };
}

export interface ClaudeCliOptions {
  /** Binary name/path; default "claude". */
  binary?: string;
  /** Max wall-clock per session. */
  timeoutMs?: number;
  /** Directory where transcripts are written. */
  transcriptDir?: string;
  /** Extra CLI args (e.g. --model). */
  extraArgs?: string[];
  /** Permission mode passed through to the CLI. */
  permissionMode?: "acceptEdits" | "bypassPermissions" | "default" | "plan";
  /** Skill packs; executor packs are injected into every task prompt. */
  skillPacks?: SkillPack[];
}

/**
 * cli-subscription adapter: shells out to the official `claude` binary the
 * user is already logged into. Never sees or handles credentials — login is
 * a one-time human step owned by the vendor tool.
 */
export class ClaudeCliProvider implements ProviderAdapter {
  readonly id = "claude-cli";
  readonly displayName = "Claude Code CLI (subscription)";
  readonly authMode = "cli-subscription" as const;

  private binary: string;
  private timeoutMs: number;

  constructor(private opts: ClaudeCliOptions = {}) {
    this.binary = opts.binary ?? "claude";
    this.timeoutMs = opts.timeoutMs ?? 30 * 60 * 1000;
  }

  async preflight(): Promise<PreflightResult> {
    try {
      const { code, stdout } = await this.exec(["--version"], undefined, 15_000);
      if (code !== 0) {
        return { ok: false, details: `\`${this.binary} --version\` exited ${code}` };
      }
      return { ok: true, details: `found ${stdout.trim()}` };
    } catch (err) {
      return {
        ok: false,
        details: `claude CLI not runnable: ${(err as Error).message}. Install it and log in once (the login is owned by the vendor tool).`
      };
    }
  }

  async runTask(spec: TaskSpec, ctx: RunCtx): Promise<TaskRunResult> {
    const prompt = buildTaskPrompt(spec, this.opts.skillPacks);
    const args = [
      "-p",
      "--output-format",
      "json",
      "--permission-mode",
      this.opts.permissionMode ?? "acceptEdits",
      ...(this.opts.extraArgs ?? [])
    ];

    const { code, stdout, stderr } = await this.exec(args, prompt, this.timeoutMs, ctx.repoPath);

    const transcriptRef = this.writeTranscript(spec, ctx, stdout || stderr);

    const parsed = safeParseJson(stdout);
    const usage = parseUsage(parsed, stdout);
    const reportedCost = parseReportedCost(parsed);

    if (code !== 0 || parsed?.is_error) {
      const failResult: TaskRunResult = {
        transcriptRef,
        usage,
        exitStatus: code !== 0 && parsed === null ? "error" : "failure",
        artifacts: []
      };
      if (reportedCost !== undefined) failResult.reportedCostUSD = reportedCost;
      return failResult;
    }
    const okResult: TaskRunResult = {
      transcriptRef,
      usage,
      exitStatus: "success",
      artifacts: []
    };
    if (reportedCost !== undefined) okResult.reportedCostUSD = reportedCost;
    return okResult;
  }

  pricing(): PricingTable {
    return {
      kind: "subscription",
      // API-equivalent rates for reporting; authoritative table in pricing/.
      perMTok: { input: 3, output: 15, cache: 0.3 }
    };
  }

  private writeTranscript(spec: TaskSpec, ctx: RunCtx, content: string): string {
    const dir = this.opts.transcriptDir;
    if (!dir) return `claude-cli:${spec.id}:attempt-${ctx.attempt}`;
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${spec.id}-attempt-${ctx.attempt}.json`);
    writeFileSync(file, content);
    return file;
  }

  private exec(
    args: string[],
    stdin?: string,
    timeoutMs?: number,
    cwd?: string
  ): Promise<{ code: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      const child = spawn(this.binary, args, {
        cwd: cwd ?? process.cwd(),
        stdio: ["pipe", "pipe", "pipe"]
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (c: Buffer) => (stdout += c.toString()));
      child.stderr.on("data", (c: Buffer) => (stderr += c.toString()));

      const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs ?? this.timeoutMs);

      child.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code, stdout, stderr });
      });

      if (stdin !== undefined) {
        child.stdin.write(stdin);
      }
      child.stdin.end();
    });
  }
}

export function buildTaskPrompt(spec: TaskSpec, packs?: SkillPack[]): string {
  const packSection = packs?.length ? renderPacksForPrompt(packs, "executor") : "";
  const gateSection =
    spec.type === "gate" && packs?.length ? renderPacksForPrompt(packs, "gate") : "";
  return [
    `You are executing one task from a nightsmith plan inside this repository.`,
    ``,
    `Task ${spec.id} (${spec.type}): ${spec.outcome}`,
    ``,
    `The task is complete when this command passes:`,
    `  ${spec.verify}`,
    ``,
    `Rules:`,
    `- Work only inside this repository.`,
    `- Implement the smallest change that makes the verify command pass.`,
    spec.type === "preserve-behavior" && spec.paths?.length
      ? `- You may ONLY modify these paths: ${spec.paths.join(", ")}`
      : ``,
    `- Do not commit; nightsmith owns git.`,
    `- Run the verify command yourself before finishing.`,
    packSection ? `` : ``,
    packSection,
    gateSection ? `` : ``,
    gateSection
  ]
    .filter((l) => l !== ``)
    .join("\n");
}

function safeParseJson(text: string): ClaudeJsonResult | null {
  try {
    return JSON.parse(text) as ClaudeJsonResult;
  } catch {
    // Some failure modes print human text before/after JSON; try last line.
    const lastBrace = text.lastIndexOf("{");
    if (lastBrace > 0) {
      try {
        return JSON.parse(text.slice(lastBrace)) as ClaudeJsonResult;
      } catch {
        return null;
      }
    }
    return null;
  }
}

/**
 * Parse usage from the CLI's structured output. On failure, estimate from
 * transcript length (~4 chars/token) and mark the row estimated — degrade
 * honestly, never silently.
 */
export function parseUsage(parsed: ClaudeJsonResult | null, rawOutput: string): UsageEvent {
  const u = parsed?.usage;
  if (
    u &&
    typeof u.input_tokens === "number" &&
    typeof u.output_tokens === "number"
  ) {
    const usage: UsageEvent = {
      inputTokens: u.input_tokens,
      outputTokens: u.output_tokens,
      estimated: false
    };
    if (typeof u.cache_read_input_tokens === "number") {
      usage.cacheTokens = u.cache_read_input_tokens;
    }
    if (typeof u.cache_creation_input_tokens === "number") {
      usage.cacheWriteTokens = u.cache_creation_input_tokens;
    }
    return usage;
  }
  return {
    inputTokens: Math.ceil(rawOutput.length / 4),
    outputTokens: Math.ceil(rawOutput.length / 8),
    estimated: true
  };
}

/** Extract the CLI's own reported total cost, when present. */
export function parseReportedCost(parsed: ClaudeJsonResult | null): number | undefined {
  return typeof parsed?.total_cost_usd === "number" ? parsed.total_cost_usd : undefined;
}
