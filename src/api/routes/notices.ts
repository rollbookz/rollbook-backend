import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { createHash } from "node:crypto";
import { canonicalJson, getNotice, listNotices } from "../../notices/notices.js";
import { stellarAddress } from "../params.js";
import { HttpError, type ApiDeps } from "../server.js";

export const noticeRoutes =
  ({ services: s }: ApiDeps): FastifyPluginAsync =>
  async (app) => {
    app.get("/notices", async (req) => {
      const q = z
        .object({
          account: stellarAddress.optional(),
          repo_id: z.coerce.number().int().optional(),
          /** Comma separated, for example `margin_call,margin_call_overdue`. */
          kind: z.string().optional(),
          since: z.coerce.date().optional(),
          until: z.coerce.date().optional(),
          limit: z.coerce.number().int().min(1).max(500).default(100),
        })
        .parse(req.query);
      const { kind, ...rest } = q;
      return { notices: await listNotices(s.db, { ...rest, kinds: kind?.split(",").filter(Boolean) }) };
    });

    /**
     * Checks a notice a party received (for example by webhook or email).
     * Send the notice payload, or the webhook event's `data` object as is.
     * Returns the SHA-256 of its canonical JSON and whether this backend
     * issued a notice with that hash, so an altered or invented notice shows
     * up as unknown.
     */
    app.post("/notices/verify", async (req) => {
      const body = z
        .object({ payload: z.record(z.string(), z.unknown()), body_text: z.string().optional() })
        .parse(req.body);
      // Webhook deliveries wrap the payload with these three fields.
      const { notice_id: _id, body_text: wrappedBody, sha256: claimed, ...payload } = body.payload as Record<string, unknown>;
      const sha256 = createHash("sha256").update(canonicalJson(payload)).digest("hex");
      const r = await s.db.query<{ id: string; created_at: Date; body_text: string }>(
        "select id, created_at, body_text from notices where sha256 = $1",
        [sha256],
      );
      const issued = r.rows[0];
      const text = body.body_text ?? (typeof wrappedBody === "string" ? wrappedBody : undefined);
      return {
        sha256,
        matches_claimed_hash: typeof claimed === "string" ? claimed === sha256 : null,
        issued_by_this_backend: Boolean(issued),
        notice_id: issued?.id ?? null,
        issued_at: issued?.created_at ?? null,
        body_text_matches: issued && text !== undefined ? issued.body_text === text : null,
      };
    });

    app.get("/notices/:id", async (req) => {
      const { id } = z.object({ id: z.uuid() }).parse(req.params);
      const notice = await getNotice(s.db, id);
      if (!notice) throw new HttpError(404, "unknown notice");
      return notice;
    });
  };
