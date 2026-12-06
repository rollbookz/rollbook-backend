import { describe, expect, it } from "vitest";
import { nextDelaySecs, sign, typeMatches, verify } from "../src/webhooks/sign.js";
import { isPrivateAddress } from "../src/agreements/documents.js";

describe("webhook signatures", () => {
  const secret = "whsec_test";
  const body = '{"a":1}';
  it("verifies a good signature", () => {
    expect(verify(secret, body, sign(secret, body, 1000), 1000)).toBe(true);
  });
  it("rejects a changed body, wrong secret, and stale timestamp", () => {
    const sig = sign(secret, body, 1000);
    expect(verify(secret, '{"a":2}', sig, 1000)).toBe(false);
    expect(verify("other", body, sig, 1000)).toBe(false);
    expect(verify(secret, body, sig, 1000 + 301)).toBe(false);
    expect(verify(secret, body, "garbage", 1000)).toBe(false);
  });
  it("backs off and gives up", () => {
    expect(nextDelaySecs(1)).toBe(30);
    expect(nextDelaySecs(8)).toBe(12 * 3600);
    expect(nextDelaySecs(9)).toBeNull();
  });
  it("matches event type filters", () => {
    expect(typeMatches([], "notice.margin_call")).toBe(true);
    expect(typeMatches(["notice.*"], "notice.margin_call")).toBe(true);
    expect(typeMatches(["chain.repo_opened"], "notice.margin_call")).toBe(false);
    expect(typeMatches(["notice.margin_call"], "notice.margin_call")).toBe(true);
  });
});

describe("private address detection", () => {
  it("flags non-public ranges", () => {
    for (const a of ["127.0.0.1", "10.1.2.3", "192.168.0.1", "172.16.5.5", "169.254.169.254", "::1", "fd00::1", "::ffff:10.0.0.1"]) {
      expect(isPrivateAddress(a)).toBe(true);
    }
    for (const a of ["8.8.8.8", "1.1.1.1", "2606:4700::1111"]) expect(isPrivateAddress(a)).toBe(false);
  });
});
