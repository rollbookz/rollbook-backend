import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { buildApi } from "../src/api/server.js";
import { RateLimiter } from "../src/api/ratelimit.js";
import type { Services } from "../src/services.js";

describe("RateLimiter", () => {
  it("allows the limit, refuses beyond it, and says when to retry", () => {
    const l = new RateLimiter(2, 60_000);
    expect(l.hit("a", 0)).toMatchObject({ ok: true, remaining: 1 });
    expect(l.hit("a", 1_000)).toMatchObject({ ok: true, remaining: 0 });
    expect(l.hit("a", 2_000)).toEqual({ ok: false, remaining: 0, retryAfterSecs: 58 });
  });
  it("counts clients separately and resets after the window", () => {
    const l = new RateLimiter(1, 60_000);
    expect(l.hit("a", 0).ok).toBe(true);
    expect(l.hit("a", 10).ok).toBe(false);
    expect(l.hit("b", 10).ok).toBe(true);
    expect(l.hit("a", 60_000).ok).toBe(true);
  });
});

describe("rate limit on the API", () => {
  const services = (perMinute: number) =>
    ({
      config: { ROLLBOOK_RATE_LIMIT_PER_MIN: perMinute, ROLLBOOK_CORS_ORIGINS: [], ROLLBOOK_MAX_DOCUMENT_BYTES: 1024 },
      db: { query: async () => ({ rows: [] }) },
      log: Fastify().log,
    }) as unknown as Services;
  const post = (app: Awaited<ReturnType<typeof buildApi>>, url: string) =>
    app.inject({ method: "POST", url, headers: { "content-type": "application/octet-stream" }, payload: "x" });

  it("answers 429 with Retry-After once a client passes the limit, and never limits GETs", async () => {
    const app = await buildApi({ services: services(2) }, Fastify());
    expect((await post(app, "/v1/documents/hash")).statusCode).toBe(200);
    expect((await post(app, "/v1/documents/hash")).statusCode).toBe(200);
    const third = await post(app, "/v1/documents/hash");
    expect(third.statusCode).toBe(429);
    expect(third.json()).toMatchObject({ error: "rate_limited" });
    expect(Number(third.headers["retry-after"])).toBeGreaterThan(0);
    expect((await app.inject({ url: "/health" })).statusCode).toBe(200);
  });

  it("is off when set to 0", async () => {
    const app = await buildApi({ services: services(0) }, Fastify());
    for (let i = 0; i < 5; i++) expect((await post(app, "/v1/documents/hash")).statusCode).toBe(200);
  });
});
