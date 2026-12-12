import { createHash } from "node:crypto";
import { Keypair } from "@stellar/stellar-sdk";
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApi } from "../src/api/server.js";
import type { Repo } from "../src/chain/types.js";
import { migrate } from "../src/db/migrate.js";
import { createPool, type Db } from "../src/db/pool.js";
import * as store from "../src/db/store.js";
import type { Services } from "../src/services.js";

const URL = process.env.TEST_DATABASE_URL ?? "postgres://rollbook@localhost:54331/rollbook_test";
const ADMIN = "test-admin-token-0123456789abcdef";
const SELLER = "GS".padEnd(56, "S");
const BUYER = "GB".padEnd(56, "B");
const DOC = Buffer.from("executed GMRA 2011, test copy");
const DOC_HASH = createHash("sha256").update(DOC).digest("hex");

let db: Db;
let app: FastifyInstance;

const repo = (over: Partial<Repo> = {}): Repo => ({
  id: 1, agreement_id: 1, seller: SELLER, buyer: BUYER, proposer: SELLER, kind: "Fixed", status: "Active",
  cash_asset: "C1", principal: 100n, rate_bps: 0, day_count: "Act360", collateral_asset: "C2", collateral_units: 110n,
  cash_margin: 0n, margin_method: "Haircut", margin_bps: 200, min_transfer: 1n, term_secs: 3600, notice_secs: 0,
  max_rolls: 0, early_termination: false, confirmation_hash: createHash("sha256").update("confirmation").digest("hex"),
  expires_at: 0, created_at: 0, opened_at: 0, accrual_start: 0, maturity: 0, roll_count: 0, rolling_stopped: false,
  closed_at: 0, ...over,
});

beforeAll(async () => {
  db = createPool(URL);
  await db.query("drop schema public cascade; create schema public");
  await migrate(db);
  // Only the parts of the chain these routes touch; reads that would hit
  // the network fail loudly instead of returning invented data.
  const chain = {
    getAgreement: async () => {
      throw new Error("not on chain");
    },
    cashAsset: async () => ({ currency: "USD", decimals: 7, enabled: true }),
  };
  const services = {
    config: { ROLLBOOK_ADMIN_TOKEN: ADMIN, ROLLBOOK_CORS_ORIGINS: [], ROLLBOOK_MAX_DOCUMENT_BYTES: 1024 * 1024 },
    db,
    chain,
    assets: { get: async (id: string) => ({ contract_id: id, symbol: id, name: id, decimals: 7 }) },
    currencies: { get: async () => "USD" },
    log: Fastify().log,
  } as unknown as Services;
  app = await buildApi({ services }, Fastify());
});
afterAll(async () => {
  await app.close();
  await db.end();
});
beforeEach(async () => {
  await db.query("truncate agreement_documents, repo_confirmations, chain_events, webhook_deliveries, outbox, webhook_subscriptions, repos, agreements cascade");
  await store.upsertAgreement(db, {
    id: 1, party_a: SELLER, party_b: BUYER, status: "Active", proposed_at: 1, signed_at: 2,
    terms: { kind: "Gmra2011", document_hash: DOC_HASH, margin_deadline_secs: 3600, repurchase_grace_secs: 1800 },
  });
  await store.upsertRepo(db, repo(), { margin_call: null, substitution: null, close_out: null });
});

const post = (url: string, body: Buffer | object, headers: Record<string, string> = {}) =>
  app.inject({
    method: "POST", url, headers,
    payload: body as never,
  });

describe("agreement documents", () => {
  it("registers a document whose SHA-256 matches the on-chain hash", async () => {
    const res = await post("/v1/agreements/1/document?filename=gmra.pdf", DOC, { "content-type": "application/octet-stream" });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ document_verified: true, document: { filename: "gmra.pdf", size_bytes: DOC.length } });
    const again = await app.inject({ url: "/v1/agreements/1" });
    expect(again.json().document.document_hash).toBe(DOC_HASH);
  });
  it("refuses a document with a different hash, and stores nothing", async () => {
    const res = await post("/v1/agreements/1/document", Buffer.from("tampered"), { "content-type": "application/octet-stream" });
    expect(res.statusCode).toBe(422);
    expect(res.json().error).toContain("does not match the on-chain hash");
    expect((await app.inject({ url: "/v1/agreements/1" })).json().document).toBeNull();
  });
  it("answers 404 for an agreement that is neither stored nor on chain", async () => {
    const res = await post("/v1/agreements/9/document", DOC, { "content-type": "application/octet-stream" });
    expect(res.statusCode).toBe(404);
  });
  it("hashes a file without registering it", async () => {
    const res = await post("/v1/documents/hash", DOC, { "content-type": "application/octet-stream" });
    expect(res.json()).toEqual({ sha256: DOC_HASH, size_bytes: DOC.length });
  });
});

describe("trade confirmations", () => {
  it("stores a confirmation only if it hashes to the on-chain confirmation_hash", async () => {
    const ok = await post("/v1/repos/1/confirmation", Buffer.from("confirmation"), { "content-type": "application/octet-stream" });
    expect(ok.statusCode).toBe(201);
    const bad = await post("/v1/repos/1/confirmation", Buffer.from("other"), { "content-type": "application/octet-stream" });
    expect(bad.statusCode).toBe(422);
    expect((await app.inject({ url: "/v1/repos/1" })).json().confirmation.body).toBe("confirmation");
  });
});

describe("repo timeline", () => {
  it("lists a repo's events oldest first and leaves out other repos and agreements", async () => {
    const ev = (id: string, name: string, subject: number) =>
      store.insertEvent(db, { id, ledger: 1, ledger_closed_at: "2026-12-07T00:00:00Z", tx_hash: "t", contract_id: "C", name, subject_id: subject, data: {} });
    await ev("0002", "repo_opened", 1);
    await ev("0001", "repo_proposed", 1);
    await ev("0003", "repo_opened", 2);
    await ev("0004", "agreement_signed", 1);
    const res = await app.inject({ url: "/v1/repos/1/events" });
    expect(res.json().events.map((e: { name: string }) => e.name)).toEqual(["repo_proposed", "repo_opened"]);
    expect((await app.inject({ url: "/v1/repos/77/events" })).statusCode).toBe(404);
  });
});

describe("webhook admin", () => {
  const auth = { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" };
  it("needs the admin token", async () => {
    const res = await post("/v1/webhooks", { url: "https://example.com/h" }, { "content-type": "application/json" });
    expect(res.statusCode).toBe(401);
  });
  it("rejects plain-http and private-address receivers", async () => {
    expect((await post("/v1/webhooks", { url: "http://example.com/h" }, auth)).statusCode).toBe(400);
    expect((await post("/v1/webhooks", { url: "https://10.0.0.5/h" }, auth)).statusCode).toBe(400);
  });
  it("shows the secret once and queues a test delivery for that subscription only", async () => {
    const created = await post("/v1/webhooks", { url: "http://127.0.0.1:9/h", event_types: ["nothing.*"] }, auth);
    expect(created.statusCode).toBe(201);
    const { id, secret } = created.json();
    expect(secret).toMatch(/^whsec_/);
    expect((await app.inject({ url: "/v1/webhooks", headers: auth })).json().webhooks[0].secret).toBeUndefined();

    const test = await post(`/v1/webhooks/${id}/test`, {}, auth);
    expect(test.statusCode).toBe(202);
    const deliveries = (await app.inject({ url: `/v1/webhooks/${id}/deliveries`, headers: auth })).json().deliveries;
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0].status).toBe("pending");
  });
});

describe("query validation", () => {
  const status = async (url: string) => (await app.inject({ url })).statusCode;
  const real = Keypair.random().publicKey();

  it("rejects an account that is not a Stellar address, instead of returning an empty list", async () => {
    for (const path of ["/v1/repos", "/v1/agreements", "/v1/notices", "/v1/exposure"]) {
      expect(await status(`${path}?account=not-an-address`), path).toBe(400);
      expect(await status(`${path}?account=${real}`), path).toBe(200);
    }
  });

  it("rejects an unknown repo status and accepts a list of known ones", async () => {
    const res = await app.inject({ url: "/v1/repos?status=Open" });
    expect(res.statusCode).toBe(400);
    expect(res.json().issues[0].path).toBe("status.0");
    expect(await status("/v1/repos?status=Active,Proposed")).toBe(200);
  });

  it("rejects a webhook that filters on a malformed account", async () => {
    const auth = { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" };
    const bad = await post("/v1/webhooks", { url: "http://127.0.0.1:9/h", accounts: ["GNOTREAL"] }, auth);
    expect(bad.statusCode).toBe(400);
    const good = await post("/v1/webhooks", { url: "http://127.0.0.1:9/h", accounts: [real] }, auth);
    expect(good.statusCode).toBe(201);
  });
});

describe("keeper log filters", () => {
  it("filters by repo, action and status, and limits the rows", async () => {
    await db.query("truncate keeper_actions");
    const act = (action: string, repo_id: number, status: "succeeded" | "failed") => store.recordKeeperAction(db, { action, repo_id, status });
    await act("roll", 1, "succeeded");
    await act("roll", 2, "failed");
    await act("issue_margin_call", 2, "succeeded");
    await act("extend_ttl", 1, "succeeded");
    const rows = async (qs: string) => (await app.inject({ url: `/v1/keeper?${qs}` })).json().actions.map((a: { action: string; repo_id: number }) => `${a.action}:${a.repo_id}`);

    expect(await rows("")).toEqual(["extend_ttl:1", "issue_margin_call:2", "roll:2", "roll:1"]);
    expect(await rows("repo_id=2")).toEqual(["issue_margin_call:2", "roll:2"]);
    expect(await rows("action=roll")).toEqual(["roll:2", "roll:1"]);
    expect(await rows("status=failed")).toEqual(["roll:2"]);
    expect(await rows("repo_id=1&status=succeeded")).toEqual(["extend_ttl:1", "roll:1"]);
    expect(await rows("limit=1")).toEqual(["extend_ttl:1"]);
    expect((await app.inject({ url: "/v1/keeper?status=weird" })).statusCode).toBe(400);
  });
});

describe("notice filters", () => {
  it("narrows by kind and by time window", async () => {
    const { issueNotice } = await import("../src/notices/notices.js");
    await db.query("truncate notices, outbox cascade");
    const base = { repo_id: 1, agreement_id: 1, recipients: [SELLER, BUYER], title: "t", lines: [], facts: {} };
    await issueNotice(db, { ...base, kind: "margin_call", dedupe_key: "f:1" }, new Date("2026-12-01T00:00:00Z"));
    await issueNotice(db, { ...base, kind: "margin_call_overdue", dedupe_key: "f:2" }, new Date("2026-12-02T00:00:00Z"));
    await issueNotice(db, { ...base, kind: "repurchase_overdue", dedupe_key: "f:3" }, new Date("2026-12-03T00:00:00Z"));
    const kinds = async (qs: string) => (await app.inject({ url: `/v1/notices?${qs}` })).json().notices.map((n: { kind: string }) => n.kind);

    expect(await kinds("")).toEqual(["repurchase_overdue", "margin_call_overdue", "margin_call"]);
    expect(await kinds("kind=margin_call")).toEqual(["margin_call"]);
    expect(await kinds("kind=margin_call,margin_call_overdue")).toEqual(["margin_call_overdue", "margin_call"]);
    // since is inclusive, until is exclusive, so consecutive polls never overlap.
    expect(await kinds("since=2026-12-02T00:00:00Z")).toEqual(["repurchase_overdue", "margin_call_overdue"]);
    expect(await kinds("until=2026-12-02T00:00:00Z")).toEqual(["margin_call"]);
    expect(await kinds("since=2026-12-02T00:00:00Z&until=2026-12-03T00:00:00Z")).toEqual(["margin_call_overdue"]);
    expect((await app.inject({ url: "/v1/notices?since=yesterday-ish" })).statusCode).toBe(400);
  });
});

describe("webhook updates", () => {
  const auth = { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" };
  const patch = (id: string, body: unknown, headers: Record<string, string> = auth) =>
    app.inject({ method: "PATCH", url: `/v1/webhooks/${id}`, headers, payload: JSON.stringify(body) });

  it("pauses, resumes and re-filters a subscription without touching its URL or secret", async () => {
    const created = (await post("/v1/webhooks", { url: "http://127.0.0.1:9/h", description: "before" }, auth)).json();
    const paused = await patch(created.id, { active: false, event_types: ["notice.*"], description: "after" });
    expect(paused.statusCode).toBe(200);
    expect(paused.json()).toMatchObject({ id: created.id, active: false, event_types: ["notice.*"], description: "after", url: created.url });
    const row = (await db.query("select secret, accounts from webhook_subscriptions where id = $1", [created.id])).rows[0];
    expect(row.secret).toBe(created.secret);
    expect(row.accounts).toEqual([]); // not sent, so unchanged

    expect((await patch(created.id, { active: true })).json().active).toBe(true);
    expect((await patch(created.id, { description: null })).json().description).toBeNull();
  });

  it("refuses an empty update, a malformed field, an unknown id, and a missing token", async () => {
    const created = (await post("/v1/webhooks", { url: "http://127.0.0.1:9/h" }, auth)).json();
    expect((await patch(created.id, {})).statusCode).toBe(400);
    expect((await patch(created.id, { accounts: ["GNOTREAL"] })).statusCode).toBe(400);
    expect((await patch(created.id, { url: "https://elsewhere.example/h" })).statusCode).toBe(400);
    expect((await patch("00000000-0000-4000-8000-000000000000", { active: false })).statusCode).toBe(404);
    expect((await patch(created.id, { active: false }, { "content-type": "application/json" })).statusCode).toBe(401);
  });
});

describe("webhook inspection", () => {
  const auth = { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" };
  it("shows one subscription with delivery counts, and filters deliveries by status", async () => {
    const created = (await post("/v1/webhooks", { url: "http://127.0.0.1:9/h" }, auth)).json();
    const insert = async (status: string) => {
      const o = await db.query("insert into outbox (type, accounts, payload) values ('webhook.test', '{}', '{}') returning id");
      await db.query("insert into webhook_deliveries (subscription_id, outbox_id, status) values ($1, $2, $3)", [created.id, o.rows[0].id, status]);
    };
    for (const status of ["delivered", "delivered", "failed", "pending"]) await insert(status);

    const one = await app.inject({ url: `/v1/webhooks/${created.id}`, headers: auth });
    expect(one.statusCode).toBe(200);
    expect(one.json()).toMatchObject({ id: created.id, url: created.url, active: true, deliveries: { pending: 1, delivered: 2, failed: 1 } });
    expect(one.json().secret).toBeUndefined();

    const failed = (await app.inject({ url: `/v1/webhooks/${created.id}/deliveries?status=failed`, headers: auth })).json().deliveries;
    expect(failed.map((d: { status: string }) => d.status)).toEqual(["failed"]);
    const all = (await app.inject({ url: `/v1/webhooks/${created.id}/deliveries`, headers: auth })).json().deliveries;
    expect(all).toHaveLength(4);
    expect((await app.inject({ url: `/v1/webhooks/${created.id}/deliveries?limit=1`, headers: auth })).json().deliveries).toHaveLength(1);
    expect((await app.inject({ url: `/v1/webhooks/${created.id}/deliveries?status=weird`, headers: auth })).statusCode).toBe(400);
  });
  it("needs the admin token and a known id", async () => {
    const id = "00000000-0000-4000-8000-000000000000";
    expect((await app.inject({ url: `/v1/webhooks/${id}` })).statusCode).toBe(401);
    expect((await app.inject({ url: `/v1/webhooks/${id}`, headers: auth })).statusCode).toBe(404);
  });
});

describe("webhook secret rotation", () => {
  const auth = { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" };
  it("issues a new secret, stores it, and keeps the subscription", async () => {
    const created = (await post("/v1/webhooks", { url: "http://127.0.0.1:9/h", description: "rotate me" }, auth)).json();
    const stored = async () => (await db.query("select secret from webhook_subscriptions where id = $1", [created.id])).rows[0].secret;
    expect(await stored()).toBe(created.secret);

    const rotated = await post(`/v1/webhooks/${created.id}/rotate-secret`, {}, auth);
    expect(rotated.statusCode).toBe(200);
    const { secret } = rotated.json();
    expect(secret).toMatch(/^whsec_/);
    expect(secret).not.toBe(created.secret);
    expect(await stored()).toBe(secret);

    // Still listed, and the list never shows a secret.
    const listed = (await app.inject({ url: "/v1/webhooks", headers: auth })).json().webhooks;
    expect(listed.find((w: { id: string }) => w.id === created.id)).toMatchObject({ description: "rotate me", active: true });
    expect(JSON.stringify(listed)).not.toContain(secret);
  });
  it("needs the admin token and a known subscription", async () => {
    const id = "00000000-0000-4000-8000-000000000000";
    expect((await post(`/v1/webhooks/${id}/rotate-secret`, {}, { "content-type": "application/json" })).statusCode).toBe(401);
    expect((await post(`/v1/webhooks/${id}/rotate-secret`, {}, auth)).statusCode).toBe(404);
  });
});

describe("notice verification", () => {
  it("recognises an issued notice from its webhook data, and flags any change", async () => {
    const { issueNotice } = await import("../src/notices/notices.js");
    await db.query("truncate notices, outbox cascade");
    await issueNotice(db, {
      kind: "margin_call", repo_id: 1, agreement_id: 1, recipients: [SELLER, BUYER], dedupe_key: "verify:1",
      title: "Margin call", lines: ["Deliver 5"], facts: { amount: 5n },
    });
    const data = (await db.query("select payload from outbox")).rows[0].payload;

    const ok = (await post("/v1/notices/verify", { payload: data }, { "content-type": "application/json" })).json();
    expect(ok).toMatchObject({ issued_by_this_backend: true, matches_claimed_hash: true, body_text_matches: true });

    const altered = { ...data, facts: { ...data.facts, amount: "500" } };
    const bad = (await post("/v1/notices/verify", { payload: altered }, { "content-type": "application/json" })).json();
    expect(bad).toMatchObject({ issued_by_this_backend: false, matches_claimed_hash: false });
  });
});

describe("single notice lookup", () => {
  it("rejects an id that is not a UUID and reports an unknown one as 404", async () => {
    expect((await app.inject({ method: "GET", url: "/v1/notices/not-a-uuid" })).statusCode).toBe(400);
    const res = await app.inject({ method: "GET", url: "/v1/notices/3f2b8c1e-7a4d-4e0b-9c55-0d1a2b3c4d5e" });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: "unknown notice" });
  });
});
