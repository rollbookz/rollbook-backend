/**
 * Runtime configuration, read from the environment (and from `.env` when the
 * file exists). Every setting is validated at startup so a typo fails fast.
 */
import { existsSync } from "node:fs";
import { Networks, StrKey } from "@stellar/stellar-sdk";
import { z } from "zod";

const contractId = z.string().refine((v) => StrKey.isValidContract(v), "not a contract id (C...)");
const secretKey = z.string().refine((v) => StrKey.isValidEd25519SecretSeed(v), "not a secret key (S...)");
const flag = z
  .enum(["true", "false", "1", "0", ""])
  .default("false")
  .transform((v) => v === "true" || v === "1");
const list = z
  .string()
  .default("")
  .transform((v) =>
    v
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
const optional = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess((v) => (v === "" ? undefined : v), schema.optional());

const schema = z
  .object({
    DATABASE_URL: z.string().default("postgres://rollbook@localhost:54331/rollbook"),
    HOST: z.string().default("127.0.0.1"),
    PORT: z.coerce.number().int().positive().default(4100),
    LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),

    ROLLBOOK_RPC_URL: z.url().default("https://soroban-testnet.stellar.org"),
    ROLLBOOK_NETWORK_PASSPHRASE: z.string().default(Networks.TESTNET),
    ROLLBOOK_REPO_CONTRACT: contractId,
    ROLLBOOK_PRICE_ADAPTER: contractId,
    /** First ledger to index. Use the ledger the repo contract was deployed in. */
    ROLLBOOK_START_LEDGER: z.coerce.number().int().nonnegative().default(0),

    ROLLBOOK_ENABLE_INDEXER: flag.default(true),
    ROLLBOOK_ENABLE_KEEPER: flag.default(true),
    ROLLBOOK_ENABLE_WEBHOOKS: flag.default(true),
    /** Delete delivered webhook events after this many days. 0 keeps them forever. Failed and pending ones are always kept. */
    ROLLBOOK_WEBHOOK_RETENTION_DAYS: z.coerce.number().int().nonnegative().default(30),
    ROLLBOOK_INDEXER_INTERVAL_SECS: z.coerce.number().positive().default(5),
    ROLLBOOK_KEEPER_INTERVAL_SECS: z.coerce.number().positive().default(60),
    /** /health/ready fails when the indexer is more than this many ledgers behind (about 5 s each). */
    ROLLBOOK_READY_MAX_LAG_LEDGERS: z.coerce.number().int().positive().default(120),

    /** The keeper account set in the repo contract. Without it the keeper only watches. */
    ROLLBOOK_KEEPER_SECRET: optional(secretKey),
    /** Extend each open repo's storage TTL at most this often. */
    ROLLBOOK_TTL_EXTEND_SECS: z.coerce.number().int().positive().default(86_400),
    /** Send a "repurchase date approaching" notice this long before a final repurchase date. */
    ROLLBOOK_MATURITY_NOTICE_SECS: z.coerce.number().int().nonnegative().default(86_400),

    /**
     * TEST ONLY. Re-publish a fixed 1.00 NAV for the test fund-share tokens so
     * their price stays inside the adapter's staleness limit. These tokens
     * have no underlying fund; never enable this for a real asset.
     */
    ROLLBOOK_PUBLISH_TEST_NAV: flag,
    ROLLBOOK_NAV_PUBLISHER_SECRET: optional(secretKey),
    ROLLBOOK_TEST_NAV_ASSETS: list,
    ROLLBOOK_TEST_NAV_REPUBLISH_SECS: z.coerce.number().int().positive().default(43_200),

    /** Bearer token for the admin endpoints (webhook subscriptions). */
    ROLLBOOK_ADMIN_TOKEN: optional(z.string().min(24, "use at least 24 characters")),
    ROLLBOOK_CORS_ORIGINS: list.default(["http://localhost:3000"]),
    /**
     * Requests per minute per client address on the unauthenticated POST
     * endpoints (document hashing and registration, confirmations, notice
     * verification). 0 turns the limit off. Behind a reverse proxy, also set
     * ROLLBOOK_TRUST_PROXY so the client address is the real one.
     */
    ROLLBOOK_RATE_LIMIT_PER_MIN: z.coerce.number().int().nonnegative().default(60),
    ROLLBOOK_TRUST_PROXY: flag,
    /** Largest agreement document accepted for hashing, in bytes. */
    ROLLBOOK_MAX_DOCUMENT_BYTES: z.coerce.number().int().positive().default(25 * 1024 * 1024),
  })
  .superRefine((c, ctx) => {
    if (c.ROLLBOOK_PUBLISH_TEST_NAV) {
      if (!c.ROLLBOOK_NAV_PUBLISHER_SECRET) {
        ctx.addIssue({ code: "custom", path: ["ROLLBOOK_NAV_PUBLISHER_SECRET"], message: "required when ROLLBOOK_PUBLISH_TEST_NAV is on" });
      }
      if (c.ROLLBOOK_TEST_NAV_ASSETS.length === 0) {
        ctx.addIssue({ code: "custom", path: ["ROLLBOOK_TEST_NAV_ASSETS"], message: "required when ROLLBOOK_PUBLISH_TEST_NAV is on" });
      }
      for (const asset of c.ROLLBOOK_TEST_NAV_ASSETS) {
        if (!StrKey.isValidContract(asset)) {
          ctx.addIssue({ code: "custom", path: ["ROLLBOOK_TEST_NAV_ASSETS"], message: `${asset} is not a contract id` });
        }
      }
    }
  });

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  if (env === process.env && existsSync(".env")) {
    process.loadEnvFile(".env");
  }
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`);
    throw new Error(`Invalid configuration:\n${lines.join("\n")}`);
  }
  return parsed.data;
}
