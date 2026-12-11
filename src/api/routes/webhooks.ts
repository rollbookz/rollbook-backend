/** Webhook subscriptions (admin only). */
import { lookup } from "node:dns/promises";
import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { isPrivateAddress } from "../../agreements/documents.js";
import { newSecret } from "../../webhooks/sign.js";
import { stellarAddress } from "../params.js";
import { HttpError, requireAdmin, type ApiDeps } from "../server.js";

const create = z.object({
  url: z.url(),
  event_types: z.array(z.string()).default([]),
  accounts: z.array(stellarAddress).default([]),
  description: z.string().max(200).optional(),
});

const update = z
  .object({
    active: z.boolean(),
    event_types: z.array(z.string()),
    accounts: z.array(stellarAddress),
    description: z.string().max(200).nullable(),
  })
  .partial()
  .refine((u) => Object.keys(u).length > 0, "send at least one of active, event_types, accounts, description");

export const webhookRoutes =
  ({ services: s }: ApiDeps): FastifyPluginAsync =>
  async (app) => {
    const admin = requireAdmin(s.config.ROLLBOOK_ADMIN_TOKEN);

    app.post("/webhooks", { preHandler: admin }, async (req, reply) => {
      const body = create.parse(req.body);
      const url = new URL(body.url);
      const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
      if (url.protocol !== "https:" && !local) throw new HttpError(400, "webhook URLs must use https");
      if (!local) {
        const addrs = await lookup(url.hostname, { all: true }).catch(() => []);
        if (addrs.length === 0 || addrs.some((a) => isPrivateAddress(a.address))) {
          throw new HttpError(400, "webhook host is not a public address");
        }
      }
      const secret = newSecret();
      const r = await s.db.query(
        `insert into webhook_subscriptions (url, secret, event_types, accounts, description)
         values ($1, $2, $3, $4, $5) returning id, url, event_types, accounts, description, active, created_at`,
        [body.url, secret, body.event_types, body.accounts, body.description ?? null],
      );
      // The secret is shown once, here.
      return reply.status(201).send({ ...r.rows[0], secret });
    });

    app.get("/webhooks", { preHandler: admin }, async () => {
      const r = await s.db.query(
        "select id, url, event_types, accounts, description, active, created_at from webhook_subscriptions order by created_at",
      );
      return { webhooks: r.rows };
    });

    /**
     * Pauses, resumes or re-filters a subscription. The URL cannot change
     * (create a new subscription instead, so it is checked again). While a
     * subscription is paused, deliveries already queued for it wait and are
     * sent on resume, but events issued during the pause are not queued.
     */
    app.patch("/webhooks/:id", { preHandler: admin }, async (req) => {
      const { id } = z.object({ id: z.uuid() }).parse(req.params);
      const u = update.parse(req.body);
      const columns = Object.keys(u);
      const sets = columns.map((c, i) => `${c} = $${i + 2}`).join(", ");
      const r = await s.db.query(
        `update webhook_subscriptions set ${sets} where id = $1
         returning id, url, event_types, accounts, description, active, created_at`,
        [id, ...columns.map((c) => u[c as keyof typeof u])],
      );
      if (!r.rowCount) throw new HttpError(404, "unknown webhook");
      return r.rows[0];
    });

    app.delete("/webhooks/:id", { preHandler: admin }, async (req, reply) => {
      const { id } = z.object({ id: z.uuid() }).parse(req.params);
      const r = await s.db.query("delete from webhook_subscriptions where id = $1", [id]);
      if (!r.rowCount) throw new HttpError(404, "unknown webhook");
      return reply.status(204).send();
    });

    /**
     * Replaces a subscription's signing secret and returns the new one, once.
     * Use it when a secret may have leaked. The subscription, its filters and
     * its delivery history stay. Deliveries still waiting to be retried are
     * signed with the new secret, so update the receiver straight after.
     */
    app.post("/webhooks/:id/rotate-secret", { preHandler: admin }, async (req) => {
      const { id } = z.object({ id: z.uuid() }).parse(req.params);
      const secret = newSecret();
      const r = await s.db.query("update webhook_subscriptions set secret = $2 where id = $1", [id, secret]);
      if (!r.rowCount) throw new HttpError(404, "unknown webhook");
      return { id, secret };
    });

    /** Queues a `webhook.test` event for one subscription, to check a receiver end to end. */
    app.post("/webhooks/:id/test", { preHandler: admin }, async (req, reply) => {
      const { id } = z.object({ id: z.uuid() }).parse(req.params);
      const sub = await s.db.query("select id from webhook_subscriptions where id = $1 and active", [id]);
      if (!sub.rowCount) throw new HttpError(404, "unknown or inactive webhook");
      const event = await s.db.query<{ id: string }>(
        "insert into outbox (type, accounts, payload) values ('webhook.test', '{}', $1) returning id",
        [JSON.stringify({ message: "Rollbook webhook test", sent_at: new Date().toISOString() })],
      );
      // Deliver to this subscription only, whatever its filters.
      await s.db.query(
        "insert into webhook_deliveries (subscription_id, outbox_id) values ($1, $2)",
        [id, event.rows[0]!.id],
      );
      await s.db.query("update outbox set fanned_out_at = now() where id = $1", [event.rows[0]!.id]);
      return reply.status(202).send({ queued: true, event_id: event.rows[0]!.id });
    });

    /** One subscription, with how many deliveries are in each state. */
    app.get("/webhooks/:id", { preHandler: admin }, async (req) => {
      const { id } = z.object({ id: z.uuid() }).parse(req.params);
      const sub = await s.db.query(
        "select id, url, event_types, accounts, description, active, created_at from webhook_subscriptions where id = $1",
        [id],
      );
      if (!sub.rowCount) throw new HttpError(404, "unknown webhook");
      const counts = await s.db.query<{ status: string; n: string }>(
        "select status, count(*) as n from webhook_deliveries where subscription_id = $1 group by status",
        [id],
      );
      const deliveries = { pending: 0, delivered: 0, failed: 0 };
      for (const c of counts.rows) deliveries[c.status as keyof typeof deliveries] = Number(c.n);
      return { ...sub.rows[0], deliveries };
    });

    /** Delivery attempts, newest first. `?status=failed` shows what gave up; `pending` what is still retrying. */
    app.get("/webhooks/:id/deliveries", { preHandler: admin }, async (req) => {
      const { id } = z.object({ id: z.uuid() }).parse(req.params);
      const q = z
        .object({
          status: z.enum(["pending", "delivered", "failed"]).optional(),
          limit: z.coerce.number().int().min(1).max(500).default(100),
        })
        .parse(req.query);
      const r = await s.db.query(
        `select id, outbox_id, status, attempts, next_attempt_at, last_status_code, last_error, delivered_at, created_at
         from webhook_deliveries where subscription_id = $1 and ($2::text is null or status = $2)
         order by id desc limit $3`,
        [id, q.status ?? null, q.limit],
      );
      return { deliveries: r.rows.map((d) => ({ ...d, id: Number(d.id) })) };
    });
  };
