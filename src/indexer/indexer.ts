/**
 * Event indexer.
 *
 * Polls Soroban RPC `getEvents` for the repo contract, decodes each event
 * with the contract's own spec, stores it, refreshes the snapshot of the repo
 * or agreement it touched, issues notices, and queues a webhook event.
 *
 * Progress is a cursor in `indexer_state`, saved after each page, so a
 * restart resumes where it stopped. Events are stored by RPC id, so a page
 * replayed after a crash is harmless.
 */
import type { rpc } from "@stellar/stellar-sdk";
import { jsonSafe } from "../chain/decode.js";
import { transaction } from "../db/pool.js";
import * as store from "../db/store.js";
import * as n from "../notices/builders.js";
import { issueNotice } from "../notices/notices.js";
import { repoContext, type Services } from "../services.js";
import { reconcile, syncAgreement, syncRepo } from "./sync.js";
import { PollLoop } from "../loop.js";

const CURSOR_KEY = "events_cursor";
const PAGE_LIMIT = 200;
/** Agreement events carry an agreement id; repo events carry a repo id. */
const AGREEMENT_EVENTS = new Set(["agreement_proposed", "agreement_signed", "agreement_terminated"]);

export interface DecodedEvent {
  id: string;
  ledger: number;
  ledger_closed_at: string;
  tx_hash: string;
  contract_id: string;
  name: string;
  subject_id: number | null;
  data: Record<string, unknown>;
}

/** Ledger sequence encoded in an RPC cursor (a TOID: ledger << 32 | ...). */
export function cursorLedger(cursor: string): number {
  const toid = cursor.split("-")[0];
  if (!toid) return 0;
  return Number(BigInt(toid) >> 32n);
}

/** Decodes an RPC event with the repo contract's spec. */
export function decodeEvent(s: Pick<Services, "chain">, e: rpc.Api.EventResponse): DecodedEvent | null {
  const parsed = s.chain.repoSpec.parseEvent(e.topic, e.value);
  if (!parsed) return null;
  const data = jsonSafe(parsed.data) as Record<string, unknown>;
  const id = data.id;
  return {
    id: e.id,
    ledger: e.ledger,
    ledger_closed_at: e.ledgerClosedAt,
    tx_hash: e.txHash,
    contract_id: s.chain.options.repoContract,
    // The spec names events in PascalCase (RepoOpened); on the wire, and in
    // this backend, they are snake_case (repo_opened).
    name: parsed.name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase(),
    subject_id: typeof id === "string" || typeof id === "number" ? Number(id) : null,
    data,
  };
}

export class Indexer {
  private loop: PollLoop | undefined;
  private running = false;
  private lastReconcile = 0;
  lastRun: { at: string; events: number; ledger: number } | undefined;
  lastError: string | undefined;

  constructor(private readonly s: Services) {}

  start(): void {
    this.loop ??= new PollLoop(() => this.tick(), this.s.config.ROLLBOOK_INDEXER_INTERVAL_SECS * 1000);
    this.loop.start();
  }

  /** Stops polling; resolves when the pass in progress has finished. */
  async stop(): Promise<void> {
    await this.loop?.stop();
  }

  /** One polling pass: drain every page up to the latest ledger. */
  async tick(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    let total = 0;
    try {
      // Re-read all live state every ten minutes, and at startup.
      if (Date.now() - this.lastReconcile > 10 * 60_000) {
        const r = await reconcile(this.s);
        this.lastReconcile = Date.now();
        this.s.log.debug(r, "reconciled contract state");
      }
      for (let page = 0; page < 50; page++) {
        const { events, cursor, latestLedger } = await this.fetchPage();
        total += await this.process(events);
        await store.setState(this.s.db, CURSOR_KEY, cursor);
        this.lastRun = { at: new Date().toISOString(), events: total, ledger: cursorLedger(cursor) };
        if (events.length < PAGE_LIMIT && cursorLedger(cursor) >= latestLedger) break;
      }
      this.lastError = undefined;
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.s.log.error({ err }, "indexer pass failed");
    } finally {
      this.running = false;
    }
    return total;
  }

  private async fetchPage(): Promise<rpc.Api.GetEventsResponse> {
    const filters: rpc.Api.EventFilter[] = [{ type: "contract", contractIds: [this.s.chain.options.repoContract] }];
    const cursor = await store.getState<string>(this.s.db, CURSOR_KEY);
    if (cursor) {
      try {
        return await this.s.chain.server.getEvents({ cursor, filters, limit: PAGE_LIMIT });
      } catch (err) {
        // The cursor fell out of the RPC's retention window (the backend was
        // down for days). Restart from the oldest ledger kept; reconcile()
        // has already refreshed every live repo from contract state.
        this.s.log.warn({ err }, "event cursor rejected; restarting from the oldest retained ledger");
      }
    }
    const health = await this.s.chain.server.getHealth();
    const startLedger = Math.max(this.s.config.ROLLBOOK_START_LEDGER, health.oldestLedger);
    return this.s.chain.server.getEvents({ startLedger, filters, limit: PAGE_LIMIT });
  }

  /** Stores events, refreshes what they touched, issues notices and webhooks. */
  async process(events: rpc.Api.EventResponse[]): Promise<number> {
    let stored = 0;
    for (const raw of events) {
      const event = decodeEvent(this.s, raw);
      if (!event) {
        this.s.log.warn({ id: raw.id }, "event does not match the contract spec; skipped");
        continue;
      }
      // Refresh state from the chain first (network calls), then write the
      // event and its consequences in one transaction.
      const isAgreement = AGREEMENT_EVENTS.has(event.name);
      if (event.subject_id !== null) {
        if (isAgreement) await syncAgreement(this.s, event.subject_id);
        else await syncRepo(this.s, event.subject_id);
      }
      const inserted = await transaction(this.s.db, async (tx) => {
        if (!(await store.insertEvent(tx, event))) return false;
        const accounts = await this.accountsFor(event, isAgreement);
        await store.enqueue(tx, `chain.${event.name}`, accounts, {
          event_id: event.id,
          name: event.name,
          ledger: event.ledger,
          ledger_closed_at: event.ledger_closed_at,
          tx_hash: event.tx_hash,
          subject_id: event.subject_id,
          data: event.data,
        });
        return true;
      });
      if (inserted) {
        stored++;
        await this.notify(event, isAgreement).catch((err) =>
          this.s.log.error({ err, event: event.id }, "could not issue notice for event"),
        );
      }
    }
    return stored;
  }

  private async accountsFor(event: DecodedEvent, isAgreement: boolean): Promise<string[]> {
    if (event.subject_id === null) {
      return typeof event.data.account === "string" ? [event.data.account] : [];
    }
    if (isAgreement) {
      const a = await store.getAgreement(this.s.db, event.subject_id);
      return a ? [a.party_a, a.party_b] : [];
    }
    const r = await store.getRepo(this.s.db, event.subject_id);
    return r ? [r.repo.seller, r.repo.buyer] : [];
  }

  /**
   * Issues the notice an event calls for, if any. Notices that ask a party
   * to act (sign, accept, meet a call, consent) are skipped when the action
   * has already happened by the time the event is indexed, for example when
   * the backend catches up on old events.
   */
  private async notify(event: DecodedEvent, isAgreement: boolean): Promise<void> {
    if (event.subject_id === null) return;
    if (isAgreement) {
      if (event.name === "agreement_proposed") {
        const a = await store.getAgreement(this.s.db, event.subject_id);
        if (a?.status === "Proposed") await issueNotice(this.s.db, n.agreementProposedNotice(a, event.tx_hash));
      }
      return;
    }
    const record = await store.getRepo(this.s.db, event.subject_id);
    if (!record) return;
    const ctx = await repoContext(this.s, record.repo);
    const at = Math.floor(Date.parse(event.ledger_closed_at) / 1000);
    const d = event.data;

    switch (event.name) {
      case "repo_proposed":
        if (record.repo.status === "Proposed") await issueNotice(this.s.db, n.repoProposedNotice(ctx, event.tx_hash));
        break;
      case "margin_call_issued": {
        // The outstanding call is the one this event opened if their issue
        // times match (both are the ledger close time).
        const call = record.margin_call;
        if (!call || call.issued_at !== at) break;
        const valuation = await this.s.chain.exposure(record.repo.id).catch(() => null);
        await issueNotice(this.s.db, n.marginCallNotice(ctx, call, valuation, event.tx_hash));
        break;
      }
      case "margin_call_met":
        await issueNotice(this.s.db, n.marginCallMetNotice(ctx, event.tx_hash, event.id));
        break;
      case "termination_demanded":
        if (record.repo.status === "Active") {
          await issueNotice(
            this.s.db,
            n.terminationDemandedNotice(ctx, String(d.by), Number(d.termination_date), event.tx_hash),
          );
        }
        break;
      case "substitution_requested": {
        const sub = record.substitution;
        if (!sub || sub.requested_at !== at) break;
        const newAsset = await this.s.assets.get(sub.new_asset);
        await issueNotice(this.s.db, n.substitutionRequestedNotice(ctx, sub, newAsset, event.tx_hash));
        break;
      }
      case "default_closed_out":
        if (record.close_out) await issueNotice(this.s.db, n.closedOutNotice(ctx, record.close_out, event.tx_hash));
        break;
    }
  }
}
