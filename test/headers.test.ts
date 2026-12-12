import Fastify from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApi } from "../src/api/server.js";
import type { Services } from "../src/services.js";

// No database or chain is touched: only routes that answer by themselves.
let app: Awaited<ReturnType<typeof buildApi>>;
beforeAll(async () => {
  const services = {
    config: { ROLLBOOK_CORS_ORIGINS: [], ROLLBOOK_MAX_DOCUMENT_BYTES: 1024 },
    db: { query: async () => ({ rows: [] }) },
    log: Fastify().log,
  } as unknown as Services;
  app = await buildApi({ services }, Fastify());
});
afterAll(() => app.close());

describe("response headers", () => {
  it("stops browsers sniffing the type and caching live data", async () => {
    const res = await app.inject({ method: "GET", url: "/health" });
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  it("sets them on errors too", async () => {
    const res = await app.inject({ method: "GET", url: "/v1/nothing-here" });
    expect(res.statusCode).toBe(404);
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
  });

  it("answers an unknown path with a JSON error, not an HTML page", async () => {
    const res = await app.inject({ method: "GET", url: "/v1/nothing-here?x=1" });
    expect(res.statusCode).toBe(404);
    expect(res.headers["content-type"]).toContain("application/json");
    expect(res.json()).toEqual({ error: "not_found", path: "/v1/nothing-here" });
  });
});
