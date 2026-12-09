/** Network info, assets and prices, counterparties, events and keeper status. */
import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { PRICE_ERRORS } from "../../chain/types.js";
import { HttpError, type ApiDeps } from "../server.js";
import { stellarAddress } from "../params.js";

const account = stellarAddress;

export const coreRoutes =
  ({ services: s, keeper, indexer }: ApiDeps): FastifyPluginAsync =>
  async (app) => {
    app.get("/network", async () => {
      const onChain = await s.chain.config();
      return {
        rpc_url: s.config.ROLLBOOK_RPC_URL,
        network_passphrase: s.config.ROLLBOOK_NETWORK_PASSPHRASE,
        repo_contract: s.config.ROLLBOOK_REPO_CONTRACT,
        price_adapter: s.config.ROLLBOOK_PRICE_ADAPTER,
        contract_config: onChain,
        contract_versions: s.contractVersions ?? null,
        indexer: indexer ? { last_run: indexer.lastRun ?? null, last_error: indexer.lastError ?? null } : null,
        keeper: keeper?.status ?? null,
      };
    });

    /**
     * Every token the repo contract has configured as cash or collateral,
     * with its metadata, contract settings and live price check.
     */
    app.get("/assets", async () => {
      const r = await s.db.query<{ name: string; token: string }>(
        `select distinct on (name, data->>'token') name, data->>'token' as token from chain_events
         where name in ('cash_asset_updated', 'collateral_asset_updated') order by name, data->>'token', ledger desc`,
      );
      const tokens = new Map<string, { cash: boolean; collateral: boolean }>();
      for (const row of r.rows) {
        const t = tokens.get(row.token) ?? { cash: false, collateral: false };
        if (row.name === "cash_asset_updated") t.cash = true;
        else t.collateral = true;
        tokens.set(row.token, t);
      }
      const assets = await Promise.all(
        [...tokens.entries()].map(async ([token, roles]) => {
          const [info, cash, collateral] = await Promise.all([
            s.assets.get(token),
            roles.cash ? s.chain.cashAsset(token) : null,
            roles.collateral ? s.chain.collateralAsset(token) : null,
          ]);
          let price = null;
          if (collateral) {
            const [check, priceConfig] = await Promise.all([s.chain.priceCheck(token), s.chain.assetPriceConfig(token)]);
            price = {
              config: priceConfig,
              check,
              usable: check.error_code === 0,
              error: check.error_code === 0 ? null : (PRICE_ERRORS[check.error_code] ?? `code ${check.error_code}`),
            };
          }
          return { ...info, cash, collateral, price };
        }),
      );
      return { assets };
    });

    app.get("/counterparties/:account", async (req) => {
      const { account: acct } = z.object({ account }).parse(req.params);
      const record = await s.chain.counterparty(acct);
      if (!record) throw new HttpError(404, "not a registered counterparty");
      return { account: acct, ...record };
    });

    app.get("/events", async (req) => {
      const q = z
        .object({
          limit: z.coerce.number().int().min(1).max(500).default(100),
          name: z.string().optional(),
          before: z.string().optional(),
        })
        .parse(req.query);
      const args: unknown[] = [];
      const where: string[] = [];
      if (q.name) {
        args.push(q.name);
        where.push(`name = $${args.length}`);
      }
      if (q.before) {
        args.push(q.before);
        where.push(`id < $${args.length}`);
      }
      args.push(q.limit);
      const r = await s.db.query(
        `select id, ledger, ledger_closed_at, tx_hash, name, subject_id, data from chain_events
         ${where.length ? `where ${where.join(" and ")}` : ""} order by id desc limit $${args.length}`,
        args,
      );
      return { events: r.rows.map((e) => ({ ...e, subject_id: e.subject_id === null ? null : Number(e.subject_id) })) };
    });

    /**
     * Keeper status and its action log, newest first. Filter with `repo_id`,
     * `action` (for example `roll`) and `status` (`succeeded` or `failed`),
     * for instance `?status=failed` to see what has been going wrong.
     */
    app.get("/keeper", async (req) => {
      const q = z
        .object({
          repo_id: z.coerce.number().int().positive().optional(),
          action: z.string().max(60).optional(),
          status: z.enum(["succeeded", "failed"]).optional(),
          limit: z.coerce.number().int().min(1).max(500).default(100),
        })
        .parse(req.query);
      const where: string[] = [];
      const args: unknown[] = [];
      for (const column of ["repo_id", "action", "status"] as const) {
        if (q[column] !== undefined) {
          args.push(q[column]);
          where.push(`${column} = $${args.length}`);
        }
      }
      args.push(q.limit);
      const r = await s.db.query(
        `select id, action, repo_id, asset, status, tx_hash, detail, created_at from keeper_actions
         ${where.length ? `where ${where.join(" and ")}` : ""} order by id desc limit $${args.length}`,
        args,
      );
      return {
        status: keeper?.status ?? null,
        actions: r.rows.map((a) => ({ ...a, id: Number(a.id), repo_id: a.repo_id === null ? null : Number(a.repo_id) })),
      };
    });
  };
