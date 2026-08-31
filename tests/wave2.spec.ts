import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CostCapExceeded,
  CostMeter,
  FakeProvider,
  FakeVerifier,
  Loop,
  costOf,
  loadPricing,
  parseUsage,
  parseReportedCost,
  buildTaskPrompt,
  renderStatus
} from "../src/index.js";
import type { LedgerRow, TaskSpec } from "../src/index.js";

const mk = (over: Partial<TaskSpec> & { id: string }): TaskSpec => ({
  outcome: `outcome for ${over.id}`,
  type: "bootstrap-check",
  dependsOn: [],
  verify: `check-${over.id}`,
  ...over
});

const row = (over: Partial<LedgerRow> = {}): LedgerRow => ({
  taskId: "T1",
  attempt: 1,
  providerId: "fake",
  usage: { inputTokens: 1000, outputTokens: 500, estimated: false },
  exitStatus: "success",
  timestamp: new Date().toISOString(),
  ...over
});

// ---------------------------------------------------------------------------
// pricing table
// ---------------------------------------------------------------------------

describe("pricing table", () => {
  it("loads the versioned toml and prices usage", () => {
    const pricing = loadPricing();
    expect(pricing.schema).toBe(1);
    expect(pricing.models["claude-fable-5"]?.input).toBe(3);

    const cost = costOf(
      { inputTokens: 1_000_000, outputTokens: 0, estimated: false },
      "claude-fable-5",
      pricing
    );
    expect(cost).toBe(3);
  });

  it("unknown models fall back to default rates", () => {
    const pricing = loadPricing();
    const cost = costOf(
      { inputTokens: 0, outputTokens: 1_000_000, estimated: false },
      "some-future-model",
      pricing
    );
    expect(cost).toBe(15);
  });

  it("cache reads are priced separately", () => {
    const pricing = loadPricing();
    const cost = costOf(
      { inputTokens: 0, outputTokens: 0, cacheTokens: 1_000_000, estimated: false },
      "claude-fable-5",
      pricing
    );
    expect(cost).toBeCloseTo(0.3);
  });
});

// ---------------------------------------------------------------------------
// cost meter: ledger persistence + caps
// ---------------------------------------------------------------------------

describe("CostMeter", () => {
  it("appends JSONL rows and recovers them on restart", () => {
    const dir = mkdtempSync(join(tmpdir(), "ns-ledger-"));
    const path = join(dir, "ledger.jsonl");

    const m1 = new CostMeter({ ledgerPath: path });
    m1.record(row({ costUSD: 0.5 }));
    m1.record(row({ attempt: 2, costUSD: 0.25 }));

    const lines = readFileSync(path, "utf8").trim().split("\n");
    expect(lines).toHaveLength(2);

    // Restart: totals recovered from disk (resumed runs keep counting).
    const m2 = new CostMeter({ ledgerPath: path });
    expect(m2.totalUSD()).toBeCloseTo(0.75);
    expect(m2.totalTokens().input).toBe(2000);
  });

  it("skips corrupt ledger rows instead of crashing", () => {
    const dir = mkdtempSync(join(tmpdir(), "ns-ledger-"));
    const path = join(dir, "ledger.jsonl");
    writeFileSync(path, JSON.stringify(row({ costUSD: 1 })) + "\n{broken\n");
    const m = new CostMeter({ ledgerPath: path });
    expect(m.totalUSD()).toBe(1);
  });

  it("run cap is enforced fail-closed at record time", () => {
    const m = new CostMeter({ caps: { runUSD: 1 } });
    m.record(row({ costUSD: 0.6 }));
    expect(() => m.record(row({ attempt: 2, costUSD: 0.6 }))).toThrow(CostCapExceeded);
  });

  it("planner cap is separate and smaller than the run cap", () => {
    const m = new CostMeter({ caps: { runUSD: 100, plannerUSD: 0.5 } });
    m.record(row({ costUSD: 10 })); // task spend does not hit the planner cap
    m.record(row({ category: "planner", costUSD: 0.3 }));
    let err: CostCapExceeded | null = null;
    try {
      m.record(row({ category: "planner", attempt: 2, costUSD: 0.3 }));
    } catch (e) {
      err = e as CostCapExceeded;
    }
    expect(err).toBeInstanceOf(CostCapExceeded);
    expect(err?.scope).toBe("planner");
  });

  it("status output shows planning cost as a line item and honest notes", () => {
    const m = new CostMeter();
    m.record(row({ costUSD: 1.5 }));
    m.record(
      row({
        category: "planner",
        costUSD: 0.25,
        usage: { inputTokens: 100, outputTokens: 50, estimated: true }
      })
    );
    const status = renderStatus(m, "subscription");
    expect(status).toContain("planning API-equivalent value: $0.2500");
    expect(status).toContain("tasks    API-equivalent value: $1.5000");
    expect(status).toContain('never "$0"');
    expect(status).toContain("ESTIMATES");
  });
});

// ---------------------------------------------------------------------------
// loop + cost meter integration: a low cap halts cleanly
// ---------------------------------------------------------------------------

describe("Loop cost-cap integration", () => {
  it("a deliberately low cap halts the run cleanly with a full ledger", async () => {
    const provider = new FakeProvider({
      tasks: {
        T1: {
          failuresBeforeSuccess: 0,
          transcript: "expensive",
          usage: { inputTokens: 500_000, outputTokens: 100_000 }
        },
        T2: { failuresBeforeSuccess: 0, transcript: "never runs" }
      }
    });
    const meter = new CostMeter({ caps: { runUSD: 1 } });
    const loop = new Loop(provider, new FakeVerifier(), {
      costMeter: meter,
      pricing: loadPricing(),
      model: "claude-fable-5"
    });
    // T1 costs 0.5*3 + 0.1*15 = $3.00 >= $1 cap.
    const report = await loop.run([mk({ id: "T1" }), mk({ id: "T2" })]);

    expect(report.halt).toBe("cost-cap");
    expect(report.ledger).toHaveLength(1); // the breaching row IS recorded
    expect(report.ledger[0]?.costUSD).toBeCloseTo(3.0);
    expect(report.tasks[1]?.state).toBe("pending"); // T2 untouched, resumable
    expect(report.completed).toBe(false);
  });

  it("rows are priced even without caps (honest accounting always on)", async () => {
    const provider = new FakeProvider({
      tasks: {
        T1: {
          failuresBeforeSuccess: 0,
          transcript: "ok",
          usage: { inputTokens: 1000, outputTokens: 100 }
        }
      }
    });
    const loop = new Loop(provider, new FakeVerifier(), {
      pricing: loadPricing(),
      model: "claude-haiku-4-5"
    });
    const report = await loop.run([mk({ id: "T1" })]);
    expect(report.ledger[0]?.costUSD).toBeCloseTo(0.001 * 1 + 0.0001 * 5);
  });

  it("provider-reported cost overrides the list-rate computation", async () => {
    const base = new FakeProvider({
      tasks: { T1: { failuresBeforeSuccess: 0, transcript: "ok" } }
    });
    const provider = new (class extends FakeProvider {
      override async runTask(
        ...args: Parameters<FakeProvider["runTask"]>
      ): ReturnType<FakeProvider["runTask"]> {
        const r = await base.runTask(...args);
        return { ...r, reportedCostUSD: 1.2345 };
      }
    })({ tasks: {} });
    const loop = new Loop(provider, new FakeVerifier(), {
      pricing: loadPricing(),
      model: "claude-fable-5"
    });
    const report = await loop.run([mk({ id: "T1" })]);
    expect(report.ledger[0]?.costUSD).toBe(1.2345);
  });
});

// ---------------------------------------------------------------------------
// claude-cli usage parsing (the estimated:true fallback path)
// ---------------------------------------------------------------------------

describe("claude-cli usage parsing", () => {
  const realPayload = {
    is_error: false,
    total_cost_usd: 0.140441,
    usage: {
      input_tokens: 2,
      output_tokens: 9,
      cache_read_input_tokens: 16023,
      cache_creation_input_tokens: 6150
    },
    result: "hello nightsmith"
  };

  it("parses usage from real CLI json output", () => {
    const usage = parseUsage(realPayload, JSON.stringify(realPayload));
    expect(usage).toEqual({
      inputTokens: 2,
      outputTokens: 9,
      cacheTokens: 16023,
      cacheWriteTokens: 6150,
      estimated: false
    });
    expect(parseReportedCost(realPayload)).toBeCloseTo(0.140441);
  });

  it("cache writes are priced (the 5x-underreport regression)", () => {
    const pricing = loadPricing();
    const cost = costOf(
      {
        inputTokens: 2,
        outputTokens: 9,
        cacheTokens: 16023,
        cacheWriteTokens: 6150,
        estimated: false
      },
      "claude-fable-5",
      pricing
    );
    // 2/1M*3 + 9/1M*15 + 16023/1M*0.30 + 6150/1M*3.75
    expect(cost).toBeCloseTo(0.0279, 3);
  });

  it("degrades to an estimate when usage is missing — never silently", () => {
    const usage = parseUsage({ is_error: false }, "x".repeat(400));
    expect(usage.estimated).toBe(true);
    expect(usage.inputTokens).toBe(100); // ~4 chars/token
  });

  it("degrades to an estimate when output is not json at all", () => {
    const usage = parseUsage(null, "plain text failure banner");
    expect(usage.estimated).toBe(true);
  });

  it("task prompts carry the verify contract and path limits", () => {
    const prompt = buildTaskPrompt(
      mk({
        id: "T7",
        type: "preserve-behavior",
        paths: ["src/core/"],
        verify: "npm test",
        outcome: "refactor loop"
      })
    );
    expect(prompt).toContain("T7 (preserve-behavior): refactor loop");
    expect(prompt).toContain("npm test");
    expect(prompt).toContain("ONLY modify these paths: src/core/");
    expect(prompt).toContain("Do not commit");
  });
});
