/**
 * Database reads and writes. The chain is the source of truth; these tables
 * are snapshots and history that make the desk fast to query.
 */
import type { Queryable } from "./pool.js";
import type {
  CloseOut,
  Exposure,
  MarginCall,
  MasterAgreement,
  PendingSubstitution,
  Repo,
} from "../chain/types.js";
import { jsonSafe } from "../chain/decode.js";

// ----------------------------------------------------------------------
// Indexer state
// ----------------------------------------------------------------------

export async function getState<T>(q: Queryable, key: string): Promise<T | undefined> {
  const r = await q.query<{ value: T }>("select value from indexer_state where key = $1", [key]);
  return r.rows[0]?.value;
}

export async function setState(q: Queryable, key: string, value: unknown): Promise<void> {
  await q.query(
    `insert into indexer_state (key, value, updated_at) values ($1, $2, now())
     on conflict (key) do update set value = excluded.value, updated_at = now()`,
    [key, JSON.stringify(value)],
  );
}

// ----------------------------------------------------------------------
// Events
// ----------------------------------------------------------------------

export interface StoredEvent {
  id: string;
  ledger: number;
  ledger_closed_at: string;
  tx_hash: string;
  contract_id: string;
  name: string;
  subject_id: number | null;
  data: Record<string, unknown>;
}

/** Inserts an event; returns false if it was already stored. */
export async function insertEvent(q: Queryable, e: StoredEvent): Promise<boolean> {
  const r = await q.query(
    `insert into chain_events (id, ledger, ledger_closed_at, tx_hash, contract_id, name, subject_id, data)
     values ($1, $2, $3, $4, $5, $6, $7, $8) on conflict (id) do nothing`,
    [e.id, e.ledger, e.ledger_closed_at, e.tx_hash, e.contract_id, e.name, e.subject_id, JSON.stringify(e.data)],
  );
  return (r.rowCount ?? 0) > 0;
}

// ----------------------------------------------------------------------
// Agreements
// ----------------------------------------------------------------------

export async function upsertAgreement(q: Queryable, a: MasterAgreement): Promise<void> {
  await q.query(
    `insert into agreements (id, party_a, party_b, kind, status, document_hash, margin_deadline_secs,
       repurchase_grace_secs, proposed_at, signed_at, synced_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now())
     on conflict (id) do update set status = excluded.status, signed_at = excluded.signed_at, synced_at = now()`,
    [
      a.id,
      a.party_a,
      a.party_b,
      a.terms.kind,
      a.status,
      a.terms.document_hash,
      a.terms.margin_deadline_secs,
      a.terms.repurchase_grace_secs,
      a.proposed_at,
      a.signed_at,
    ],
  );
}

interface AgreementRow {
  id: string;
  party_a: string;
  party_b: string;
  kind: string;
  status: string;
  document_hash: string;
  margin_deadline_secs: string;
  repurchase_grace_secs: string;
  proposed_at: string;
  signed_at: string;
}

export function rowToAgreement(r: AgreementRow): MasterAgreement {
  return {
    id: Number(r.id),
    party_a: r.party_a,
    party_b: r.party_b,
    terms: {
      kind: r.kind as MasterAgreement["terms"]["kind"],
      document_hash: r.document_hash,
      margin_deadline_secs: Number(r.margin_deadline_secs),
      repurchase_grace_secs: Number(r.repurchase_grace_secs),
    },
    status: r.status as MasterAgreement["status"],
    proposed_at: Number(r.proposed_at),
    signed_at: Number(r.signed_at),
  };
}

export async function getAgreement(q: Queryable, id: number): Promise<MasterAgreement | undefined> {
  const r = await q.query<AgreementRow>("select * from agreements where id = $1", [id]);
  return r.rows[0] && rowToAgreement(r.rows[0]);
}

export async function listAgreements(q: Queryable, account?: string): Promise<MasterAgreement[]> {
  const r = account
    ? await q.query<AgreementRow>("select * from agreements where party_a = $1 or party_b = $1 order by id", [account])
    : await q.query<AgreementRow>("select * from agreements order by id");
  return r.rows.map(rowToAgreement);
}

export interface AgreementDocument {
  agreement_id: number;
  document_hash: string;
  location: string;
  media_type: string | null;
  size_bytes: number;
  filename: string | null;
  verified_via: "upload" | "url";
  verified_at: string;
}

export async function saveAgreementDocument(q: Queryable, doc: Omit<AgreementDocument, "verified_at">): Promise<void> {
  await q.query(
    `insert into agreement_documents (agreement_id, document_hash, location, media_type, size_bytes, filename, verified_via)
     values ($1, $2, $3, $4, $5, $6, $7)
     on conflict (agreement_id) do update set location = excluded.location, media_type = excluded.media_type,
       size_bytes = excluded.size_bytes, filename = excluded.filename, verified_via = excluded.verified_via,
       document_hash = excluded.document_hash, verified_at = now()`,
    [doc.agreement_id, doc.document_hash, doc.location, doc.media_type, doc.size_bytes, doc.filename, doc.verified_via],
  );
}

export async function getAgreementDocument(q: Queryable, agreementId: number): Promise<AgreementDocument | undefined> {
  const r = await q.query("select * from agreement_documents where agreement_id = $1", [agreementId]);
  const row = r.rows[0];
  if (!row) return undefined;
  return { ...row, agreement_id: Number(row.agreement_id), size_bytes: Number(row.size_bytes) };
}

// ----------------------------------------------------------------------
// Repos
// ----------------------------------------------------------------------

export interface RepoRecord {
  repo: Repo;
  margin_call: MarginCall | null;
  substitution: PendingSubstitution | null;
  close_out: CloseOut | null;
  synced_at: string;
}

export async function upsertRepo(
  q: Queryable,
  repo: Repo,
  extra: { margin_call: MarginCall | null; substitution: PendingSubstitution | null; close_out: CloseOut | null },
): Promise<void> {
  const cols = [
    repo.id,
    repo.agreement_id,
    repo.seller,
    repo.buyer,
    repo.proposer,
    repo.kind,
    repo.status,
    repo.cash_asset,
    repo.principal.toString(),
    repo.rate_bps,
    repo.day_count,
    repo.collateral_asset,
    repo.collateral_units.toString(),
    repo.cash_margin.toString(),
    repo.margin_method,
    repo.margin_bps,
    repo.min_transfer.toString(),
    repo.term_secs,
    repo.notice_secs,
    repo.max_rolls,
    repo.early_termination,
    repo.confirmation_hash,
    repo.expires_at,
    repo.created_at,
    repo.opened_at,
    repo.accrual_start,
    repo.maturity,
    repo.roll_count,
    repo.rolling_stopped,
    repo.closed_at,
    extra.margin_call && JSON.stringify(jsonSafe(extra.margin_call)),
    extra.substitution && JSON.stringify(jsonSafe(extra.substitution)),
    extra.close_out && JSON.stringify(jsonSafe(extra.close_out)),
  ];
  const names = [
    "id", "agreement_id", "seller", "buyer", "proposer", "kind", "status", "cash_asset", "principal", "rate_bps",
    "day_count", "collateral_asset", "collateral_units", "cash_margin", "margin_method", "margin_bps", "min_transfer",
    "term_secs", "notice_secs", "max_rolls", "early_termination", "confirmation_hash", "expires_at", "created_at",
    "opened_at", "accrual_start", "maturity", "roll_count", "rolling_stopped", "closed_at", "margin_call",
    "substitution", "close_out",
  ];
  const placeholders = names.map((_, i) => `$${i + 1}`).join(", ");
  const updates = names
    .filter((n) => n !== "id")
    .map((n) => `${n} = excluded.${n}`)
    .join(", ");
  await q.query(
    `insert into repos (${names.join(", ")}, synced_at) values (${placeholders}, now())
     on conflict (id) do update set ${updates}, synced_at = now()`,
    cols,
  );
}

type RepoRow = Record<string, unknown>;

const n = (v: unknown) => Number(v);
const b = (v: unknown) => BigInt(v as string);

export function rowToRepoRecord(r: RepoRow): RepoRecord {
  const call = r.margin_call as Record<string, unknown> | null;
  const sub = r.substitution as Record<string, unknown> | null;
  const co = r.close_out as Record<string, unknown> | null;
  return {
    repo: {
      id: n(r.id),
      agreement_id: n(r.agreement_id),
      seller: r.seller as string,
      buyer: r.buyer as string,
      proposer: r.proposer as string,
      kind: r.kind as Repo["kind"],
      status: r.status as Repo["status"],
      cash_asset: r.cash_asset as string,
      principal: b(r.principal),
      rate_bps: n(r.rate_bps),
      day_count: r.day_count as Repo["day_count"],
      collateral_asset: r.collateral_asset as string,
      collateral_units: b(r.collateral_units),
      cash_margin: b(r.cash_margin),
      margin_method: r.margin_method as Repo["margin_method"],
      margin_bps: n(r.margin_bps),
      min_transfer: b(r.min_transfer),
      term_secs: n(r.term_secs),
      notice_secs: n(r.notice_secs),
      max_rolls: n(r.max_rolls),
      early_termination: Boolean(r.early_termination),
      confirmation_hash: r.confirmation_hash as string,
      expires_at: n(r.expires_at),
      created_at: n(r.created_at),
      opened_at: n(r.opened_at),
      accrual_start: n(r.accrual_start),
      maturity: n(r.maturity),
      roll_count: n(r.roll_count),
      rolling_stopped: Boolean(r.rolling_stopped),
      closed_at: n(r.closed_at),
    },
    margin_call: call && {
      amount: b(call.amount),
      covered: b(call.covered),
      issued_at: n(call.issued_at),
      deadline: n(call.deadline),
      issued_by: call.issued_by as string,
    },
    substitution: sub && {
      new_asset: sub.new_asset as string,
      new_units: b(sub.new_units),
      new_margin_bps: n(sub.new_margin_bps),
      requested_at: n(sub.requested_at),
    },
    close_out: co && {
      reason: co.reason as CloseOut["reason"],
      declared_at: n(co.declared_at),
      repurchase_price: b(co.repurchase_price),
      price: b(co.price),
      cash_applied: b(co.cash_applied),
      cash_returned: b(co.cash_returned),
      units_to_buyer: b(co.units_to_buyer),
      units_to_seller: b(co.units_to_seller),
      shortfall: b(co.shortfall),
      seller_units_pending: b(co.seller_units_pending),
      seller_cash_pending: b(co.seller_cash_pending),
    },
    synced_at: String(r.synced_at),
  };
}

export async function getRepo(q: Queryable, id: number): Promise<RepoRecord | undefined> {
  const r = await q.query("select * from repos where id = $1", [id]);
  return r.rows[0] && rowToRepoRecord(r.rows[0]);
}

export interface RepoFilter {
  account?: string;
  status?: string[];
  agreement_id?: number;
}

export async function listRepos(q: Queryable, f: RepoFilter = {}): Promise<RepoRecord[]> {
  const where: string[] = [];
  const args: unknown[] = [];
  if (f.account) {
    args.push(f.account);
    where.push(`(seller = $${args.length} or buyer = $${args.length})`);
  }
  if (f.status?.length) {
    args.push(f.status);
    where.push(`status = any($${args.length})`);
  }
  if (f.agreement_id !== undefined) {
    args.push(f.agreement_id);
    where.push(`agreement_id = $${args.length}`);
  }
  const sql = `select * from repos ${where.length ? `where ${where.join(" and ")}` : ""} order by id desc`;
  return (await q.query(sql, args)).rows.map(rowToRepoRecord);
}

export async function saveConfirmation(q: Queryable, repoId: number, hash: string, body: string): Promise<void> {
  await q.query(
    `insert into repo_confirmations (repo_id, confirmation_hash, body) values ($1, $2, $3)
     on conflict (repo_id) do update set body = excluded.body, verified_at = now()`,
    [repoId, hash, body],
  );
}

export async function getConfirmation(q: Queryable, repoId: number) {
  const r = await q.query<{ confirmation_hash: string; body: string; verified_at: string }>(
    "select confirmation_hash, body, verified_at from repo_confirmations where repo_id = $1",
    [repoId],
  );
  return r.rows[0];
}

// ----------------------------------------------------------------------
// Valuations
// ----------------------------------------------------------------------

export async function insertValuation(q: Queryable, repoId: number, v: Exposure): Promise<void> {
  await q.query(
    `insert into valuations (repo_id, repurchase_price, price, price_timestamp, market_value, adjusted_value,
       cash_margin, exposure, units_to_cure) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      repoId,
      v.repurchase_price.toString(),
      v.price.toString(),
      v.price_timestamp,
      v.market_value.toString(),
      v.adjusted_value.toString(),
      v.cash_margin.toString(),
      v.exposure.toString(),
      v.units_to_cure.toString(),
    ],
  );
}

export async function listValuations(q: Queryable, repoId: number, limit = 200) {
  const r = await q.query(
    `select observed_at, repurchase_price, price, price_timestamp, market_value, adjusted_value, cash_margin,
       exposure, units_to_cure from valuations where repo_id = $1 order by observed_at desc limit $2`,
    [repoId, limit],
  );
  return r.rows.map((row) => ({ ...row, price_timestamp: Number(row.price_timestamp) }));
}

// ----------------------------------------------------------------------
// Outbox (domain events for webhooks)
// ----------------------------------------------------------------------

export async function enqueue(q: Queryable, type: string, accounts: string[], payload: unknown): Promise<string> {
  const r = await q.query<{ id: string }>(
    "insert into outbox (type, accounts, payload) values ($1, $2, $3) returning id",
    [type, accounts, JSON.stringify(jsonSafe(payload))],
  );
  return r.rows[0]!.id;
}

// ----------------------------------------------------------------------
// Keeper audit trail
// ----------------------------------------------------------------------

export async function recordKeeperAction(
  q: Queryable,
  a: { action: string; repo_id?: number; asset?: string; status: "succeeded" | "failed"; tx_hash?: string; detail?: unknown },
): Promise<void> {
  await q.query(
    "insert into keeper_actions (action, repo_id, asset, status, tx_hash, detail) values ($1, $2, $3, $4, $5, $6)",
    [a.action, a.repo_id ?? null, a.asset ?? null, a.status, a.tx_hash ?? null, a.detail === undefined ? null : JSON.stringify(jsonSafe(a.detail))],
  );
}

export async function lastKeeperAction(q: Queryable, action: string, key: { repo_id?: number; asset?: string }) {
  const r = await q.query<{ created_at: Date; status: string }>(
    `select created_at, status from keeper_actions
     where action = $1 and status = 'succeeded' and ($2::bigint is null or repo_id = $2) and ($3::text is null or asset = $3)
     order by created_at desc limit 1`,
    [action, key.repo_id ?? null, key.asset ?? null],
  );
  return r.rows[0];
}
