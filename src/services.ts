/**
 * The shared dependencies every component receives, plus helpers that load
 * a repo's full context (agreement, assets, currency) for valuation and
 * notices.
 */
import type { FastifyBaseLogger } from "fastify";
import type { AssetDirectory } from "./assets.js";
import type { RollbookChain } from "./chain/client.js";
import type { Repo } from "./chain/types.js";
import type { Config } from "./config.js";
import type { Db } from "./db/pool.js";
import * as store from "./db/store.js";
import type { RepoContext } from "./notices/builders.js";

export interface Services {
  config: Config;
  db: Db;
  chain: RollbookChain;
  assets: AssetDirectory;
  log: FastifyBaseLogger;
  currencies: CurrencyDirectory;
  /** Contract versions read at startup. */
  contractVersions?: { repo_agreement: string | null; price_adapter: string | null };
}

/** The currency each cash token represents, as set in the repo contract. */
export class CurrencyDirectory {
  private readonly cache = new Map<string, Promise<string>>();

  constructor(private readonly chain: Pick<RollbookChain, "cashAsset">) {}

  get(token: string): Promise<string> {
    let entry = this.cache.get(token);
    if (!entry) {
      entry = this.chain.cashAsset(token).then((info) => {
        if (!info) throw new Error(`${token} is not a cash asset in the repo contract`);
        return info.currency;
      });
      entry.catch(() => this.cache.delete(token));
      this.cache.set(token, entry);
    }
    return entry;
  }
}

/** Loads everything a notice or valuation needs about a repo. */
export async function repoContext(s: Services, repo: Repo): Promise<RepoContext> {
  let agreement = await store.getAgreement(s.db, repo.agreement_id);
  if (!agreement) {
    agreement = await s.chain.getAgreement(repo.agreement_id);
    await store.upsertAgreement(s.db, agreement);
  }
  const [document, cash, collateral, currency] = await Promise.all([
    store.getAgreementDocument(s.db, repo.agreement_id),
    s.assets.get(repo.cash_asset),
    s.assets.get(repo.collateral_asset),
    s.currencies.get(repo.cash_asset),
  ]);
  return { repo, agreement, document_location: document?.location ?? null, cash, collateral, currency };
}
