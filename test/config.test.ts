import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";

// Real, well-formed ids from the testnet deployment.
const REPO = "CD27NQVMFMGSBYJ3VDMUNYF6CYPOSBAAB7BHUY5MONYS64PZXGFLKDIK";
const ADAPTER = "CCEYVKONES4YN2XFVSIFUWKN6G5NU7ZZLHYCXZMXC52ZZIPBMMNJDXDL";
const base = { ROLLBOOK_REPO_CONTRACT: REPO, ROLLBOOK_PRICE_ADAPTER: ADAPTER };

/** The message of the error loadConfig throws for this environment. */
function failure(env: Record<string, string>): string {
  try {
    loadConfig(env);
  } catch (e) {
    return (e as Error).message;
  }
  throw new Error("expected loadConfig to throw");
}

describe("loadConfig", () => {
  it("needs only the two contract ids and fills in testnet defaults", () => {
    const c = loadConfig(base);
    expect(c.ROLLBOOK_RPC_URL).toBe("https://soroban-testnet.stellar.org");
    expect(c.ROLLBOOK_NETWORK_PASSPHRASE).toBe("Test SDF Network ; September 2015");
    expect(c.PORT).toBe(4100);
    expect(c.ROLLBOOK_ENABLE_INDEXER).toBe(true);
    expect(c.ROLLBOOK_KEEPER_SECRET).toBeUndefined();
    expect(c.ROLLBOOK_CORS_ORIGINS).toEqual(["http://localhost:3000"]);
  });

  it("names the setting that is missing or malformed", () => {
    expect(failure({})).toContain("ROLLBOOK_REPO_CONTRACT");
    expect(failure({ ...base, ROLLBOOK_PRICE_ADAPTER: "GABC" })).toContain("ROLLBOOK_PRICE_ADAPTER: not a contract id");
    expect(failure({ ...base, ROLLBOOK_KEEPER_SECRET: "hunter2" })).toContain("not a secret key");
    expect(failure({ ...base, PORT: "0" })).toContain("PORT");
  });

  it("treats an empty optional setting as unset, as .env.example leaves them", () => {
    const c = loadConfig({ ...base, ROLLBOOK_KEEPER_SECRET: "", ROLLBOOK_ADMIN_TOKEN: "", ROLLBOOK_PUBLISH_TEST_NAV: "" });
    expect(c.ROLLBOOK_KEEPER_SECRET).toBeUndefined();
    expect(c.ROLLBOOK_ADMIN_TOKEN).toBeUndefined();
    expect(c.ROLLBOOK_PUBLISH_TEST_NAV).toBe(false);
  });

  it("accepts a valid keeper secret and rejects a short admin token", () => {
    const secret = Keypair.random().secret();
    expect(loadConfig({ ...base, ROLLBOOK_KEEPER_SECRET: secret }).ROLLBOOK_KEEPER_SECRET).toBe(secret);
    expect(failure({ ...base, ROLLBOOK_ADMIN_TOKEN: "short" })).toContain("at least 24 characters");
  });

  it("parses flags and comma lists", () => {
    const c = loadConfig({
      ...base,
      ROLLBOOK_ENABLE_KEEPER: "0",
      ROLLBOOK_ENABLE_WEBHOOKS: "true",
      ROLLBOOK_CORS_ORIGINS: "http://a.test, http://b.test ,",
    });
    expect(c.ROLLBOOK_ENABLE_KEEPER).toBe(false);
    expect(c.ROLLBOOK_ENABLE_WEBHOOKS).toBe(true);
    expect(c.ROLLBOOK_CORS_ORIGINS).toEqual(["http://a.test", "http://b.test"]);
    expect(failure({ ...base, ROLLBOOK_ENABLE_KEEPER: "yes" })).toContain("ROLLBOOK_ENABLE_KEEPER");
  });

  it("only allows the test NAV publisher with a key and labelled assets", () => {
    const msg = failure({ ...base, ROLLBOOK_PUBLISH_TEST_NAV: "true" });
    expect(msg).toContain("ROLLBOOK_NAV_PUBLISHER_SECRET: required");
    expect(msg).toContain("ROLLBOOK_TEST_NAV_ASSETS: required");
    expect(
      failure({
        ...base,
        ROLLBOOK_PUBLISH_TEST_NAV: "true",
        ROLLBOOK_NAV_PUBLISHER_SECRET: Keypair.random().secret(),
        ROLLBOOK_TEST_NAV_ASSETS: "not-a-contract",
      }),
    ).toContain("not-a-contract is not a contract id");
    const ok = loadConfig({
      ...base,
      ROLLBOOK_PUBLISH_TEST_NAV: "true",
      ROLLBOOK_NAV_PUBLISHER_SECRET: Keypair.random().secret(),
      ROLLBOOK_TEST_NAV_ASSETS: REPO,
    });
    expect(ok.ROLLBOOK_TEST_NAV_ASSETS).toEqual([REPO]);
  });
});
