/**
 * REST API. Amounts are returned as decimal strings in each token's smallest
 * unit (JSON numbers cannot hold i128); token decimals come with every asset.
 */
import { timingSafeEqual } from "node:crypto";
import cors from "@fastify/cors";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { ZodError } from "zod";
import { ContractError } from "../chain/client.js";
import { DocumentError } from "../agreements/documents.js";
import type { Keeper } from "../keeper/keeper.js";
import type { Indexer } from "../indexer/indexer.js";
import type { Services } from "../services.js";
import { assessReadiness } from "./readiness.js";
import { RateLimiter } from "./ratelimit.js";
import { agreementRoutes } from "./routes/agreements.js";
import { coreRoutes } from "./routes/core.js";
import { noticeRoutes } from "./routes/notices.js";
import { repoRoutes } from "./routes/repos.js";
import { webhookRoutes } from "./routes/webhooks.js";

export interface ApiDeps {
  services: Services;
  keeper?: Keeper;
  indexer?: Indexer;
}

/** JSON with bigint as decimal strings. */
export function toJson(value: unknown): string {
  return JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
}

export class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

export async function buildApi(deps: ApiDeps, app: FastifyInstance = Fastify()): Promise<FastifyInstance> {
  const { config } = deps.services;
  app.setReplySerializer((payload) => toJson(payload));
  await app.register(cors, { origin: config.ROLLBOOK_CORS_ORIGINS, methods: ["GET", "POST", "PATCH", "DELETE"], exposedHeaders: ["x-request-id", "retry-after"] });

  // Documents and confirmations are uploaded as raw bytes, because their
  // SHA-256 must be computed over exactly what was signed.
  app.addContentTypeParser(
    ["application/octet-stream", "application/pdf"],
    { parseAs: "buffer", bodyLimit: config.ROLLBOOK_MAX_DOCUMENT_BYTES },
    (_req, body, done) => done(null, body),
  );

  // Unauthenticated POSTs each hash or store something, so they are limited
  // per client address. Webhook admin routes have their own token.
  const perMinute = config.ROLLBOOK_RATE_LIMIT_PER_MIN ?? 0;
  if (perMinute > 0) {
    const limiter = new RateLimiter(perMinute, 60_000);
    app.addHook("onRequest", async (req, reply) => {
      if (req.method !== "POST" || req.url.startsWith("/v1/webhooks")) return;
      const result = limiter.hit(req.ip);
      reply.header("ratelimit-remaining", String(result.remaining));
      if (!result.ok) {
        reply.header("retry-after", String(result.retryAfterSecs));
        return reply.status(429).send({ error: "rate_limited", retry_after_secs: result.retryAfterSecs });
      }
    });
  }

  // Every response says which request it answers, to quote when asking about a failure.
  app.addHook("onSend", async (req, reply) => {
    reply.header("x-request-id", req.id);
    // The API only returns JSON or the bytes the caller uploaded, so browsers
    // must not guess another type. Live chain data must not be cached either.
    reply.header("x-content-type-options", "nosniff");
    reply.header("cache-control", "no-store");
  });

  app.setErrorHandler((err: unknown, req, reply) => {
    if (err instanceof ZodError) {
      return reply.status(400).send({ error: "invalid_request", issues: err.issues.map((i) => ({ path: i.path.join("."), message: i.message })) });
    }
    if (err instanceof HttpError || err instanceof DocumentError) {
      return reply.status(err.statusCode).send({ error: err.message });
    }
    if (err instanceof ContractError) {
      return reply.status(409).send({ error: "contract_error", method: err.method, code: err.code, name: err.errorName });
    }
    const e = err as { statusCode?: number; message?: string };
    if (e.statusCode && e.statusCode < 500) {
      return reply.status(e.statusCode).send({ error: e.message });
    }
    req.log.error({ err }, "request failed");
    return reply.status(500).send({ error: "internal_error", request_id: req.id });
  });

  // Unknown paths answer in the same shape as every other error.
  app.setNotFoundHandler((req, reply) => reply.status(404).send({ error: "not_found", path: req.url.split("?")[0] }));

  await app.register(coreRoutes(deps), { prefix: "/v1" });
  await app.register(agreementRoutes(deps), { prefix: "/v1" });
  await app.register(repoRoutes(deps), { prefix: "/v1" });
  await app.register(noticeRoutes(deps), { prefix: "/v1" });
  await app.register(webhookRoutes(deps), { prefix: "/v1" });
  // Liveness: the process is up and the database answers.
  app.get("/health", async () => {
    await deps.services.db.query("select 1");
    return { ok: true };
  });
  // Readiness: also caught up with the chain. 503 when any check fails.
  app.get("/health/ready", async (_req, reply) => {
    const { db, chain } = deps.services;
    const [database, latestLedger] = await Promise.all([
      db.query("select 1").then(() => true, () => false),
      chain.latestLedger().then((l) => l.sequence, () => null),
    ]);
    const result = assessReadiness({
      now: Date.now(),
      database,
      latestLedger,
      indexer: {
        enabled: config.ROLLBOOK_ENABLE_INDEXER && Boolean(deps.indexer),
        lastRun: deps.indexer?.lastRun,
        lastError: deps.indexer?.lastError,
      },
      keeper: {
        enabled: config.ROLLBOOK_ENABLE_KEEPER && Boolean(deps.keeper),
        lastRunAt: deps.keeper?.status.last_run_at ?? null,
        lastError: deps.keeper?.status.last_error ?? null,
        intervalSecs: config.ROLLBOOK_KEEPER_INTERVAL_SECS,
      },
      maxLagLedgers: config.ROLLBOOK_READY_MAX_LAG_LEDGERS,
    });
    return reply.status(result.ready ? 200 : 503).send(result);
  });
  return app;
}

/** preHandler for admin endpoints: `Authorization: Bearer <ROLLBOOK_ADMIN_TOKEN>`. */
export function requireAdmin(token: string | undefined) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    if (!token) {
      return reply.status(503).send({ error: "admin endpoints are disabled: set ROLLBOOK_ADMIN_TOKEN" });
    }
    const given = Buffer.from((req.headers.authorization ?? "").replace(/^Bearer\s+/i, ""));
    const expected = Buffer.from(token);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      return reply.status(401).send({ error: "unauthorized" });
    }
  };
}
