/**
 * Valuation and margin engine.
 *
 * - `valueRepo` reproduces the contract's `exposure` view for a repo at a
 *   given time and price, so the backend can project forward (what will the
 *   exposure be at the next roll?) and explain every figure.
 * - `netExposure` aggregates per-transaction exposures between two parties
 *   under one master agreement, the GMRA para 4(c) "Net Exposure". The
 *   contract margins each repo against its own collateral; this figure is
 *   what the master agreement itself would net.
 * - `closeOutStatement` turns an on-chain CloseOut into a GMRA para 10 style
 *   statement, and `proFormaCloseOut` previews one for a live repo.
 */
import type { CloseOut, Exposure, MarginCall, Repo } from "../chain/types.js";
import * as m from "./math.js";

export interface AssetDecimals {
  cash: number;
  collateral: number;
}

/** Repurchase price at `now`: principal plus price differential, floored at 0. */
export function repurchasePriceAt(repo: Repo, now: number): bigint {
  const elapsed = Math.max(0, now - repo.accrual_start);
  const differential = m.priceDifferential(repo.principal, repo.rate_bps, repo.day_count, elapsed);
  return m.max(0n, repo.principal + differential);
}

/** The same valuation the contract's `exposure` view returns. */
export function valueRepo(
  repo: Repo,
  price: bigint,
  priceTimestamp: number,
  decimals: AssetDecimals,
  now: number,
): Exposure {
  const repurchase_price = repurchasePriceAt(repo, now);
  const market_value = m.marketValue(repo.collateral_units, price, decimals.collateral, decimals.cash);
  const adjusted_value = m.adjustedValue(repo.margin_method, repo.margin_bps, market_value);
  const exposure = m.exposure(repo.margin_method, repo.margin_bps, repurchase_price, market_value, repo.cash_margin);
  const units_to_cure = m.unitsToCure(repo.margin_method, repo.margin_bps, exposure, price, decimals.collateral, decimals.cash);
  return {
    repurchase_price,
    price,
    price_timestamp: priceTimestamp,
    market_value,
    adjusted_value,
    cash_margin: repo.cash_margin,
    exposure,
    units_to_cure,
  };
}

/** What the keeper should do about a repo's margin right now. */
export type MarginAction = "none" | "issue_call" | "refresh_call";

export function marginAction(repo: Repo, valuation: Exposure, call: MarginCall | null): MarginAction {
  if (repo.status !== "Active") return "none";
  if (!call) return valuation.exposure > repo.min_transfer ? "issue_call" : "none";
  // A call is outstanding: ask the contract to clear it once the deficit has
  // gone (price recovered, or margin delivered by another route).
  return valuation.exposure <= repo.min_transfer ? "refresh_call" : "none";
}

/** True when a rolling repo has reached its roll date and may roll. */
export function rollDue(repo: Repo, now: number): boolean {
  if (repo.status !== "Active" || repo.kind !== "Rolling") return false;
  if (repo.rolling_stopped) return false;
  if (repo.max_rolls > 0 && repo.roll_count >= repo.max_rolls) return false;
  return now >= repo.maturity;
}

/** The final repurchase date, or null if the repo has none yet. */
export function finalRepurchaseDate(repo: Repo): number | null {
  if (repo.status !== "Active" || repo.maturity === 0) return null;
  if (repo.kind === "Rolling") {
    const finished = repo.rolling_stopped || (repo.max_rolls > 0 && repo.roll_count >= repo.max_rolls);
    return finished ? repo.maturity : null;
  }
  return repo.maturity;
}

// ----------------------------------------------------------------------
// Agreement-level net exposure (GMRA para 4(c))
// ----------------------------------------------------------------------

export interface PositionValuation {
  repo: Repo;
  valuation: Exposure;
  currency: string;
}

export interface NetExposure {
  agreement_id: number;
  party_a: string;
  party_b: string;
  currency: string;
  /** Sum of exposures where party_a is the buyer (party_a lent cash). */
  party_a_exposure: bigint;
  /** Sum of exposures where party_b is the buyer. */
  party_b_exposure: bigint;
  /**
   * Positive: party_a has a Net Exposure to party_b of this amount and may
   * call margin for it. Negative: party_b has a Net Exposure to party_a.
   */
  net: bigint;
  repo_ids: number[];
}

/**
 * Nets transaction exposures between the two parties of an agreement, one
 * figure per currency (exposures in different currencies are not netted).
 */
export function netExposure(
  agreement: { id: number; party_a: string; party_b: string },
  positions: PositionValuation[],
): NetExposure[] {
  const byCurrency = new Map<string, NetExposure>();
  for (const { repo, valuation, currency } of positions) {
    if (repo.agreement_id !== agreement.id || repo.status !== "Active") continue;
    let entry = byCurrency.get(currency);
    if (!entry) {
      entry = {
        agreement_id: agreement.id,
        party_a: agreement.party_a,
        party_b: agreement.party_b,
        currency,
        party_a_exposure: 0n,
        party_b_exposure: 0n,
        net: 0n,
        repo_ids: [],
      };
      byCurrency.set(currency, entry);
    }
    if (repo.buyer === agreement.party_a) entry.party_a_exposure += valuation.exposure;
    else entry.party_b_exposure += valuation.exposure;
    entry.repo_ids.push(repo.id);
  }
  for (const entry of byCurrency.values()) {
    entry.net = entry.party_a_exposure - entry.party_b_exposure;
  }
  return [...byCurrency.values()];
}

// ----------------------------------------------------------------------
// Close-out
// ----------------------------------------------------------------------

export interface CloseOutStatement {
  repo_id: number;
  basis: "on_chain" | "pro_forma";
  reason: string;
  as_of: number;
  repurchase_price: bigint;
  price: bigint;
  cash_margin_applied: bigint;
  cash_margin_returned: bigint;
  collateral_units_to_buyer: bigint;
  collateral_value_to_buyer: bigint;
  collateral_units_to_seller: bigint;
  /** Unsecured amount still owed to the buyer under the master agreement. */
  shortfall: bigint;
  seller_units_pending: bigint;
  seller_cash_pending: bigint;
}

/** A statement for a repo the contract has already closed out. */
export function closeOutStatement(repo: Repo, record: CloseOut, decimals: AssetDecimals): CloseOutStatement {
  return {
    repo_id: repo.id,
    basis: "on_chain",
    reason: record.reason,
    as_of: record.declared_at,
    repurchase_price: record.repurchase_price,
    price: record.price,
    cash_margin_applied: record.cash_applied,
    cash_margin_returned: record.cash_returned,
    collateral_units_to_buyer: record.units_to_buyer,
    collateral_value_to_buyer: m.marketValue(record.units_to_buyer, record.price, decimals.collateral, decimals.cash),
    collateral_units_to_seller: record.units_to_seller,
    shortfall: record.shortfall,
    seller_units_pending: record.seller_units_pending,
    seller_cash_pending: record.seller_cash_pending,
  };
}

/**
 * What `declare_default` would settle if called at `now` and `price`, using
 * the contract's own close-out order: cash margin first, then collateral
 * worth what is still owed (rounded up), surplus back to the seller.
 */
export function proFormaCloseOut(
  repo: Repo,
  price: bigint,
  decimals: AssetDecimals,
  now: number,
  reason = "None",
): CloseOutStatement {
  const repurchase_price = repurchasePriceAt(repo, now);
  const cash_applied = m.min(repo.cash_margin, repurchase_price);
  const stillOwed = repurchase_price - cash_applied;
  let unitsToBuyer = m.unitsForValue(stillOwed, price, decimals.collateral, decimals.cash);
  if (unitsToBuyer > repo.collateral_units) unitsToBuyer = repo.collateral_units;
  const valueToBuyer = m.marketValue(unitsToBuyer, price, decimals.collateral, decimals.cash);
  return {
    repo_id: repo.id,
    basis: "pro_forma",
    reason,
    as_of: now,
    repurchase_price,
    price,
    cash_margin_applied: cash_applied,
    cash_margin_returned: repo.cash_margin - cash_applied,
    collateral_units_to_buyer: unitsToBuyer,
    collateral_value_to_buyer: valueToBuyer,
    collateral_units_to_seller: repo.collateral_units - unitsToBuyer,
    shortfall: m.max(0n, stillOwed - valueToBuyer),
    seller_units_pending: 0n,
    seller_cash_pending: 0n,
  };
}

/** Sum of close-out balances per counterparty pair (GMRA para 10 netting view). */
export function aggregateCloseOuts(
  statements: { statement: CloseOutStatement; buyer: string; seller: string; currency: string }[],
): { buyer: string; seller: string; currency: string; shortfall: bigint; repo_ids: number[] }[] {
  const groups = new Map<string, { buyer: string; seller: string; currency: string; shortfall: bigint; repo_ids: number[] }>();
  for (const { statement, buyer, seller, currency } of statements) {
    const key = `${buyer}|${seller}|${currency}`;
    const g = groups.get(key) ?? { buyer, seller, currency, shortfall: 0n, repo_ids: [] };
    g.shortfall += statement.shortfall;
    g.repo_ids.push(statement.repo_id);
    groups.set(key, g);
  }
  return [...groups.values()];
}
