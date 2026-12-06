import { describe, expect, it } from "vitest";
import * as m from "../src/engine/math.js";

const ONE = 10n ** 18n;
const unit7 = (n: bigint) => n * 10n ** 7n;

// Expected values are the ones asserted in the contract's own unit tests
// (contracts/repo-agreement/src/math.rs), so the engine matches the chain.
describe("price differential", () => {
  it("one year Act/360 at 5%", () => {
    expect(m.priceDifferential(unit7(1_000_000n), 500, "Act360", 365 * 86_400)).toBe(506_944_444_444n);
  });
  it("one hour at 3.98%", () => {
    expect(m.priceDifferential(unit7(10_000_000n), 398, "Act360", 3_600)).toBe(460_648_148n);
  });
  it("negative rates reduce the price", () => {
    expect(m.priceDifferential(360n * 10n ** 7n, -100, "Act360", 86_400)).toBe(-100_000n);
  });
  it("no time, no rate", () => {
    expect(m.priceDifferential(1_000n, 500, "Act360", 0)).toBe(0n);
    expect(m.priceDifferential(1_000n, 0, "Act360", 100)).toBe(0n);
  });
});

describe("collateral value", () => {
  it("scales decimals", () => {
    expect(m.marketValue(100n * 10n ** 7n, (ONE * 102n) / 100n, 7, 7)).toBe(102n * 10n ** 7n);
    expect(m.marketValue(3n * 10n ** 18n, 2n * ONE, 18, 6)).toBe(6_000_000n);
  });
  it("units for value round up and cover the value", () => {
    const units = m.unitsForValue(10n * 10n ** 7n, 3n * ONE, 7, 7);
    expect(units).toBe(33_333_334n);
    expect(m.marketValue(units, 3n * ONE, 7, 7)).toBeGreaterThanOrEqual(10n * 10n ** 7n);
  });
});

describe("exposure", () => {
  it("haircut (GMRA option B)", () => {
    expect(m.exposure("Haircut", 200, 98n, 100n, 0n)).toBe(0n);
    expect(m.exposure("Haircut", 200, 98n, 99n, 0n)).toBe(1n);
    expect(m.exposure("Haircut", 200, 98n, 99n, 5n)).toBe(-4n);
  });
  it("margin ratio (GMRA option A), capped at the repurchase price", () => {
    expect(m.exposure("MarginRatio", 10_200, 100n, 102n, 0n)).toBe(0n);
    expect(m.exposure("MarginRatio", 10_200, 100n, 0n, 0n)).toBe(100n);
  });
  it("units to cure allow for the haircut", () => {
    expect(m.unitsToCure("Haircut", 200, 98n, ONE, 0, 0)).toBe(100n);
    expect(m.unitsToCure("Haircut", 200, -5n, ONE, 0, 0)).toBe(0n);
  });
});

describe("margin validation", () => {
  it("matches the contract", () => {
    expect(m.marginIsValid("Haircut", 200, 200)).toBe(true);
    expect(m.marginIsValid("Haircut", 199, 200)).toBe(false);
    expect(m.marginIsValid("Haircut", 10_000, 0)).toBe(false);
    expect(m.marginIsValid("MarginRatio", 10_205, 200)).toBe(true);
    expect(m.marginIsValid("MarginRatio", 10_200, 200)).toBe(false);
    expect(m.marginIsValid("MarginRatio", 9_999, 0)).toBe(false);
  });
});
