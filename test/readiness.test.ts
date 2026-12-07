import { describe, expect, it } from "vitest";
import { assessReadiness, type ReadinessInput } from "../src/api/readiness.js";

const NOW = Date.parse("2026-12-07T12:00:00Z");

function input(over: Partial<ReadinessInput> = {}): ReadinessInput {
  return {
    now: NOW,
    database: true,
    latestLedger: 1000,
    indexer: { enabled: true, lastRun: { at: new Date(NOW).toISOString(), ledger: 995 }, lastError: undefined },
    keeper: { enabled: true, lastRunAt: new Date(NOW - 30_000).toISOString(), lastError: null, intervalSecs: 60 },
    maxLagLedgers: 120,
    ...over,
  };
}

describe("assessReadiness", () => {
  it("is ready when every component is current", () => {
    const r = assessReadiness(input());
    expect(r.ready).toBe(true);
    expect(r.checks.indexer?.detail).toBe("5 ledgers behind (limit 120)");
  });

  it("fails when the indexer falls too far behind", () => {
    const r = assessReadiness(input({ latestLedger: 2000 }));
    expect(r.ready).toBe(false);
    expect(r.checks.indexer?.ok).toBe(false);
  });

  it("fails before the indexer's first pass, and when its last pass errored", () => {
    expect(assessReadiness(input({ indexer: { enabled: true, lastRun: undefined, lastError: undefined } })).ready).toBe(false);
    const errored = input();
    errored.indexer.lastError = "rpc timeout";
    expect(assessReadiness(errored).checks.indexer?.detail).toContain("rpc timeout");
  });

  it("fails when the keeper has missed three passes", () => {
    const r = assessReadiness(input({ keeper: { enabled: true, lastRunAt: new Date(NOW - 181_000).toISOString(), lastError: null, intervalSecs: 60 } }));
    expect(r.checks.keeper?.ok).toBe(false);
  });

  it("skips components that are turned off", () => {
    const r = assessReadiness(
      input({
        indexer: { enabled: false, lastRun: undefined, lastError: undefined },
        keeper: { enabled: false, lastRunAt: null, lastError: null, intervalSecs: 60 },
      }),
    );
    expect(r.ready).toBe(true);
    expect(Object.keys(r.checks)).toEqual(["database", "rpc"]);
  });

  it("fails when the RPC or the database does not answer", () => {
    expect(assessReadiness(input({ latestLedger: null })).ready).toBe(false);
    expect(assessReadiness(input({ database: false })).ready).toBe(false);
  });
});
