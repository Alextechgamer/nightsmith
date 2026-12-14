import { appendFileSync, mkdirSync, readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseToml } from "smol-toml";
import type { LedgerRow, SessionCategory, UsageEvent } from "./types.js";

export interface ModelRates {
  display: string;
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
}

export interface PricingFile {
  schema: number;
  models: Record<string, ModelRates>;
}

/** Load a versioned pricing table (pricing/*.toml). */
export function loadPricing(path?: string): PricingFile {
  const resolved =
    path ??
    join(dirname(fileURLToPath(import.meta.url)), "..", "..", "pricing", "claude.toml");
  const raw = parseToml(readFileSync(resolved, "utf8")) as unknown as PricingFile;
  if (raw.schema !== 1 || typeof raw.models !== "object") {
    throw new Error(`unsupported pricing schema in ${resolved}`);
  }
  return raw;
}

/** Compute the $ (or API-equivalent) cost of one usage event. */
export function costOf(
  usage: UsageEvent,
  model: string,
  pricing: PricingFile
): number {
  const rates = pricing.models[model] ?? pricing.models["default"];
  if (!rates) throw new Error(`no rates for model ${model} and no default`);
  const per = 1_000_000;
  return (
    (usage.inputTokens / per) * rates.input +
    (usage.outputTokens / per) * rates.output +
    ((usage.cacheTokens ?? 0) / per) * rates.cache_read +
    ((usage.cacheWriteTokens ?? 0) / per) * rates.cache_write
  );
}

export interface CostCaps {
  /**
   * Halt the run when total (task + planner) cost reaches this. Autonomous
   * runs require it: it is the only cap that bounds executor sessions.
   */
  runUSD?: number;
  /** Separate, smaller cap for planner sessions only; never bounds executors. */
  plannerUSD?: number;
}

/** A cap is usable only as a finite, positive dollar amount. */
function validCap(value: number | undefined): boolean {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

export class CostCapExceeded extends Error {
  constructor(
    readonly scope: "run" | "planner",
    readonly spentUSD: number,
    readonly capUSD: number
  ) {
    super(
      `${scope} cost cap exceeded: $${spentUSD.toFixed(4)} >= $${capUSD.toFixed(4)}`
    );
    this.name = "CostCapExceeded";
  }
}

/**
 * The ledger of usage events from every session — including planner sessions.
 * Rows are appended to a JSONL file as they happen (crash-safe accounting)
 * and totals are enforced against fail-closed caps.
 */
export class CostMeter {
  private rows: LedgerRow[] = [];

  constructor(
    private opts: {
      ledgerPath?: string;
      caps?: CostCaps;
    } = {}
  ) {
    // Fail closed on caps that could never trigger (NaN, Infinity, <= 0).
    for (const [name, value] of Object.entries(this.opts.caps ?? {})) {
      if (value !== undefined && !validCap(value as number)) {
        throw new Error(
          `invalid cost cap ${name}=${String(value)}: caps must be finite positive dollar amounts`
        );
      }
    }
    // Recover prior rows so resumed runs keep counting from where they were.
    if (this.opts.ledgerPath && existsSync(this.opts.ledgerPath)) {
      const lines = readFileSync(this.opts.ledgerPath, "utf8")
        .split("\n")
        .filter((l) => l.trim() !== "");
      for (const line of lines) {
        try {
          this.rows.push(JSON.parse(line) as LedgerRow);
        } catch {
          /* skip corrupt row; totals stay conservative */
        }
      }
    }
  }

  /** Record a row, persist it, then enforce caps (throws CostCapExceeded). */
  record(row: LedgerRow): void {
    this.rows.push(row);
    if (this.opts.ledgerPath) {
      mkdirSync(dirname(this.opts.ledgerPath), { recursive: true });
      appendFileSync(this.opts.ledgerPath, JSON.stringify(row) + "\n");
    }
    this.enforce(row.category ?? "task");
  }

  /**
   * Pre-session check: throws CostCapExceeded when the spend already on the
   * ledger (including rows recovered from a prior run) leaves nothing for
   * another session of this category. Call it BEFORE launching a session.
   */
  assertCanSpend(category: SessionCategory = "task"): void {
    this.enforce(category);
  }

  totalUSD(category?: SessionCategory): number {
    return this.rows
      .filter((r) => (category ? (r.category ?? "task") === category : true))
      .reduce((sum, r) => sum + (r.costUSD ?? 0), 0);
  }

  totalTokens(): { input: number; output: number; cache: number } {
    return this.rows.reduce(
      (acc, r) => ({
        input: acc.input + r.usage.inputTokens,
        output: acc.output + r.usage.outputTokens,
        cache: acc.cache + (r.usage.cacheTokens ?? 0)
      }),
      { input: 0, output: 0, cache: 0 }
    );
  }

  get allRows(): readonly LedgerRow[] {
    return this.rows;
  }

  /**
   * True when a run cap is configured — the one cap that bounds executor
   * sessions. A planner-only budget does not count (autonomous preflight).
   */
  hasRunCap(): boolean {
    return validCap(this.opts.caps?.runUSD);
  }

  /** True when at least one spend cap is configured (see hasRunCap for autonomous runs). */
  hasCaps(): boolean {
    return (
      this.opts.caps !== undefined &&
      (this.opts.caps.runUSD !== undefined || this.opts.caps.plannerUSD !== undefined)
    );
  }

  hasEstimatedRows(): boolean {
    return this.rows.some((r) => r.usage.estimated);
  }

  /**
   * Enforce caps for a session of `category`: the run cap always applies; the
   * planner cap applies only to planner sessions, so planner spend reaching
   * its own allowance never halts execution.
   */
  private enforce(category: SessionCategory): void {
    const caps = this.opts.caps;
    if (!caps) return;
    if (category === "planner" && caps.plannerUSD !== undefined) {
      const planner = this.totalUSD("planner");
      if (planner >= caps.plannerUSD) {
        throw new CostCapExceeded("planner", planner, caps.plannerUSD);
      }
    }
    if (caps.runUSD !== undefined) {
      const total = this.totalUSD();
      if (total >= caps.runUSD) {
        throw new CostCapExceeded("run", total, caps.runUSD);
      }
    }
  }
}

/**
 * Render a status summary: per-category cost line items (planning cost is a
 * line item), token totals, and the honest-estimate disclosure.
 */
export function renderStatus(meter: CostMeter, kind: "api" | "subscription"): string {
  const tokens = meter.totalTokens();
  const label = kind === "subscription" ? "API-equivalent value" : "cost";
  const lines = [
    `tasks    ${label}: $${meter.totalUSD("task").toFixed(4)}`,
    `planning ${label}: $${meter.totalUSD("planner").toFixed(4)}`,
    `total    ${label}: $${meter.totalUSD().toFixed(4)}`,
    `tokens: ${tokens.input} in / ${tokens.output} out / ${tokens.cache} cache-read`
  ];
  if (kind === "subscription") {
    lines.push("note: subscription run — quota consumed, never \"$0\"");
  }
  if (meter.hasEstimatedRows()) {
    lines.push("note: some usage rows are tokenizer ESTIMATES (parse fallback)");
  }
  return lines.join("\n");
}
