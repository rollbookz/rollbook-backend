/**
 * Converts values decoded by the stellar-sdk contract spec into the backend's
 * types (see types.ts).
 *
 * The SDK decodes u64/i128 to bigint, BytesN to a Buffer, and unit enum
 * variants to `{ tag: "Name" }`.
 */
import type {
  AssetPriceConfig,
  CashAsset,
  CloseOut,
  CollateralAsset,
  ContractConfig,
  Counterparty,
  Exposure,
  MarginCall,
  MasterAgreement,
  NavPoint,
  PendingSubstitution,
  PriceCheck,
  Repo,
} from "./types.js";

type Raw = Record<string, unknown>;

export function hex(value: unknown): string {
  if (value instanceof Uint8Array) return Buffer.from(value).toString("hex");
  if (typeof value === "string") return value;
  throw new TypeError(`expected bytes, got ${typeof value}`);
}

export function tag<T extends string>(value: unknown): T {
  if (typeof value === "string") return value as T;
  if (Array.isArray(value) && typeof value[0] === "string") return value[0] as T;
  if (value && typeof value === "object" && "tag" in value) return (value as { tag: T }).tag;
  throw new TypeError(`expected an enum variant, got ${JSON.stringify(value)}`);
}

export function big(value: unknown): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" || typeof value === "string") return BigInt(value);
  throw new TypeError(`expected an integer, got ${typeof value}`);
}

export function num(value: unknown): number {
  const n = typeof value === "bigint" ? Number(value) : Number(value);
  if (!Number.isSafeInteger(n)) throw new TypeError(`expected a safe integer, got ${String(value)}`);
  return n;
}

export function toAgreement(r: Raw): MasterAgreement {
  const t = r.terms as Raw;
  return {
    id: num(r.id),
    party_a: String(r.party_a),
    party_b: String(r.party_b),
    terms: {
      kind: tag(t.kind),
      document_hash: hex(t.document_hash),
      margin_deadline_secs: num(t.margin_deadline_secs),
      repurchase_grace_secs: num(t.repurchase_grace_secs),
    },
    status: tag(r.status),
    proposed_at: num(r.proposed_at),
    signed_at: num(r.signed_at),
  };
}

export function toRepo(r: Raw): Repo {
  return {
    id: num(r.id),
    agreement_id: num(r.agreement_id),
    seller: String(r.seller),
    buyer: String(r.buyer),
    proposer: String(r.proposer),
    kind: tag(r.kind),
    status: tag(r.status),
    cash_asset: String(r.cash_asset),
    principal: big(r.principal),
    rate_bps: num(r.rate_bps),
    day_count: tag(r.day_count),
    collateral_asset: String(r.collateral_asset),
    collateral_units: big(r.collateral_units),
    cash_margin: big(r.cash_margin),
    margin_method: tag(r.margin_method),
    margin_bps: num(r.margin_bps),
    min_transfer: big(r.min_transfer),
    term_secs: num(r.term_secs),
    notice_secs: num(r.notice_secs),
    max_rolls: num(r.max_rolls),
    early_termination: Boolean(r.early_termination),
    confirmation_hash: hex(r.confirmation_hash),
    expires_at: num(r.expires_at),
    created_at: num(r.created_at),
    opened_at: num(r.opened_at),
    accrual_start: num(r.accrual_start),
    maturity: num(r.maturity),
    roll_count: num(r.roll_count),
    rolling_stopped: Boolean(r.rolling_stopped),
    closed_at: num(r.closed_at),
  };
}

export function toMarginCall(r: Raw): MarginCall {
  return {
    amount: big(r.amount),
    covered: big(r.covered),
    issued_at: num(r.issued_at),
    deadline: num(r.deadline),
    issued_by: String(r.issued_by),
  };
}

export function toSubstitution(r: Raw): PendingSubstitution {
  return {
    new_asset: String(r.new_asset),
    new_units: big(r.new_units),
    new_margin_bps: num(r.new_margin_bps),
    requested_at: num(r.requested_at),
  };
}

export function toExposure(r: Raw): Exposure {
  return {
    repurchase_price: big(r.repurchase_price),
    price: big(r.price),
    price_timestamp: num(r.price_timestamp),
    market_value: big(r.market_value),
    adjusted_value: big(r.adjusted_value),
    cash_margin: big(r.cash_margin),
    exposure: big(r.exposure),
    units_to_cure: big(r.units_to_cure),
  };
}

export function toCloseOut(r: Raw): CloseOut {
  return {
    reason: tag(r.reason),
    declared_at: num(r.declared_at),
    repurchase_price: big(r.repurchase_price),
    price: big(r.price),
    cash_applied: big(r.cash_applied),
    cash_returned: big(r.cash_returned),
    units_to_buyer: big(r.units_to_buyer),
    units_to_seller: big(r.units_to_seller),
    shortfall: big(r.shortfall),
    seller_units_pending: big(r.seller_units_pending),
    seller_cash_pending: big(r.seller_cash_pending),
  };
}

export function toConfig(r: Raw): ContractConfig {
  return {
    admin: String(r.admin),
    price_adapter: String(r.price_adapter),
    keeper: String(r.keeper),
    paused: Boolean(r.paused),
  };
}

export function toCashAsset(r: Raw): CashAsset {
  return { currency: String(r.currency), decimals: num(r.decimals), enabled: Boolean(r.enabled) };
}

export function toCollateralAsset(r: Raw): CollateralAsset {
  return { decimals: num(r.decimals), min_haircut_bps: num(r.min_haircut_bps), enabled: Boolean(r.enabled) };
}

export function toCounterparty(r: Raw): Counterparty {
  return { name: String(r.name), lei: String(r.lei), approved: Boolean(r.approved), updated_at: num(r.updated_at) };
}

export function toAssetPriceConfig(r: Raw): AssetPriceConfig {
  return {
    mode: tag(r.mode),
    quote: String(r.quote),
    feed_id: r.feed_id == null ? null : hex(r.feed_id),
    nav_publisher: r.nav_publisher == null ? null : String(r.nav_publisher),
    max_feed_age: num(r.max_feed_age),
    max_nav_age: num(r.max_nav_age),
    max_deviation_bps: num(r.max_deviation_bps),
    max_nav_move_bps: num(r.max_nav_move_bps),
  };
}

export function toPriceCheck(r: Raw): PriceCheck {
  const feed = r.feed as Raw;
  const nav = r.nav as Raw;
  return {
    feed: { value: big(feed.value), timestamp: num(feed.timestamp) },
    nav: { value: big(nav.value), timestamp: num(nav.timestamp) },
    price: big(r.price),
    timestamp: num(r.timestamp),
    error_code: num(r.error_code),
  };
}

export function toNavPoint(r: Raw): NavPoint {
  return { value: big(r.value), as_of: num(r.as_of), published_at: num(r.published_at) };
}

/**
 * Makes a decoded event payload JSON-safe for storage: bigint becomes a
 * decimal string, bytes become hex, enum variants become their name.
 */
export function jsonSafe(value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Uint8Array) return Buffer.from(value).toString("hex");
  if (Array.isArray(value)) return value.map(jsonSafe);
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Raw);
    if (entries.length <= 2 && "tag" in (value as Raw) && typeof (value as Raw).tag === "string") {
      const values = (value as Raw).values;
      if (values === undefined) return (value as Raw).tag;
    }
    return Object.fromEntries(entries.map(([k, v]) => [k, jsonSafe(v)]));
  }
  return value;
}
