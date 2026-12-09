/** Positions: repos, live valuation, exposure per agreement, close-out statements. */
import { createHash } from "node:crypto";
import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import * as store from "../../db/store.js";
import {
  aggregateCloseOuts,
  closeOutStatement,
  netExposure,
  proFormaCloseOut,
  type PositionValuation,
} from "../../engine/valuation.js";
import { syncRepo } from "../../indexer/sync.js";
import { stellarAddress, repoStatuses } from "../params.js";
import { HttpError, type ApiDeps } from "../server.js";
import type { Services } from "../../services.js";

const id = z.object({ id: z.coerce.number().int().positive() });

async function decimals(s: Services, cash: string, collateral: string) {
  const [c, k] = await Promise.all([s.assets.get(cash), s.assets.get(collateral)]);
  return { cash: c.decimals, collateral: k.decimals };
}

export const repoRoutes =
  ({ services: s }: ApiDeps): FastifyPluginAsync =>
  async (app) => {
    async function describe(record: store.RepoRecord) {
      const { repo } = record;
      const [cash, collateral, currency] = await Promise.all([
        s.assets.get(repo.cash_asset),
        s.assets.get(repo.collateral_asset),
        s.currencies.get(repo.cash_asset),
      ]);
      return { ...record, cash_asset_info: cash, collateral_asset_info: collateral, currency };
    }

    app.get("/repos", async (req) => {
      const q = z
        .object({
          account: stellarAddress.optional(),
          status: repoStatuses.optional(),
          agreement_id: z.coerce.number().int().optional(),
        })
        .parse(req.query);
      const list = await store.listRepos(s.db, {
        account: q.account,
        status: q.status,
        agreement_id: q.agreement_id,
      });
      return { repos: await Promise.all(list.map(describe)) };
    });

    app.get("/repos/:id", async (req) => {
      const { id: repoId } = id.parse(req.params);
      const record = await store.getRepo(s.db, repoId);
      if (!record) throw new HttpError(404, "unknown repo");
      const confirmation = (await store.getConfirmation(s.db, repoId)) ?? null;
      return { ...(await describe(record)), confirmation };
    });

    /** Live valuation from the contract's own exposure view. */
    app.get("/repos/:id/exposure", async (req) => {
      const { id: repoId } = id.parse(req.params);
      const record = await store.getRepo(s.db, repoId);
      if (!record) throw new HttpError(404, "unknown repo");
      if (record.repo.status !== "Active") throw new HttpError(409, `repo is ${record.repo.status}, not Active`);
      const [exposure, default_reason] = await Promise.all([s.chain.exposure(repoId), s.chain.defaultReason(repoId)]);
      return { repo_id: repoId, exposure, default_reason, margin_call: record.margin_call };
    });

    /** Everything the contract emitted for this repo, oldest first: its audit trail. */
    app.get("/repos/:id/events", async (req) => {
      const { id: repoId } = id.parse(req.params);
      if (!(await store.getRepo(s.db, repoId))) throw new HttpError(404, "unknown repo");
      const r = await s.db.query(
        `select id, ledger, ledger_closed_at, tx_hash, name, data from chain_events
         where subject_id = $1 and name not like 'agreement\_%' order by id`,
        [repoId],
      );
      return { events: r.rows };
    });

    app.get("/repos/:id/valuations", async (req) => {
      const { id: repoId } = id.parse(req.params);
      return { valuations: await store.listValuations(s.db, repoId) };
    });

    /** Forces a refresh from chain, for use right after a transaction. */
    app.post("/repos/:id/sync", async (req) => {
      const { id: repoId } = id.parse(req.params);
      return describe(await syncRepo(s, repoId));
    });

    /**
     * Close-out statement. For a defaulted repo this is the on-chain record;
     * for an active repo it is a pro-forma of what declare_default would
     * settle at the current price.
     */
    app.get("/repos/:id/close-out", async (req) => {
      const { id: repoId } = id.parse(req.params);
      const record = await store.getRepo(s.db, repoId);
      if (!record) throw new HttpError(404, "unknown repo");
      const dec = await decimals(s, record.repo.cash_asset, record.repo.collateral_asset);
      if (record.close_out) return closeOutStatement(record.repo, record.close_out, dec);
      if (record.repo.status !== "Active") throw new HttpError(409, `repo is ${record.repo.status}; there is no close-out`);
      const check = await s.chain.priceCheck(record.repo.collateral_asset);
      if (check.error_code !== 0) throw new HttpError(409, `no usable price (adapter error ${check.error_code})`);
      const reason = await s.chain.defaultReason(repoId);
      return proFormaCloseOut(record.repo, check.price, dec, Math.floor(Date.now() / 1000), reason);
    });

    /**
     * Net exposure per agreement and currency (GMRA 4(c)): the sum of the
     * buyer-side exposures of each party across all of the agreement's
     * active repos.
     */
    app.get("/exposure", async (req) => {
      const q = z.object({ account: stellarAddress.optional(), agreement_id: z.coerce.number().int().optional() }).parse(req.query);
      const repos = await store.listRepos(s.db, { account: q.account, status: ["Active"], agreement_id: q.agreement_id });
      const unvalued: { repo_id: number; reason: string }[] = [];
      const positions: PositionValuation[] = [];
      await Promise.all(
        repos.map(async ({ repo }) => {
          try {
            positions.push({ repo, valuation: await s.chain.exposure(repo.id), currency: await s.currencies.get(repo.cash_asset) });
          } catch (err) {
            unvalued.push({ repo_id: repo.id, reason: err instanceof Error ? err.message : String(err) });
          }
        }),
      );
      const agreementIds = [...new Set(repos.map((r) => r.repo.agreement_id))];
      const net = [];
      for (const aid of agreementIds) {
        const agreement = await store.getAgreement(s.db, aid);
        if (agreement) net.push(...netExposure(agreement, positions));
      }
      positions.sort((a, b) => a.repo.id - b.repo.id);
      return { net, positions, unvalued };
    });

    /** Close-out balances across all defaulted repos, grouped by counterparty pair. */
    app.get("/close-outs", async () => {
      const defaulted = await store.listRepos(s.db, { status: ["Defaulted"] });
      const items = await Promise.all(
        defaulted
          .filter((r) => r.close_out)
          .map(async (r) => ({
            statement: closeOutStatement(r.repo, r.close_out!, await decimals(s, r.repo.cash_asset, r.repo.collateral_asset)),
            buyer: r.repo.buyer,
            seller: r.repo.seller,
            currency: await s.currencies.get(r.repo.cash_asset),
          })),
      );
      return { statements: items.map((i) => i.statement), by_pair: aggregateCloseOuts(items) };
    });

    /**
     * Stores the trade confirmation for a repo (the exact bytes whose SHA-256
     * the proposer put on chain as confirmation_hash).
     */
    app.post("/repos/:id/confirmation", async (req, reply) => {
      const { id: repoId } = id.parse(req.params);
      const record = await store.getRepo(s.db, repoId);
      if (!record) throw new HttpError(404, "unknown repo");
      if (!Buffer.isBuffer(req.body)) throw new HttpError(415, "send the confirmation as application/octet-stream");
      const hash = createHash("sha256").update(req.body).digest("hex");
      if (hash !== record.repo.confirmation_hash) {
        throw new HttpError(422, `confirmation SHA-256 ${hash} does not match the on-chain confirmation_hash ${record.repo.confirmation_hash}`);
      }
      await store.saveConfirmation(s.db, repoId, hash, req.body.toString("utf8"));
      return reply.status(201).send({ repo_id: repoId, confirmation_hash: hash, verified: true });
    });
  };
