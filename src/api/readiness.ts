/**
 * Readiness: can this instance be trusted to serve fresh state right now?
 *
 * `/health` only says the process is up and the database answers. A load
 * balancer or monitor should use `/health/ready`, which also checks that the
 * indexer is keeping up with the chain and the keeper is still running its
 * passes. Each check is skipped when its component is turned off.
 */

export interface ReadinessInput {
  /** Milliseconds since the epoch. */
  now: number;
  database: boolean;
  /** The RPC's latest ledger, or null if the RPC did not answer. */
  latestLedger: number | null;
  indexer: {
    enabled: boolean;
    lastRun: { at: string; ledger: number } | undefined;
    lastError: string | undefined;
  };
  keeper: {
    enabled: boolean;
    lastRunAt: string | null;
    lastError: string | null;
    intervalSecs: number;
  };
  maxLagLedgers: number;
}

export interface Readiness {
  ready: boolean;
  checks: Record<string, { ok: boolean; detail: string }>;
}

/** A keeper pass this many intervals old counts as stuck. */
const KEEPER_MISSED_PASSES = 3;

export function assessReadiness(i: ReadinessInput): Readiness {
  const checks: Readiness["checks"] = {};

  checks.database = { ok: i.database, detail: i.database ? "answers" : "query failed" };
  checks.rpc = {
    ok: i.latestLedger !== null,
    detail: i.latestLedger === null ? "getLatestLedger failed" : `latest ledger ${i.latestLedger}`,
  };

  if (i.indexer.enabled) {
    if (!i.indexer.lastRun) {
      checks.indexer = { ok: false, detail: i.indexer.lastError ?? "no pass completed yet" };
    } else if (i.latestLedger === null) {
      checks.indexer = { ok: false, detail: "cannot measure lag without the RPC" };
    } else {
      const lag = Math.max(0, i.latestLedger - i.indexer.lastRun.ledger);
      const ok = lag <= i.maxLagLedgers && !i.indexer.lastError;
      checks.indexer = {
        ok,
        detail: i.indexer.lastError ? `last pass failed: ${i.indexer.lastError}` : `${lag} ledgers behind (limit ${i.maxLagLedgers})`,
      };
    }
  }

  if (i.keeper.enabled) {
    const limitMs = i.keeper.intervalSecs * 1000 * KEEPER_MISSED_PASSES;
    if (!i.keeper.lastRunAt) {
      checks.keeper = { ok: false, detail: i.keeper.lastError ?? "no pass completed yet" };
    } else {
      const ageMs = i.now - Date.parse(i.keeper.lastRunAt);
      const ok = ageMs <= limitMs && !i.keeper.lastError;
      checks.keeper = {
        ok,
        detail: i.keeper.lastError
          ? `last pass failed: ${i.keeper.lastError}`
          : `last pass ${Math.round(ageMs / 1000)}s ago (limit ${limitMs / 1000}s)`,
      };
    }
  }

  return { ready: Object.values(checks).every((c) => c.ok), checks };
}
