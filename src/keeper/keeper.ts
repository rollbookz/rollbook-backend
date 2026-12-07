/**
 * Keeper: the scheduler that keeps open repos running.
 *
 * On every pass, for each active repo it
 *   1. rolls a rolling repo whose term has ended (`roll`),
 *   2. values the repo with the contract's own `exposure` view and checks the
 *      backend engine reproduces the same figures,
 *   3. opens a margin call when the exposure exceeds the minimum transfer
 *      amount (`issue_margin_call`), or clears one whose deficit has gone
 *      (`refresh_margin_call`),
 *   4. issues notices for overdue margin calls, missed repurchases and
 *      approaching repurchase dates,
 *   5. extends the repo's storage TTL once a day (`extend_ttl`).
 *
 * It signs as the keeper account configured in the repo contract. Without
 * ROLLBOOK_KEEPER_SECRET it only watches: valuations and notices, no
 * transactions. Optionally (testnet only) it re-publishes the fixed test NAV.
 */
import type { ChainWriter } from "../chain/client.js";
import { ContractError } from "../chain/client.js";
import type { Exposure, Repo } from "../chain/types.js";
import * as store from "../db/store.js";
import { finalRepurchaseDate, marginAction, rollDue, valueRepo } from "../engine/valuation.js";
import { syncRepo } from "../indexer/sync.js";
import * as n from "../notices/builders.js";
import { issueNotice } from "../notices/notices.js";
import { repoContext, type Services } from "../services.js";
import { PollLoop } from "../loop.js";

/** The fixed test NAV: 1.00 in 18 decimals. Only for the labelled test assets. */
export const TEST_NAV_VALUE = 10n ** 18n;
/** Ledger time trails the wall clock by a few seconds. */
const CLOCK_MARGIN_SECS = 15;
/** Store a valuation for a repo at most this often. */
const VALUATION_EVERY_MS = 5 * 60_000;

export interface KeeperStatus {
  mode: "active" | "watch-only";
  keeper_account: string | null;
  last_run_at: string | null;
  last_error: string | null;
  engine_mismatches: { repo_id: number; field: string; chain: string; engine: string; at: string }[];
}

export class Keeper {
  private writer: ChainWriter | undefined;
  private navWriter: ChainWriter | undefined;
  private loop: PollLoop | undefined;
  private running = false;
  private lastValuationAt = new Map<number, number>();
  readonly status: KeeperStatus = {
    mode: "watch-only",
    keeper_account: null,
    last_run_at: null,
    last_error: null,
    engine_mismatches: [],
  };

  constructor(private readonly s: Services) {}

  /** Prepares the signers. Call once before start(). */
  async init(): Promise<void> {
    const { config, chain, log } = this.s;
    if (config.ROLLBOOK_KEEPER_SECRET) {
      const writer = await chain.writer(config.ROLLBOOK_KEEPER_SECRET);
      const onChain = await chain.config();
      if (onChain.keeper !== writer.account) {
        log.error(
          { configured: writer.account, contract: onChain.keeper },
          "ROLLBOOK_KEEPER_SECRET is not the keeper set in the repo contract; running watch-only",
        );
      } else {
        this.writer = writer;
        this.status.mode = "active";
        this.status.keeper_account = writer.account;
      }
    }
    if (config.ROLLBOOK_PUBLISH_TEST_NAV && config.ROLLBOOK_NAV_PUBLISHER_SECRET) {
      this.navWriter = await chain.writer(config.ROLLBOOK_NAV_PUBLISHER_SECRET);
      log.warn({ assets: config.ROLLBOOK_TEST_NAV_ASSETS }, "TEST ONLY: re-publishing a fixed 1.00 NAV for test assets");
    }
  }

  start(): void {
    this.loop ??= new PollLoop(() => this.tick(), this.s.config.ROLLBOOK_KEEPER_INTERVAL_SECS * 1000);
    this.loop.start();
  }

  /** Stops polling; resolves when the pass in progress has finished. */
  async stop(): Promise<void> {
    await this.loop?.stop();
  }

  async tick(now = Math.floor(Date.now() / 1000) - CLOCK_MARGIN_SECS): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      if (this.navWriter) await this.publishTestNavs(now);
      const active = await store.listRepos(this.s.db, { status: ["Active"] });
      for (const record of active) {
        try {
          await this.service(record.repo, now);
        } catch (err) {
          this.s.log.error({ err, repo: record.repo.id }, "keeper could not service repo");
        }
      }
      this.status.last_run_at = new Date().toISOString();
      this.status.last_error = null;
    } catch (err) {
      this.status.last_error = err instanceof Error ? err.message : String(err);
      this.s.log.error({ err }, "keeper pass failed");
    } finally {
      this.running = false;
    }
  }

  private async service(initial: Repo, now: number): Promise<void> {
    let repo = initial;

    // 1. Roll.
    if (this.writer && rollDue(repo, now)) {
      const ok = await this.act("roll", repo.id, () => this.writer!.roll(repo.id));
      if (ok) repo = (await syncRepo(this.s, repo.id)).repo;
    }
    if (repo.status !== "Active") return;

    // 2. Value, with the contract's own view.
    let valuation: Exposure | null = null;
    try {
      valuation = await this.s.chain.exposure(repo.id);
    } catch (err) {
      // No usable price (stale feed, frozen asset...): nothing can be valued
      // or called until the price adapter recovers.
      this.s.log.warn({ repo: repo.id, err: err instanceof Error ? err.message : err }, "repo cannot be valued now");
    }
    if (valuation) {
      await this.recordValuation(repo, valuation);
    }

    // 3. Margin.
    const record = await syncRepo(this.s, repo.id);
    repo = record.repo;
    if (this.writer && valuation) {
      const action = marginAction(repo, valuation, record.margin_call);
      if (action === "issue_call") {
        await this.act("issue_margin_call", repo.id, () => this.writer!.issueMarginCall(repo.id));
      } else if (action === "refresh_call") {
        await this.act("refresh_margin_call", repo.id, () => this.writer!.refreshMarginCall(repo.id));
      }
    }

    // 4. Notices that depend on time passing.
    await this.timeNotices(repo, valuation, now);

    // 5. Storage TTL.
    if (this.writer) {
      const last = await store.lastKeeperAction(this.s.db, "extend_ttl", { repo_id: repo.id });
      const due = !last || Date.now() - last.created_at.getTime() > this.s.config.ROLLBOOK_TTL_EXTEND_SECS * 1000;
      if (due) await this.act("extend_ttl", repo.id, () => this.writer!.extendTtl(repo.id));
    }
  }

  private async recordValuation(repo: Repo, valuation: Exposure): Promise<void> {
    const last = this.lastValuationAt.get(repo.id) ?? 0;
    if (Date.now() - last >= VALUATION_EVERY_MS) {
      await store.insertValuation(this.s.db, repo.id, valuation);
      this.lastValuationAt.set(repo.id, Date.now());
    }
    // Cross-check: the engine, given the contract's price, must reproduce the
    // contract's market value and haircut-adjusted value exactly. (Repurchase
    // price depends on the simulation's ledger time, so it is not compared.)
    const [cash, collateral] = await Promise.all([this.s.assets.get(repo.cash_asset), this.s.assets.get(repo.collateral_asset)]);
    const engine = valueRepo(repo, valuation.price, valuation.price_timestamp, { cash: cash.decimals, collateral: collateral.decimals }, repo.accrual_start);
    for (const field of ["market_value", "adjusted_value"] as const) {
      if (engine[field] !== valuation[field]) {
        const mismatch = { repo_id: repo.id, field, chain: valuation[field].toString(), engine: engine[field].toString(), at: new Date().toISOString() };
        this.status.engine_mismatches = [mismatch, ...this.status.engine_mismatches].slice(0, 20);
        this.s.log.error(mismatch, "engine valuation differs from the contract");
      }
    }
  }

  private async timeNotices(repo: Repo, valuation: Exposure | null, now: number): Promise<void> {
    const reason = await this.s.chain.defaultReason(repo.id).catch(() => "None" as const);
    const record = await store.getRepo(this.s.db, repo.id);
    const ctx = await repoContext(this.s, repo);
    if (reason === "MarginFailure" && record?.margin_call) {
      await issueNotice(this.s.db, n.marginCallOverdueNotice(ctx, record.margin_call, valuation));
    }
    if (reason === "RepurchaseFailure") {
      const price = valuation?.repurchase_price ?? (await this.s.chain.repurchasePrice(repo.id));
      await issueNotice(this.s.db, n.repurchaseOverdueNotice(ctx, price));
    }
    const finalDate = finalRepurchaseDate(repo);
    const window = this.s.config.ROLLBOOK_MATURITY_NOTICE_SECS;
    if (finalDate !== null && window > 0 && finalDate - now <= window && now < finalDate) {
      const price = valuation?.repurchase_price ?? (await this.s.chain.repurchasePrice(repo.id));
      await issueNotice(this.s.db, n.repurchaseApproachingNotice(ctx, price, now));
    }
  }

  /** Re-publishes the fixed TEST NAV before it goes stale. Testnet only. */
  private async publishTestNavs(now: number): Promise<void> {
    for (const asset of this.s.config.ROLLBOOK_TEST_NAV_ASSETS) {
      const nav = await this.s.chain.nav(asset);
      if (nav && now - nav.as_of < this.s.config.ROLLBOOK_TEST_NAV_REPUBLISH_SECS) continue;
      await this.act("publish_test_nav", undefined, () => this.navWriter!.publishNav(asset, TEST_NAV_VALUE, now), asset);
    }
  }

  /** Runs one on-chain action and records the outcome. */
  private async act(
    action: string,
    repoId: number | undefined,
    fn: () => Promise<{ hash: string; ledger: number | undefined; result: unknown }>,
    asset?: string,
  ): Promise<boolean> {
    try {
      const sent = await fn();
      await store.recordKeeperAction(this.s.db, {
        action,
        repo_id: repoId,
        asset,
        status: "succeeded",
        tx_hash: sent.hash,
        detail: { ledger: sent.ledger, result: sent.result ?? null },
      });
      this.s.log.info({ action, repo: repoId, asset, tx: sent.hash }, "keeper action succeeded");
      return true;
    } catch (err) {
      const detail =
        err instanceof ContractError
          ? { error: err.errorName, code: err.code }
          : { error: err instanceof Error ? err.message : String(err) };
      await store.recordKeeperAction(this.s.db, { action, repo_id: repoId, asset, status: "failed", detail });
      this.s.log.warn({ action, repo: repoId, asset, ...detail }, "keeper action failed");
      return false;
    }
  }
}
