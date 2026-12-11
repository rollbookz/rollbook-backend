import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";

/** What a caller may send as `X-Request-Id`: short, and nothing that could split a log line. */
const SAFE_ID = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * The id for a request: the caller's own `X-Request-Id` if it is safe (so a
 * client can search the backend's logs for what it sent), otherwise a fresh
 * UUID. Pass it to Fastify as `genReqId`.
 */
export function genReqId(req: IncomingMessage): string {
  const given = req.headers["x-request-id"];
  return typeof given === "string" && SAFE_ID.test(given) ? given : randomUUID();
}
