import type {
  PreflightResult,
  PricingTable,
  ProviderAdapter,
  RunCtx,
  TaskRunResult,
  TaskSpec
} from "../core/types.js";
import { ClaudeCliProvider, type ClaudeCliOptions } from "./claude-cli.js";

/**
 * api-key adapter for Claude.
 *
 * v0.1 design decision: rather than re-implementing an agentic executor on
 * the raw SDK, api-key mode drives the same official Claude Code binary in
 * headless mode with ANTHROPIC_API_KEY set for the child process only. The
 * key is read from the environment (or an env var the user names in config)
 * at spawn time; nightsmith never stores it, logs it, or writes it to disk.
 * Costs are real dollars (kind: "api"), not API-equivalents.
 */
export class ClaudeApiProvider implements ProviderAdapter {
  readonly id = "claude-api";
  readonly displayName = "Claude (API key)";
  readonly authMode = "api-key" as const;

  private inner: ClaudeCliProvider;
  private keyEnvVar: string;

  constructor(opts: ClaudeCliOptions & { keyEnvVar?: string } = {}) {
    this.keyEnvVar = opts.keyEnvVar ?? "ANTHROPIC_API_KEY";
    this.inner = new ClaudeCliProvider(opts);
  }

  async preflight(): Promise<PreflightResult> {
    if (!process.env[this.keyEnvVar]) {
      return {
        ok: false,
        details: `env var ${this.keyEnvVar} is not set (nightsmith never stores keys; export it in your shell or systemd unit)`
      };
    }
    const cli = await this.inner.preflight();
    if (!cli.ok) return cli;
    return { ok: true, details: `${cli.details}; using key from $${this.keyEnvVar}` };
  }

  runTask(spec: TaskSpec, ctx: RunCtx): Promise<TaskRunResult> {
    // The CLI child inherits process.env, including the key — no copies made.
    return this.inner.runTask(spec, ctx);
  }

  pricing(): PricingTable {
    return { kind: "api", perMTok: { input: 3, output: 15, cache: 0.3 } };
  }
}
