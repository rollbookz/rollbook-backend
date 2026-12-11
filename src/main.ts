import Fastify from "fastify";
import { genReqId } from "./api/request-id.js";
import { buildApi } from "./api/server.js";
import { AssetDirectory } from "./assets.js";
import { RollbookChain } from "./chain/client.js";
import { loadConfig } from "./config.js";
import { migrate } from "./db/migrate.js";
import { createPool } from "./db/pool.js";
import { Indexer } from "./indexer/indexer.js";
import { Keeper } from "./keeper/keeper.js";
import { CurrencyDirectory, type Services } from "./services.js";
import { WebhookDispatcher } from "./webhooks/dispatcher.js";
import { versionProblems } from "./chain/version.js";

const config = loadConfig();
const app = Fastify({ logger: { level: config.LOG_LEVEL }, trustProxy: config.ROLLBOOK_TRUST_PROXY, genReqId });
const db = createPool(config.DATABASE_URL);
await migrate(db);

const chain = await RollbookChain.connect({
  rpcUrl: config.ROLLBOOK_RPC_URL,
  networkPassphrase: config.ROLLBOOK_NETWORK_PASSPHRASE,
  repoContract: config.ROLLBOOK_REPO_CONTRACT,
  priceAdapter: config.ROLLBOOK_PRICE_ADAPTER,
});
const services: Services = {
  config,
  db,
  chain,
  assets: new AssetDirectory(chain),
  currencies: new CurrencyDirectory(chain),
  log: app.log,
};

// Refuse nothing, but say loudly if the contracts are not what this code expects.
services.contractVersions = await chain.versions();
app.log.info(services.contractVersions, "contract versions");
for (const problem of versionProblems(services.contractVersions)) app.log.warn(problem);

const indexer = new Indexer(services);
const keeper = new Keeper(services);
await keeper.init();
const webhooks = new WebhookDispatcher(db, app.log, fetch, config.ROLLBOOK_WEBHOOK_RETENTION_DAYS);

await buildApi({ services, keeper, indexer }, app);
await app.listen({ host: config.HOST, port: config.PORT });

if (config.ROLLBOOK_ENABLE_INDEXER) indexer.start();
if (config.ROLLBOOK_ENABLE_KEEPER) keeper.start();
if (config.ROLLBOOK_ENABLE_WEBHOOKS) webhooks.start();

// Graceful shutdown: stop taking requests, let each loop finish the pass it
// is in (a keeper transaction or a webhook delivery is never cut off), then
// close the database. A second signal, or 30 seconds, forces the exit.
let shuttingDown = false;
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, async () => {
    if (shuttingDown) process.exit(1);
    shuttingDown = true;
    app.log.info({ signal: sig }, "shutting down");
    setTimeout(() => {
      app.log.error("shutdown took over 30s; exiting");
      process.exit(1);
    }, 30_000).unref();
    await app.close();
    await Promise.all([indexer.stop(), keeper.stop(), webhooks.stop()]);
    await db.end();
    app.log.info("stopped");
    process.exit(0);
  });
}
