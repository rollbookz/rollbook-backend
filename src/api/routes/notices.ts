import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { getNotice, listNotices } from "../../notices/notices.js";
import { HttpError, type ApiDeps } from "../server.js";

export const noticeRoutes =
  ({ services: s }: ApiDeps): FastifyPluginAsync =>
  async (app) => {
    app.get("/notices", async (req) => {
      const q = z
        .object({
          account: z.string().optional(),
          repo_id: z.coerce.number().int().optional(),
          limit: z.coerce.number().int().min(1).max(500).default(100),
        })
        .parse(req.query);
      return { notices: await listNotices(s.db, q) };
    });

    app.get("/notices/:id", async (req) => {
      const { id } = z.object({ id: z.uuid() }).parse(req.params);
      const notice = await getNotice(s.db, id);
      if (!notice) throw new HttpError(404, "unknown notice");
      return notice;
    });
  };
