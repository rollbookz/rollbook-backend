import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import pino from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { migrate } from "../src/db/migrate.js";
import { createPool, type Db } from "../src/db/pool.js";
import { issueNotice, canonicalJson, type Notice } from "../src/notices/notices.js";
import { WebhookDispatcher } from "../src/webhooks/dispatcher.js";
import { verify } from "../src/webhooks/sign.js";

const URL = process.env.TEST_DATABASE_URL ?? "postgres://rollbook@localhost:54331/rollbook_test";
const SELLER = "GS".padEnd(56, "S");
const BUYER = "GB".padEnd(56, "B");
const notice: Notice = {
  kind: "margin_call", repo_id: 7, agreement_id: 1, recipients: [SELLER, BUYER], dedupe_key: "margin_call:7:100",
  title: "Margin call on repo #7", lines: ["Deliver by tomorrow."], facts: { amount: 5n, b: 1, a: 2 },
};

let db: Db;
let server: Server;
let url: string;
const received: { headers: Record<string, string | string[] | undefined>; body: string }[] = [];
let status = 200;

beforeAll(async () => {
  db = createPool(URL);
  await db.query("drop schema public cascade; create schema public");
  await migrate(db);
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      received.push({ headers: req.headers, body });
      res.statusCode = status;
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`;
});
afterAll(async () => {
  server.close();
  await db.end();
});
beforeEach(async () => {
  received.length = 0;
  status = 200;
  await db.query("truncate webhook_deliveries, outbox, notices, webhook_subscriptions cascade");
});

const log = pino({ level: "silent" });

async function subscribe(over: Partial<{ event_types: string[]; accounts: string[] }> = {}) {
  const r = await db.query<{ id: string }>(
    "insert into webhook_subscriptions (url, secret, event_types, accounts) values ($1, 'whsec_x', $2, $3) returning id",
    [url, over.event_types ?? [], over.accounts ?? []],
  );
  return r.rows[0]!.id;
}

describe("notices", () => {
  it("stores a notice once, with a hash over its canonical JSON", async () => {
    const first = await issueNotice(db, notice, new Date("2026-12-06T00:00:00Z"));
    const again = await issueNotice(db, notice, new Date("2026-12-06T00:05:00Z"));
    expect(first).toBeTruthy();
    expect(again).toBeNull();
    const row = (await db.query("select sha256, body_text from notices")).rows[0];
    expect(row.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(row.body_text).toContain(`Notice SHA-256: ${row.sha256}`);
    expect((await db.query("select count(*) from outbox")).rows[0].count).toBe("1");
  });
  it("canonical JSON ignores key order and stringifies bigint", () => {
    expect(canonicalJson({ b: 1n, a: { d: 1, c: 2 } })).toBe('{"a":{"c":2,"d":1},"b":"1"}');
  });
});

describe("webhook delivery", () => {
  it("delivers a signed event to a matching subscription", async () => {
    await subscribe({ event_types: ["notice.*"], accounts: [SELLER] });
    await issueNotice(db, notice);
    const d = new WebhookDispatcher(db, log);
    await d.tick();
    expect(received).toHaveLength(1);
    const r = received[0]!;
    expect(verify("whsec_x", r.body, String(r.headers["rollbook-signature"]), Math.floor(Date.now() / 1000))).toBe(true);
    expect(JSON.parse(r.body).type).toBe("notice.margin_call");
    expect((await db.query("select status from webhook_deliveries")).rows[0].status).toBe("delivered");
  });
  it("skips subscriptions whose filters do not match", async () => {
    await subscribe({ event_types: ["chain.*"] });
    await subscribe({ accounts: ["G".padEnd(56, "X")] });
    await issueNotice(db, notice);
    await new WebhookDispatcher(db, log).tick();
    expect(received).toHaveLength(0);
    expect((await db.query("select count(*) from webhook_deliveries")).rows[0].count).toBe("0");
  });
  it("retries with backoff after a failure, then delivers", async () => {
    await subscribe();
    await issueNotice(db, notice);
    const d = new WebhookDispatcher(db, log);
    status = 500;
    await d.tick();
    let row = (await db.query("select status, attempts, last_status_code from webhook_deliveries")).rows[0];
    expect(row).toMatchObject({ status: "pending", attempts: 1, last_status_code: 500 });
    await d.tick(); // not due yet: backoff
    expect(received).toHaveLength(1);
    status = 200;
    await db.query("update webhook_deliveries set next_attempt_at = now()");
    await d.tick();
    row = (await db.query("select status, attempts from webhook_deliveries")).rows[0];
    expect(row).toMatchObject({ status: "delivered", attempts: 2 });
  });
  it("holds queued deliveries while a subscription is paused and sends them on resume", async () => {
    await subscribe();
    await issueNotice(db, notice);
    const d = new WebhookDispatcher(db, log);
    status = 500;
    await d.tick(); // fan-out creates the delivery; the receiver refuses it
    status = 200;
    await db.query("update webhook_subscriptions set active = false");
    await db.query("update webhook_deliveries set next_attempt_at = now()");
    await d.tick();
    expect(received).toHaveLength(1); // only the first, failed attempt
    await db.query("update webhook_subscriptions set active = true");
    await d.tick();
    expect(received).toHaveLength(2);
    expect((await db.query("select status from webhook_deliveries")).rows[0].status).toBe("delivered");
  });
});
