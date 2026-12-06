/** Webhook subscriptions (admin only). */
import { lookup } from "node:dns/promises";
import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { isPrivateAddress } from "../../agreements/documents.js";
import { newSecret } from "../../webhooks/sign.js";
import { HttpError, requireAdmin, type ApiDeps } from "../server.js";

const create = z.object({
  url: z.url(),
  event_types: z.array(z.string()).default([]),
  accounts: z.array(z.string()).default([]),
  description: z.string().max(200).optional(),
});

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

    app.delete("/webhooks/:id", { preHandler: admin }, async (req, reply) => {
      const { id } = z.object({ id: z.uuid() }).parse(req.params);
      const r = await s.db.query("delete from webhook_subscriptions where id = $1", [id]);
      if (!r.rowCount) throw new HttpError(404, "unknown webhook");
      return reply.status(204).send();
    });

    app.get("/webhooks/:id/deliveries", { preHandler: admin }, async (req) => {
      const { id } = z.object({ id: z.uuid() }).parse(req.params);
      const r = await s.db.query(
        `select id, outbox_id, status, attempts, next_attempt_at, last_status_code, last_error, delivered_at, created_at
         from webhook_deliveries where subscription_id = $1 order by id desc limit 100`,
        [id],
      );
      return { deliveries: r.rows.map((d) => ({ ...d, id: Number(d.id) })) };
    });
  };
