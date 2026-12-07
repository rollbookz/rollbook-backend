import Fastify from "fastify";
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
const app = Fastify({ logger: { level: config.LOG_LEVEL } });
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
const webhooks = new WebhookDispatcher(db, app.log);

await buildApi({ services, keeper, indexer }, app);
await app.listen({ host: config.HOST, port: config.PORT });

if (config.ROLLBOOK_ENABLE_INDEXER) indexer.start();
if (config.ROLLBOOK_ENABLE_KEEPER) keeper.start();
if (config.ROLLBOOK_ENABLE_WEBHOOKS) webhooks.start();

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, async () => {
    indexer.stop();
    keeper.stop();
    webhooks.stop();
    await app.close();
    await db.end();
    process.exit(0);
  });
}
