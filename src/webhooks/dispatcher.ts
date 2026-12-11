/**
 * Webhook dispatcher: fans queued outbox events out to matching
 * subscriptions, then delivers them with retries and exponential backoff.
 */
import { transaction, type Db } from "../db/pool.js";
import type { FastifyBaseLogger } from "fastify";
import { nextDelaySecs, sign, typeMatches } from "./sign.js";
import { PollLoop } from "../loop.js";

const TICK_MS = 2_000;
const DELIVERY_TIMEOUT_MS = 10_000;
const PRUNE_EVERY_MS = 60 * 60_000;

interface Subscription {
  id: string;
  url: string;
  secret: string;
  event_types: string[];
  accounts: string[];
}

export class WebhookDispatcher {
  private loop: PollLoop | undefined;
  private running = false;

  constructor(
    private readonly db: Db,
    private readonly log: FastifyBaseLogger,
    private readonly fetchFn: typeof fetch = fetch,
    /** Delivered events are deleted after this many days; 0 keeps them forever. */
    private readonly retentionDays = 0,
  ) {}
  private lastPrune = 0;

  start(): void {
    this.loop ??= new PollLoop(() => this.tick(), TICK_MS);
    this.loop.start();
  }

  /** Stops polling; resolves when the pass in progress has finished. */
  async stop(): Promise<void> {
    await this.loop?.stop();
  }

  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.fanOut();
      await this.deliverDue();
      if (Date.now() - this.lastPrune > PRUNE_EVERY_MS) {
        this.lastPrune = Date.now();
        await this.prune();
      }
    } catch (err) {
      this.log.error({ err }, "webhook dispatch failed");
    } finally {
      this.running = false;
    }
  }

  /**
   * Deletes delivered deliveries older than the retention period, then the
   * outbox events nothing refers to any more. Pending and failed deliveries
   * (and the events behind them) are always kept, so a failure stays
   * inspectable. Notices are not touched: they are kept for good.
   */
  async prune(): Promise<{ deliveries: number; events: number }> {
    if (this.retentionDays <= 0) return { deliveries: 0, events: 0 };
    const cutoff = `now() - make_interval(days => $1)`;
    const deliveries = await this.db.query(
      `delete from webhook_deliveries where status = 'delivered' and delivered_at < ${cutoff}`,
      [this.retentionDays],
    );
    const events = await this.db.query(
      `delete from outbox o where o.fanned_out_at is not null and o.created_at < ${cutoff}
         and not exists (select 1 from webhook_deliveries d where d.outbox_id = o.id)`,
      [this.retentionDays],
    );
    if (deliveries.rowCount || events.rowCount) {
      this.log.info({ deliveries: deliveries.rowCount, events: events.rowCount }, "pruned old webhook records");
    }
    return { deliveries: deliveries.rowCount ?? 0, events: events.rowCount ?? 0 };
  }

  /** Creates one delivery per matching subscription for each new outbox event. */
  async fanOut(): Promise<number> {
    return transaction(this.db, async (tx) => {
      const events = await tx.query<{ id: string; type: string; accounts: string[] }>(
        `select id, type, accounts from outbox where fanned_out_at is null
         order by created_at limit 200 for update skip locked`,
      );
      if (events.rows.length === 0) return 0;
      const subs = (await tx.query<Subscription>("select * from webhook_subscriptions where active")).rows;
      let created = 0;
      for (const e of events.rows) {
        for (const s of subs) {
          if (!typeMatches(s.event_types, e.type)) continue;
          if (s.accounts.length > 0 && !s.accounts.some((a) => e.accounts.includes(a))) continue;
          await tx.query(
            "insert into webhook_deliveries (subscription_id, outbox_id) values ($1, $2) on conflict do nothing",
            [s.id, e.id],
          );
          created++;
        }
        await tx.query("update outbox set fanned_out_at = now() where id = $1", [e.id]);
      }
      return created;
    });
  }

  /** Attempts every delivery that is due. Deliveries to a paused subscription wait. */
  async deliverDue(): Promise<number> {
    const due = await this.db.query<{ id: string }>(
      `select d.id from webhook_deliveries d
       join webhook_subscriptions s on s.id = d.subscription_id
       where d.status = 'pending' and d.next_attempt_at <= now() and s.active
       order by d.next_attempt_at limit 25`,
    );
    for (const { id } of due.rows) {
      await this.deliver(id);
    }
    return due.rows.length;
  }

  private async deliver(deliveryId: string): Promise<void> {
    await transaction(this.db, async (tx) => {
      // Lock the row so two dispatchers never send the same delivery at once.
      const r = await tx.query(
        `select d.id, d.attempts, s.url, s.secret, o.id as event_id, o.type, o.payload, o.created_at
         from webhook_deliveries d
         join webhook_subscriptions s on s.id = d.subscription_id
         join outbox o on o.id = d.outbox_id
         where d.id = $1 and d.status = 'pending' for update of d skip locked`,
        [deliveryId],
      );
      const row = r.rows[0];
      if (!row) return;

      const body = JSON.stringify({
        id: row.event_id,
        type: row.type,
        created_at: new Date(row.created_at).toISOString(),
        data: row.payload,
      });
      const attempt = Number(row.attempts) + 1;
      const timestamp = Math.floor(Date.now() / 1000);
      let statusCode: number | null = null;
      let error: string | null = null;
      try {
        const res = await this.fetchFn(row.url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "user-agent": "rollbook-webhooks/0.1",
            "rollbook-signature": sign(row.secret, body, timestamp),
            "rollbook-event-id": row.event_id,
            "rollbook-event-type": row.type,
            "rollbook-delivery-attempt": String(attempt),
          },
          body,
          signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
          redirect: "manual",
        });
        statusCode = res.status;
        if (!res.ok) error = `HTTP ${res.status}`;
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
      }

      if (error === null) {
        await tx.query(
          `update webhook_deliveries set status = 'delivered', attempts = $2, last_status_code = $3,
             last_error = null, delivered_at = now() where id = $1`,
          [deliveryId, attempt, statusCode],
        );
        return;
      }
      const delay = nextDelaySecs(attempt);
      await tx.query(
        `update webhook_deliveries set attempts = $2, last_status_code = $3, last_error = $4,
           status = $5, next_attempt_at = now() + make_interval(secs => $6) where id = $1`,
        [deliveryId, attempt, statusCode, error, delay === null ? "failed" : "pending", delay ?? 0],
      );
      this.log.warn({ delivery: deliveryId, attempt, error }, "webhook delivery failed");
    });
  }
}
