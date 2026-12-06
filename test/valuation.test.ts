import { describe, expect, it } from "vitest";
import type { Repo } from "../src/chain/types.js";
import {
  finalRepurchaseDate,
  marginAction,
  netExposure,
  proFormaCloseOut,
  repurchasePriceAt,
  rollDue,
  valueRepo,
} from "../src/engine/valuation.js";

const ONE = 10n ** 18n;
const T = 10n ** 7n;
const A = "GA".padEnd(56, "A");
const B = "GB".padEnd(56, "B");

function repo(over: Partial<Repo> = {}): Repo {
  return {
    id: 1, agreement_id: 1, seller: A, buyer: B, proposer: A, kind: "Fixed", status: "Active",
    cash_asset: "C1", principal: 1_000_000n * T, rate_bps: 0, day_count: "Act360", collateral_asset: "C2",
    collateral_units: 1_030_000n * T, cash_margin: 0n, margin_method: "Haircut", margin_bps: 200,
    min_transfer: 100n * T, term_secs: 3600, notice_secs: 0, max_rolls: 0, early_termination: false,
    confirmation_hash: "00", expires_at: 0, created_at: 0, opened_at: 1000, accrual_start: 1000, maturity: 4600,
    roll_count: 0, rolling_stopped: false, closed_at: 0, ...over,
  };
}
const dec = { cash: 7, collateral: 7 };

describe("valueRepo", () => {
  it("is over-collateralised at par with a 2% haircut", () => {
    const v = valueRepo(repo(), ONE, 1000, dec, 1000);
    expect(v.market_value).toBe(1_030_000n * T);
    expect(v.adjusted_value).toBe(1_009_400n * T);
    expect(v.exposure).toBe(-9_400n * T);
    expect(v.units_to_cure).toBe(0n);
  });
  it("shows a deficit when the price falls and the units to cure it", () => {
    const v = valueRepo(repo(), (ONE * 97n) / 100n, 1000, dec, 1000);
    expect(v.exposure).toBeGreaterThan(0n);
    expect(v.units_to_cure).toBeGreaterThan(0n);
  });
  it("accrues interest into the repurchase price", () => {
    const r = repo({ rate_bps: 400 });
    expect(repurchasePriceAt(r, 1000 + 86_400)).toBe(r.principal + (r.principal * 400n) / (10_000n * 360n));
  });
  it("cash margin reduces exposure one for one", () => {
    const base = valueRepo(repo(), (ONE * 90n) / 100n, 1000, dec, 1000).exposure;
    const withCash = valueRepo(repo({ cash_margin: 500n * T }), (ONE * 90n) / 100n, 1000, dec, 1000).exposure;
    expect(base - withCash).toBe(500n * T);
  });
});

describe("keeper decisions", () => {
  const short = valueRepo(repo(), (ONE * 90n) / 100n, 1000, dec, 1000);
  const fine = valueRepo(repo(), ONE, 1000, dec, 1000);
  const call = { amount: 1n, covered: 0n, issued_at: 1, deadline: 2, issued_by: B };
  it("issues a call above the minimum transfer", () => {
    expect(marginAction(repo(), short, null)).toBe("issue_call");
    expect(marginAction(repo(), fine, null)).toBe("none");
  });
  it("does not call below the minimum transfer", () => {
    expect(marginAction(repo({ min_transfer: short.exposure }), short, null)).toBe("none");
  });
  it("clears a call whose deficit is gone, and leaves a live one alone", () => {
    expect(marginAction(repo(), fine, call)).toBe("refresh_call");
    expect(marginAction(repo(), short, call)).toBe("none");
  });
  it("rolls only a due, unstopped, uncapped rolling repo", () => {
    const rolling = repo({ kind: "Rolling", maturity: 5000 });
    expect(rollDue(rolling, 4999)).toBe(false);
    expect(rollDue(rolling, 5000)).toBe(true);
    expect(rollDue({ ...rolling, rolling_stopped: true }, 6000)).toBe(false);
    expect(rollDue({ ...rolling, max_rolls: 2, roll_count: 2 }, 6000)).toBe(false);
    expect(rollDue(repo({ kind: "Fixed", maturity: 5000 }), 6000)).toBe(false);
  });
  it("a live rolling repo has no final repurchase date until stopped", () => {
    expect(finalRepurchaseDate(repo({ kind: "Rolling" }))).toBeNull();
    expect(finalRepurchaseDate(repo({ kind: "Rolling", rolling_stopped: true }))).toBe(4600);
    expect(finalRepurchaseDate(repo({ kind: "Open", maturity: 0 }))).toBeNull();
    expect(finalRepurchaseDate(repo())).toBe(4600);
  });
});

describe("netExposure", () => {
  const agreement = { id: 1, party_a: A, party_b: B };
  const val = (e: bigint) => ({ ...valueRepo(repo(), ONE, 1000, dec, 1000), exposure: e });
  it("nets each side's buyer exposures, per currency", () => {
    const out = netExposure(agreement, [
      { repo: repo({ id: 1, buyer: A, seller: B }), valuation: val(300n), currency: "USD" },
      { repo: repo({ id: 2, buyer: B, seller: A }), valuation: val(120n), currency: "USD" },
      { repo: repo({ id: 3, buyer: B, seller: A }), valuation: val(50n), currency: "EUR" },
      { repo: repo({ id: 4, status: "Closed" }), valuation: val(999n), currency: "USD" },
    ]);
    const usd = out.find((o) => o.currency === "USD")!;
    expect(usd.party_a_exposure).toBe(300n);
    expect(usd.party_b_exposure).toBe(120n);
    expect(usd.net).toBe(180n);
    expect(usd.repo_ids).toEqual([1, 2]);
    expect(out.find((o) => o.currency === "EUR")!.net).toBe(-50n);
  });
});

describe("proFormaCloseOut", () => {
  it("applies cash margin first, then collateral, and reports no shortfall when covered", () => {
    const s = proFormaCloseOut(repo({ cash_margin: 1_000n * T }), ONE, dec, 1000);
    expect(s.cash_margin_applied).toBe(1_000n * T);
    expect(s.collateral_units_to_buyer).toBe(999_000n * T);
    expect(s.collateral_units_to_seller).toBe(31_000n * T);
    expect(s.shortfall).toBe(0n);
  });
  it("records a shortfall when collateral is worth less than what is owed", () => {
    const s = proFormaCloseOut(repo(), ONE / 2n, dec, 1000);
    expect(s.collateral_units_to_buyer).toBe(1_030_000n * T);
    expect(s.collateral_units_to_seller).toBe(0n);
    expect(s.shortfall).toBe(1_000_000n * T - 515_000n * T);
  });
});
