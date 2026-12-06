/**
 * The contract's data types as the backend sees them. Field names match the
 * Soroban contract (snake_case) so they line up with the contract source and
 * the database columns. Token amounts (i128) are bigint; ledger timestamps and
 * ids (u64) are number, which is exact up to 2^53.
 */

export type AgreementKind = "Gmra2011" | "Mra1996";
export type AgreementStatus = "Proposed" | "Active" | "Terminated";
export type RepoKind = "Fixed" | "Open" | "Rolling";
export type RepoStatus = "Proposed" | "Active" | "Closed" | "Cancelled" | "Defaulted";
export type DayCount = "Act360" | "Act365";
export type MarginMethod = "MarginRatio" | "Haircut";
export type DefaultReason = "None" | "RepurchaseFailure" | "MarginFailure";

export interface AgreementTerms {
  kind: AgreementKind;
  document_hash: string; // hex
  margin_deadline_secs: number;
  repurchase_grace_secs: number;
}

export interface MasterAgreement {
  id: number;
  party_a: string;
  party_b: string;
  terms: AgreementTerms;
  status: AgreementStatus;
  proposed_at: number;
  signed_at: number;
}

export interface Repo {
  id: number;
  agreement_id: number;
  seller: string;
  buyer: string;
  proposer: string;
  kind: RepoKind;
  status: RepoStatus;
  cash_asset: string;
  principal: bigint;
  rate_bps: number;
  day_count: DayCount;
  collateral_asset: string;
  collateral_units: bigint;
  cash_margin: bigint;
  margin_method: MarginMethod;
  margin_bps: number;
  min_transfer: bigint;
  term_secs: number;
  notice_secs: number;
  max_rolls: number;
  early_termination: boolean;
  confirmation_hash: string; // hex
  expires_at: number;
  created_at: number;
  opened_at: number;
  accrual_start: number;
  maturity: number;
  roll_count: number;
  rolling_stopped: boolean;
  closed_at: number;
}

export interface MarginCall {
  amount: bigint;
  covered: bigint;
  issued_at: number;
  deadline: number;
  issued_by: string;
}

export interface PendingSubstitution {
  new_asset: string;
  new_units: bigint;
  new_margin_bps: number;
  requested_at: number;
}

export interface Exposure {
  repurchase_price: bigint;
  price: bigint;
  price_timestamp: number;
  market_value: bigint;
  adjusted_value: bigint;
  cash_margin: bigint;
  exposure: bigint;
  units_to_cure: bigint;
}

export interface CloseOut {
  reason: DefaultReason;
  declared_at: number;
  repurchase_price: bigint;
  price: bigint;
  cash_applied: bigint;
  cash_returned: bigint;
  units_to_buyer: bigint;
  units_to_seller: bigint;
  shortfall: bigint;
  seller_units_pending: bigint;
  seller_cash_pending: bigint;
}

export interface ContractConfig {
  admin: string;
  price_adapter: string;
  keeper: string;
  paused: boolean;
}

export interface CashAsset {
  currency: string;
  decimals: number;
  enabled: boolean;
}

export interface CollateralAsset {
  decimals: number;
  min_haircut_bps: number;
  enabled: boolean;
}

export interface Counterparty {
  name: string;
  lei: string;
  approved: boolean;
  updated_at: number;
}

// --- price adapter ---

export type PriceMode = "Chainlink" | "Nav" | "ChainlinkWithNav";

export interface AssetPriceConfig {
  mode: PriceMode;
  quote: string;
  feed_id: string | null;
  nav_publisher: string | null;
  max_feed_age: number;
  max_nav_age: number;
  max_deviation_bps: number;
  max_nav_move_bps: number;
}

export interface PriceCheck {
  feed: { value: bigint; timestamp: number };
  nav: { value: bigint; timestamp: number };
  price: bigint;
  timestamp: number;
  /** 0 when the price is usable; otherwise a PriceError code. */
  error_code: number;
}

export interface NavPoint {
  value: bigint;
  as_of: number;
  published_at: number;
}

/** PriceError codes from the price adapter contract. */
export const PRICE_ERRORS: Record<number, string> = {
  1: "NotConfigured",
  2: "AssetFrozen",
  3: "InvalidConfig",
  4: "FeedUnavailable",
  5: "FeedNonPositive",
  6: "FeedOutOfRange",
  7: "FeedStale",
  8: "FeedFromFuture",
  9: "NavMissing",
  10: "NavStale",
  11: "DeviationTooHigh",
  12: "NavNonPositive",
  13: "NavOutOfOrder",
  14: "NavFromFuture",
  15: "NavMoveTooLarge",
  16: "NavNotUsed",
};
