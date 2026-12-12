import { describe, expect, it } from "vitest";
import type { AssetInfo } from "../src/assets.js";
import type { CloseOut, Exposure, MarginCall, MasterAgreement, Repo } from "../src/chain/types.js";
import * as b from "../src/notices/builders.js";

// Builders are pure functions of chain data, so these tests need no database.
const SELLER = "GS".padEnd(56, "S");
const BUYER = "GB".padEnd(56, "B");
const T = 10n ** 7n;
const NOW = 2_000_000_000;

const cash: AssetInfo = { contract_id: "C1", symbol: "USDC", name: "Test USD", decimals: 7 };
const coll: AssetInfo = { contract_id: "C2", symbol: "TMMF", name: "Test fund", decimals: 7 };

const agreement = (kind: "Gmra2011" | "Mra1996" = "Gmra2011"): MasterAgreement => ({
  id: 4, party_a: SELLER, party_b: BUYER, status: "Active", proposed_at: 1, signed_at: 2,
  terms: { kind, document_hash: "ab".repeat(32), margin_deadline_secs: 3600, repurchase_grace_secs: 1800 },
});

const repo: Repo = {
  id: 9, agreement_id: 4, seller: SELLER, buyer: BUYER, proposer: SELLER, kind: "Fixed", status: "Active",
  cash_asset: "C1", principal: 1000n * T, rate_bps: 425, day_count: "Act360", collateral_asset: "C2",
  collateral_units: 1030n * T, cash_margin: 0n, margin_method: "Haircut", margin_bps: 200, min_transfer: 10n * T,
  term_secs: 3600, notice_secs: 0, max_rolls: 0, early_termination: false, confirmation_hash: "cd".repeat(32),
  expires_at: NOW + 500, created_at: 0, opened_at: NOW - 100, accrual_start: NOW - 100, maturity: NOW + 100_000,
  roll_count: 0, rolling_stopped: false, closed_at: 0,
};

const ctx = (over: Partial<b.RepoContext> = {}): b.RepoContext => ({
  repo, agreement: agreement(), document_location: null, cash, collateral: coll, currency: "USD", ...over,
});

const call: MarginCall = { amount: 25n * T, covered: 0n, issued_at: NOW - 50, deadline: NOW + 3_550, issued_by: BUYER };
const valuation: Exposure = {
  repurchase_price: 1000n * T, price: 10n ** 18n, price_timestamp: NOW, market_value: 980n * T,
  adjusted_value: 960n * T, cash_margin: 0n, exposure: 40n * T, units_to_cure: 41n * T,
};

describe("notice builders", () => {
  it("names the seller and buyer as recipients of every repo notice", () => {
    const closeOut: CloseOut = {
      reason: "MarginFailure", declared_at: NOW, repurchase_price: 1000n * T, price: 10n ** 18n, cash_applied: 0n,
      cash_returned: 0n, units_to_buyer: 1000n * T, units_to_seller: 30n * T, shortfall: 0n, seller_units_pending: 0n,
      seller_cash_pending: 0n,
    };
    const notices = [
      b.marginCallNotice(ctx(), call, valuation, "tx"),
      b.marginCallMetNotice(ctx(), "tx", "ev1"),
      b.marginCallOverdueNotice(ctx(), call, valuation),
      b.repurchaseApproachingNotice(ctx(), 1001n * T, NOW),
      b.repurchaseOverdueNotice(ctx(), 1001n * T),
      b.terminationDemandedNotice(ctx(), SELLER, NOW + 10, "tx"),
      b.closedOutNotice(ctx(), closeOut, "tx"),
    ];
    for (const n of notices) {
      expect(n.recipients, n.kind).toEqual(expect.arrayContaining([SELLER, BUYER]));
      expect(n.repo_id, n.kind).toBe(9);
      expect(n.title, n.kind).toContain("#9");
    }
  });

  it("gives each kind its own dedupe key, so one occurrence never collides with another kind", () => {
    const keys = [
      b.marginCallNotice(ctx(), call, null, "tx").dedupe_key,
      b.marginCallOverdueNotice(ctx(), call, null).dedupe_key,
      b.repurchaseApproachingNotice(ctx(), 1n, NOW).dedupe_key,
      b.repurchaseOverdueNotice(ctx(), 1n).dedupe_key,
    ];
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("keys a margin call on when it was issued, so a later call is a new notice", () => {
    const first = b.marginCallNotice(ctx(), call, null, "tx1");
    const again = b.marginCallNotice(ctx(), call, null, "tx2");
    const later = b.marginCallNotice(ctx(), { ...call, issued_at: call.issued_at + 1 }, null, "tx3");
    expect(again.dedupe_key).toBe(first.dedupe_key);
    expect(later.dedupe_key).not.toBe(first.dedupe_key);
  });

  it("cites the clause of whichever master agreement governs the repo", () => {
    const gmra = b.marginCallNotice(ctx(), call, null, "tx");
    const mra = b.marginCallNotice(ctx({ agreement: agreement("Mra1996") }), call, null, "tx");
    expect(gmra.lines.join("\n")).toContain("GMRA 2011 paragraph 4(a)");
    expect(mra.lines.join("\n")).toContain("MRA (1996) paragraph 4(a)");
  });

  it("states the cure only when a valuation is available", () => {
    const withValuation = b.marginCallNotice(ctx(), call, valuation, "tx").lines.join("\n");
    const without = b.marginCallNotice(ctx(), call, null, "tx").lines.join("\n");
    expect(withValuation).toContain("post at least 41.0000000 TMMF");
    expect(without).not.toContain("To cure");
  });

  it("formats amounts with the asset's decimals and symbol", () => {
    const n = b.marginCallNotice(ctx(), call, null, "tx");
    expect(n.title).toContain("25.0000000 USDC");
  });

  it("sends a repo proposal to the party who did not propose it, first", () => {
    const bySeller = b.repoProposedNotice(ctx(), "tx");
    expect(bySeller.recipients).toEqual([BUYER, SELLER]);
    const byBuyer = b.repoProposedNotice(ctx({ repo: { ...repo, proposer: BUYER } }), "tx");
    expect(byBuyer.recipients).toEqual([SELLER, BUYER]);
  });

  it("describes an open repo by its notice period, not a term", () => {
    const open = b.repoProposedNotice(ctx({ repo: { ...repo, kind: "Open", notice_secs: 172_800, term_secs: 0 } }), "tx");
    const text = open.lines.join("\n");
    expect(text).toContain("termination notice 172800 seconds");
    expect(text).not.toContain("Term 0 seconds");
  });

  it("reports a close-out shortfall as an unsecured claim, and none when covered", () => {
    const base: CloseOut = {
      reason: "RepurchaseFailure", declared_at: NOW, repurchase_price: 1000n * T, price: 10n ** 18n, cash_applied: 0n,
      cash_returned: 0n, units_to_buyer: 500n * T, units_to_seller: 0n, shortfall: 500n * T, seller_units_pending: 0n,
      seller_cash_pending: 0n,
    };
    expect(b.closedOutNotice(ctx(), base, "tx").lines.join("\n")).toContain("unsecured claim");
    expect(b.closedOutNotice(ctx(), { ...base, shortfall: 0n }, "tx").lines.join("\n")).toContain("No shortfall");
  });

  it("includes the document location only when one is registered", () => {
    const none = b.marginCallMetNotice(ctx(), "tx", "e").lines.join("\n");
    const some = b.marginCallMetNotice(ctx({ document_location: "https://example.org/gmra.pdf" }), "tx", "e").lines.join("\n");
    expect(none).not.toContain("https://");
    expect(some).toContain("(https://example.org/gmra.pdf)");
  });
});
