/**
 * Notices to the parties of a repo.
 *
 * The master agreements work by notice: a margin call under GMRA 2011
 * paragraph 4(a) (or MRA paragraph 4(a)) is a notice from the party with the
 * exposure; an Event of Default is acted on by notice under GMRA paragraph 10
 * (MRA paragraph 11). The contract records the on-chain facts; this module
 * turns them into notices with the context a back office needs, stores them
 * with a SHA-256 of their canonical JSON, and hands them to the webhook
 * outbox for delivery.
 */
import { createHash } from "node:crypto";
import type { Queryable } from "../db/pool.js";
import { enqueue } from "../db/store.js";
import { jsonSafe } from "../chain/decode.js";
import type { AgreementKind } from "../chain/types.js";

export type NoticeKind =
  | "agreement_proposed"
  | "repo_proposed"
  | "margin_call"
  | "margin_call_met"
  | "margin_call_overdue"
  | "repurchase_date_approaching"
  | "repurchase_overdue"
  | "termination_demanded"
  | "substitution_requested"
  | "default_closed_out";

export interface Notice {
  kind: NoticeKind;
  repo_id: number | null;
  agreement_id: number | null;
  recipients: string[];
  /** Unique per real-world occurrence, so a notice is never sent twice. */
  dedupe_key: string;
  title: string;
  /** Plain-text lines, rendered into the notice body. */
  lines: string[];
  /** Structured facts for machines. */
  facts: Record<string, unknown>;
}

/** Which clause of the master agreement a notice relates to. */
export function clause(kind: AgreementKind, topic: "margin" | "default" | "substitution" | "termination"): string {
  const gmra = {
    margin: "GMRA 2011 paragraph 4(a) (Margin Maintenance)",
    default: "GMRA 2011 paragraph 10 (Events of Default)",
    substitution: "GMRA 2011 paragraph 8 (Substitution)",
    termination: "GMRA 2011 paragraph 3 (Initiation; Confirmation; Termination)",
  };
  const mra = {
    margin: "MRA (1996) paragraph 4(a) (Margin Maintenance)",
    default: "MRA (1996) paragraph 11 (Events of Default)",
    substitution: "MRA (1996) paragraph 9 (Substitution)",
    termination: "MRA (1996) paragraph 3 (Initiation; Confirmation; Termination)",
  };
  return (kind === "Gmra2011" ? gmra : mra)[topic];
}

/** Canonical JSON: keys sorted at every level, so the hash is reproducible. */
export function canonicalJson(value: unknown): string {
  const sort = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sort);
    if (v && typeof v === "object") {
      return Object.fromEntries(
        Object.keys(v as Record<string, unknown>)
          .sort()
          .map((k) => [k, sort((v as Record<string, unknown>)[k])]),
      );
    }
    return v;
  };
  return JSON.stringify(sort(jsonSafe(value)));
}

export function renderNotice(n: Notice, issuedAt: Date): { payload: Record<string, unknown>; body: string; sha256: string } {
  // Amounts are bigint; store and hash them as decimal strings.
  const payload = jsonSafe({
    kind: n.kind,
    title: n.title,
    issued_at: issuedAt.toISOString(),
    repo_id: n.repo_id,
    agreement_id: n.agreement_id,
    recipients: n.recipients,
    facts: n.facts,
  }) as Record<string, unknown>;
  const sha256 = createHash("sha256").update(canonicalJson(payload)).digest("hex");
  const body = [
    n.title,
    "",
    ...n.lines,
    "",
    `Issued ${issuedAt.toISOString()} by the Rollbook backend from on-chain state.`,
    `Notice SHA-256: ${sha256}`,
  ].join("\n");
  return { payload, body, sha256 };
}

/**
 * Stores a notice and queues it for webhook delivery. Returns the notice id,
 * or null if this occurrence was already noticed.
 */
export async function issueNotice(q: Queryable, n: Notice, now = new Date()): Promise<string | null> {
  const { payload, body, sha256 } = renderNotice(n, now);
  const r = await q.query<{ id: string }>(
    `insert into notices (kind, repo_id, agreement_id, recipients, payload, body_text, sha256, dedupe_key, created_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     on conflict (dedupe_key) do nothing returning id`,
    [n.kind, n.repo_id, n.agreement_id, n.recipients, JSON.stringify(payload), body, sha256, n.dedupe_key, now],
  );
  const id = r.rows[0]?.id;
  if (!id) return null;
  await enqueue(q, `notice.${n.kind}`, n.recipients, { notice_id: id, ...payload, body_text: body, sha256 });
  return id;
}

export interface NoticeFilter {
  account?: string;
  repo_id?: number;
  /** Only these kinds, for example `margin_call`. */
  kinds?: string[];
  /** Only notices issued at or after this time. */
  since?: Date;
  /** Only notices issued before this time. */
  until?: Date;
  limit?: number;
}

export async function listNotices(q: Queryable, filter: NoticeFilter) {
  const where: string[] = [];
  const args: unknown[] = [];
  if (filter.account) {
    args.push(filter.account);
    where.push(`$${args.length} = any(recipients)`);
  }
  if (filter.repo_id !== undefined) {
    args.push(filter.repo_id);
    where.push(`repo_id = $${args.length}`);
  }
  if (filter.kinds?.length) {
    args.push(filter.kinds);
    where.push(`kind = any($${args.length})`);
  }
  if (filter.since) {
    args.push(filter.since);
    where.push(`created_at >= $${args.length}`);
  }
  if (filter.until) {
    args.push(filter.until);
    where.push(`created_at < $${args.length}`);
  }
  args.push(filter.limit ?? 100);
  const r = await q.query(
    `select id, kind, repo_id, agreement_id, recipients, payload, body_text, sha256, created_at from notices
     ${where.length ? `where ${where.join(" and ")}` : ""} order by created_at desc limit $${args.length}`,
    args,
  );
  return r.rows.map((row) => ({ ...row, repo_id: row.repo_id === null ? null : Number(row.repo_id), agreement_id: row.agreement_id === null ? null : Number(row.agreement_id) }));
}

export async function getNotice(q: Queryable, id: string) {
  const r = await q.query(
    "select id, kind, repo_id, agreement_id, recipients, payload, body_text, sha256, created_at from notices where id = $1",
    [id],
  );
  return r.rows[0];
}
