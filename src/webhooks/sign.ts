/**
 * Webhook signatures.
 *
 * Each delivery carries `Rollbook-Signature: t=<unix seconds>,v1=<hex>`, where
 * v1 is HMAC-SHA256(secret, "<t>.<raw body>"). Receivers recompute it over
 * the raw body and reject stale timestamps to stop replays.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const SIGNATURE_HEADER = "rollbook-signature";

export function newSecret(): string {
  return `whsec_${randomBytes(32).toString("base64url")}`;
}

export function sign(secret: string, body: string, timestamp: number): string {
  const mac = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
  return `t=${timestamp},v1=${mac}`;
}

/** Verifies a signature header; `toleranceSecs` bounds the timestamp age. */
export function verify(secret: string, body: string, header: string, nowSecs: number, toleranceSecs = 300): boolean {
  const parts = Object.fromEntries(
    header.split(",").map((kv) => {
      const i = kv.indexOf("=");
      return [kv.slice(0, i).trim(), kv.slice(i + 1).trim()];
    }),
  );
  const t = Number(parts.t);
  if (!Number.isFinite(t) || !parts.v1 || Math.abs(nowSecs - t) > toleranceSecs) return false;
  const expected = Buffer.from(sign(secret, body, t).split("v1=")[1]!, "hex");
  const given = Buffer.from(parts.v1, "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** Retry schedule after each failed attempt, in seconds. */
export const RETRY_DELAYS_SECS = [30, 120, 600, 1800, 3600, 3 * 3600, 6 * 3600, 12 * 3600];

export function nextDelaySecs(attemptsSoFar: number): number | null {
  return RETRY_DELAYS_SECS[attemptsSoFar - 1] ?? null;
}

/** Does a subscription's type filter accept an event type? Supports "prefix.*". */
export function typeMatches(filters: string[], type: string): boolean {
  if (filters.length === 0) return true;
  return filters.some((f) => f === type || f === "*" || (f.endsWith(".*") && type.startsWith(f.slice(0, -1))));
}
