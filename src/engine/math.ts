/**
 * The repo contract's arithmetic (contracts/repo-agreement/src/math.rs),
 * ported to BigInt so the backend computes exactly the same numbers as the
 * chain: same formulas, same rounding.
 *
 * Amounts are integers in each token's smallest unit. Prices carry 18
 * decimals. Collateral values round down and units a seller must deliver
 * round up, in favour of the party bearing credit risk.
 */
import type { DayCount, MarginMethod } from "../chain/types.js";

export const BPS = 10_000n;
export const PRICE_DECIMALS = 18;
const SECONDS_PER_DAY = 86_400n;

const pow10 = (decimals: number) => 10n ** BigInt(decimals);
const abs = (v: bigint) => (v < 0n ? -v : v);
export const min = (a: bigint, b: bigint) => (a < b ? a : b);
export const max = (a: bigint, b: bigint) => (a > b ? a : b);

/** a * b / c, rounding down or (with `roundUp`) up. Inputs must be >= 0, c > 0. */
export function mulDiv(a: bigint, b: bigint, c: bigint, roundUp = false): bigint {
  if (c <= 0n) throw new RangeError("mulDiv: divisor must be positive");
  const product = a * b;
  let quotient = product / c;
  if (roundUp && product % c !== 0n) quotient += 1n;
  return quotient;
}

/**
 * Price differential on `principal` over `elapsedSecs`: the GMRA's daily
 * application of the pricing rate, applied per second.
 * principal x |rate| x seconds / (10,000 x basis x 86,400), truncated, signed.
 */
export function priceDifferential(principal: bigint, rateBps: number, dayCount: DayCount, elapsedSecs: number): bigint {
  if (rateBps === 0 || elapsedSecs <= 0) return 0n;
  const basis = dayCount === "Act360" ? 360n : 365n;
  const magnitude = mulDiv(principal, abs(BigInt(rateBps)) * BigInt(elapsedSecs), BPS * basis * SECONDS_PER_DAY);
  return rateBps < 0 ? -magnitude : magnitude;
}

/** Market value of `units` of collateral in cash units. Rounds down. */
export function marketValue(units: bigint, price: bigint, collateralDecimals: number, cashDecimals: number): bigint {
  if (units === 0n) return 0n;
  return mulDiv(units, price * pow10(cashDecimals), pow10(collateralDecimals) * pow10(PRICE_DECIMALS));
}

/** Collateral units worth at least `value` cash units. Rounds up. */
export function unitsForValue(value: bigint, price: bigint, collateralDecimals: number, cashDecimals: number): bigint {
  if (value <= 0n) return 0n;
  return mulDiv(value, pow10(collateralDecimals) * pow10(PRICE_DECIMALS), price * pow10(cashDecimals), true);
}

/** Haircut: MV x (1 - H). Margin ratio: MV / MR. Rounds down. */
export function adjustedValue(method: MarginMethod, marginBps: number, mv: bigint): bigint {
  const m = BigInt(marginBps);
  return method === "Haircut" ? mulDiv(mv, BPS - m, BPS) : mulDiv(mv, BPS, m);
}

/**
 * Transaction exposure net of cash margin (GMRA 2011 definition, options A
 * and B). Positive: the buyer is under-collateralised.
 *   Haircut (B):      E = R - MV x (1 - H)
 *   Margin ratio (A): E = min(R x MR - MV, R)
 */
export function exposure(
  method: MarginMethod,
  marginBps: number,
  repurchasePrice: bigint,
  mv: bigint,
  cashMargin: bigint,
): bigint {
  let transactionExposure: bigint;
  if (method === "Haircut") {
    transactionExposure = repurchasePrice - adjustedValue(method, marginBps, mv);
  } else {
    const required = mulDiv(max(repurchasePrice, 0n), BigInt(marginBps), BPS, true);
    transactionExposure = min(required - mv, repurchasePrice);
  }
  return transactionExposure - cashMargin;
}

/** Collateral units that clear a deficit, allowing for the haircut. */
export function unitsToCure(
  method: MarginMethod,
  marginBps: number,
  deficit: bigint,
  price: bigint,
  collateralDecimals: number,
  cashDecimals: number,
): bigint {
  if (deficit <= 0n) return 0n;
  const needed = method === "Haircut" ? mulDiv(deficit, BPS, BPS - BigInt(marginBps), true) : deficit;
  return unitsForValue(needed, price, collateralDecimals, cashDecimals);
}

/** Is `marginBps` valid for the method, given the asset's minimum haircut? */
export function marginIsValid(method: MarginMethod, marginBps: number, minHaircutBps: number): boolean {
  const m = BigInt(marginBps);
  const floor = BigInt(minHaircutBps);
  if (method === "Haircut") return m >= floor && m < BPS;
  return m >= BPS && m <= 10n * BPS && m * (BPS - floor) >= BPS * BPS;
}
