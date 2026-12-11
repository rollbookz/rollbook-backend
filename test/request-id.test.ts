import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { buildApi } from "../src/api/server.js";
import { genReqId } from "../src/api/request-id.js";
import type { Services } from "../src/services.js";

const services = {
  config: { ROLLBOOK_CORS_ORIGINS: [], ROLLBOOK_MAX_DOCUMENT_BYTES: 1024 },
  // A database that is down, to provoke a 500 from /health.
  db: { query: async () => { throw new Error("connection refused"); } },
  log: Fastify().log,
} as unknown as Services;

const api = () => buildApi({ services }, Fastify({ genReqId, logger: false }));

describe("request ids", () => {
  it("generates a UUID when the caller sends none, and returns it", async () => {
    const res = await (await api()).inject({ url: "/v1/does-not-exist" });
    expect(res.headers["x-request-id"]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });

  it("echoes a safe id from the caller", async () => {
    const res = await (await api()).inject({ url: "/v1/does-not-exist", headers: { "x-request-id": "desk-42.a_b" } });
    expect(res.headers["x-request-id"]).toBe("desk-42.a_b");
  });

  it("replaces an id that is too long or has unsafe characters", async () => {
    const app = await api();
    for (const bad of ["x".repeat(65), "has space", "a\\nb", "<script>"]) {
      const res = await app.inject({ url: "/v1/does-not-exist", headers: { "x-request-id": bad } });
      expect(res.headers["x-request-id"], bad).not.toBe(bad);
    }
  });

  it("puts the id in a 500 body so it can be quoted", async () => {
    const res = await (await api()).inject({ url: "/health", headers: { "x-request-id": "trace-me" } });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: "internal_error", request_id: "trace-me" });
    expect(res.headers["x-request-id"]).toBe("trace-me");
  });
});
