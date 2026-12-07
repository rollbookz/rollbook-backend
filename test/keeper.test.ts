import Fastify from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Exposure, MasterAgreement, Repo } from "../src/chain/types.js";
import { migrate } from "../src/db/migrate.js";
import { createPool, type Db } from "../src/db/pool.js";
import * as store from "../src/db/store.js";
import { Keeper } from "../src/keeper/keeper.js";
import type { Services } from "../src/services.js";

const URL = process.env.TEST_DATABASE_URL ?? "postgres://rollbook@localhost:54331/rollbook_test";
const SELLER = "GS".padEnd(56, "S");
const BUYER = "GB".padEnd(56, "B");
const NOW = 2_000_000_000;
const T = 10n ** 7n;

const agreement: MasterAgreement = {
  id: 1, party_a: SELLER, party_b: BUYER, status: "Active", proposed_at: 1, signed_at: 2,
  terms: { kind: "Gmra2011", document_hash: "ab".repeat(32), margin_deadline_secs: 3600, repurchase_grace_secs: 1800 },
};
const baseRepo: Repo = {
  id: 1, agreement_id: 1, seller: SELLER, buyer: BUYER, proposer: SELLER, kind: "Fixed", status: "Active",
  cash_asset: "C1", principal: 1000n * T, rate_bps: 0, day_count: "Act360", collateral_asset: "C2",
  collateral_units: 1030n * T, cash_margin: 0n, margin_method: "Haircut", margin_bps: 200, min_transfer: 10n * T,
  term_secs: 3600, notice_secs: 0, max_rolls: 0, early_termination: false, confirmation_hash: "cd".repeat(32),
  expires_at: 0, created_at: 0, opened_at: NOW - 100, accrual_start: NOW - 100, maturity: NOW + 100_000, roll_count: 0,
  rolling_stopped: false, closed_at: 0,
};
const valuation = (exposure: bigint): Exposure => ({
  repurchase_price: 1000n * T, price: 10n ** 18n, price_timestamp: NOW, market_value: 1030n * T,
  adjusted_value: 1009n * T, cash_margin: 0n, exposure, units_to_cure: 0n,
});

let db: Db;
let actions: string[];
let chainState: { exposure: Exposure; reason: "None" | "MarginFailure" | "RepurchaseFailure" };
let keeper: Keeper;

function fakeWriter(failOn?: string) {
  const call = (name: string) => async () => {
    if (name === failOn) throw new Error("boom");
    actions.push(name);
    return { hash: `hash-${name}`, ledger: 1, result: null };
  };
  return {
    account: "GKEEPER",
    roll: call("roll"), issueMarginCall: call("issue_margin_call"),
    refreshMarginCall: call("refresh_margin_call"), extendTtl: call("extend_ttl"),
  };
}

function build(writer: ReturnType<typeof fakeWriter> | undefined, repoOver: Partial<Repo> = {}, withCall = false) {
  const chain = {
    exposure: async () => chainState.exposure,
    defaultReason: async () => chainState.reason,
    repurchasePrice: async () => 1000n * T,
    getRepo: async () => ({ ...baseRepo, ...repoOver }),
    getAgreement: async () => agreement,
    marginCall: async () => (withCall ? { amount: 5n, covered: 0n, issued_at: NOW - 10, deadline: NOW - 1, issued_by: BUYER } : null),
    substitution: async () => null,
    closeOut: async () => null,
    cashAsset: async () => ({ currency: "USD", decimals: 7, enabled: true }),
  };
  const services = {
    config: { ROLLBOOK_TTL_EXTEND_SECS: 86_400, ROLLBOOK_MATURITY_NOTICE_SECS: 86_400, ROLLBOOK_TEST_NAV_ASSETS: [] },
    db, chain,
    assets: { get: async (id: string) => ({ contract_id: id, symbol: id, name: id, decimals: 7 }) },
    currencies: { get: async () => "USD" },
    log: Fastify().log,
  } as unknown as Services;
  const k = new Keeper(services);
  (k as unknown as { writer: unknown }).writer = writer;
  return k;
}

async function seed(repoOver: Partial<Repo> = {}, withCall = false) {
  const repo = { ...baseRepo, ...repoOver };
  await store.upsertAgreement(db, agreement);
  await store.upsertRepo(db, repo, {
    margin_call: withCall ? { amount: 5n, covered: 0n, issued_at: NOW - 10, deadline: NOW - 1, issued_by: BUYER } : null,
    substitution: null, close_out: null,
  });
}

beforeAll(async () => {
  db = createPool(URL);
  await db.query("drop schema public cascade; create schema public");
  await migrate(db);
});
afterAll(() => db.end());
beforeEach(async () => {
  await db.query("truncate repos, agreements, valuations, notices, outbox, keeper_actions cascade");
  actions = [];
  chainState = { exposure: valuation(-9n * T), reason: "None" };
});

describe("keeper", () => {
  it("issues a margin call when exposure exceeds the minimum transfer amount", async () => {
    await seed();
    chainState.exposure = valuation(50n * T);
    keeper = build(fakeWriter());
    await keeper.tick(NOW);
    expect(actions).toContain("issue_margin_call");
  });
  it("does not call for a deficit within the minimum transfer amount", async () => {
    await seed();
    chainState.exposure = valuation(10n * T);
    await build(fakeWriter()).tick(NOW);
    expect(actions).not.toContain("issue_margin_call");
  });
  it("refreshes a call whose deficit has gone", async () => {
    await seed({}, true);
    await build(fakeWriter(), {}, true).tick(NOW);
    expect(actions).toContain("refresh_margin_call");
    expect(actions).not.toContain("issue_margin_call");
  });
  it("rolls a rolling repo whose term has ended, and not before", async () => {
    await seed({ kind: "Rolling", maturity: NOW - 1 });
    await build(fakeWriter(), { kind: "Rolling", maturity: NOW - 1 }).tick(NOW);
    expect(actions[0]).toBe("roll");

    actions = [];
    await seed({ kind: "Rolling", maturity: NOW + 60 });
    await build(fakeWriter(), { kind: "Rolling", maturity: NOW + 60 }).tick(NOW);
    expect(actions).not.toContain("roll");
  });
  it("extends storage TTL once, then waits", async () => {
    await seed();
    const k = build(fakeWriter());
    await k.tick(NOW);
    await k.tick(NOW);
    expect(actions.filter((a) => a === "extend_ttl")).toHaveLength(1);
  });
  it("records a failed action and carries on", async () => {
    await seed();
    chainState.exposure = valuation(50n * T);
    await build(fakeWriter("issue_margin_call")).tick(NOW);
    const rows = (await db.query("select action, status, detail from keeper_actions where action = 'issue_margin_call'")).rows;
    expect(rows[0]).toMatchObject({ status: "failed", detail: { error: "boom" } });
    expect(actions).toContain("extend_ttl");
  });
  it("sends nothing without a signer, but still values the repo and notices an overdue call", async () => {
    await seed({}, true);
    chainState.exposure = valuation(50n * T);
    chainState.reason = "MarginFailure";
    await build(undefined, {}, true).tick(NOW);
    expect(actions).toEqual([]);
    expect((await db.query("select count(*) from valuations")).rows[0].count).toBe("1");
    expect((await db.query("select kind from notices")).rows.map((r) => r.kind)).toContain("margin_call_overdue");
  });
  it("issues a missed-repurchase notice once", async () => {
    await seed({ maturity: NOW - 5000 });
    chainState.reason = "RepurchaseFailure";
    const k = build(undefined, { maturity: NOW - 5000 });
    await k.tick(NOW);
    await k.tick(NOW);
    expect((await db.query("select count(*) from notices where kind = 'repurchase_overdue'")).rows[0].count).toBe("1");
  });
});
