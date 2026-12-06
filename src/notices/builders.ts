/**
 * Builds the notice for each on-chain occurrence. Every figure comes from
 * contract state or the contract's own events.
 */
import type { AssetInfo } from "../assets.js";
import { formatPrice, formatUnits } from "../assets.js";
import type { CloseOut, Exposure, MarginCall, MasterAgreement, PendingSubstitution, Repo } from "../chain/types.js";
import { clause, type Notice } from "./notices.js";

export interface RepoContext {
  repo: Repo;
  agreement: MasterAgreement;
  /** Where the executed agreement lives, if registered. */
  document_location: string | null;
  cash: AssetInfo;
  collateral: AssetInfo;
  currency: string;
}

const iso = (unix: number) => new Date(unix * 1000).toISOString();

function header(c: RepoContext): string[] {
  const kind = c.agreement.terms.kind === "Gmra2011" ? "GMRA 2011" : "SIFMA MRA (1996)";
  return [
    `Repo #${c.repo.id} (${c.repo.kind}) under master agreement #${c.agreement.id} (${kind}).`,
    `Seller: ${c.repo.seller}`,
    `Buyer:  ${c.repo.buyer}`,
    `Agreement document SHA-256: ${c.agreement.terms.document_hash}${c.document_location ? ` (${c.document_location})` : ""}`,
  ];
}

function cash(c: RepoContext, amount: bigint): string {
  return `${formatUnits(amount, c.cash.decimals)} ${c.cash.symbol}`;
}

function units(c: RepoContext, amount: bigint, asset = c.collateral): string {
  return `${formatUnits(amount, asset.decimals)} ${asset.symbol}`;
}

function baseFacts(c: RepoContext) {
  return {
    repo_id: c.repo.id,
    agreement_id: c.agreement.id,
    agreement_kind: c.agreement.terms.kind,
    agreement_document_hash: c.agreement.terms.document_hash,
    agreement_document_location: c.document_location,
    seller: c.repo.seller,
    buyer: c.repo.buyer,
    currency: c.currency,
    cash_asset: c.cash,
    collateral_asset: c.collateral,
  };
}

export function marginCallNotice(c: RepoContext, call: MarginCall, valuation: Exposure | null, txHash: string): Notice {
  const lines = [
    ...header(c),
    "",
    `The buyer has a margin deficit on this repo and the seller is called for margin under ${clause(c.agreement.terms.kind, "margin")}.`,
    `Amount called: ${cash(c, call.amount)}`,
    `Deliver by:    ${iso(call.deadline)} (on-chain deadline ${call.deadline})`,
    `Issued by:     ${call.issued_by}`,
  ];
  if (valuation) {
    lines.push(
      "",
      `Valuation at notice: repurchase price ${cash(c, valuation.repurchase_price)}, collateral ${units(c, c.repo.collateral_units)}`,
      `at ${formatPrice(valuation.price)} ${c.currency} = ${cash(c, valuation.market_value)}; after margin ${cash(c, valuation.adjusted_value)}; cash margin held ${cash(c, valuation.cash_margin)}.`,
      `To cure with collateral: post at least ${units(c, valuation.units_to_cure)} (post_margin), or post ${cash(c, valuation.exposure > 0n ? valuation.exposure : 0n)} cash (post_cash_margin).`,
    );
  }
  lines.push(
    "",
    "If the call is not met by the deadline and the deficit remains, the buyer may declare an Event of Default",
    `and close out against the collateral (${clause(c.agreement.terms.kind, "default")}).`,
    `Transaction: ${txHash}`,
  );
  return {
    kind: "margin_call",
    repo_id: c.repo.id,
    agreement_id: c.agreement.id,
    recipients: [c.repo.seller, c.repo.buyer],
    dedupe_key: `margin_call:${c.repo.id}:${call.issued_at}`,
    title: `Margin call on repo #${c.repo.id}: ${cash(c, call.amount)} due by ${iso(call.deadline)}`,
    lines,
    facts: { ...baseFacts(c), margin_call: call, valuation, tx_hash: txHash, clause: clause(c.agreement.terms.kind, "margin") },
  };
}

export function marginCallMetNotice(c: RepoContext, txHash: string, eventId: string): Notice {
  return {
    kind: "margin_call_met",
    repo_id: c.repo.id,
    agreement_id: c.agreement.id,
    recipients: [c.repo.seller, c.repo.buyer],
    dedupe_key: `margin_call_met:${c.repo.id}:${eventId}`,
    title: `Margin call on repo #${c.repo.id} met`,
    lines: [...header(c), "", "The outstanding margin call on this repo has been met or cleared.", `Transaction: ${txHash}`],
    facts: { ...baseFacts(c), tx_hash: txHash },
  };
}

export function marginCallOverdueNotice(c: RepoContext, call: MarginCall, valuation: Exposure | null): Notice {
  return {
    kind: "margin_call_overdue",
    repo_id: c.repo.id,
    agreement_id: c.agreement.id,
    recipients: [c.repo.seller, c.repo.buyer],
    dedupe_key: `margin_call_overdue:${c.repo.id}:${call.issued_at}`,
    title: `Margin call on repo #${c.repo.id} overdue: Event of Default available to the buyer`,
    lines: [
      ...header(c),
      "",
      `The margin call of ${cash(c, call.amount)} was due by ${iso(call.deadline)} and the deficit remains${valuation ? ` (${cash(c, valuation.exposure)})` : ""}.`,
      `The buyer may now call declare_default to close out against the collateral (${clause(c.agreement.terms.kind, "default")}).`,
    ],
    facts: { ...baseFacts(c), margin_call: call, valuation, default_reason: "MarginFailure" },
  };
}

export function repurchaseApproachingNotice(c: RepoContext, repurchasePrice: bigint, now: number): Notice {
  return {
    kind: "repurchase_date_approaching",
    repo_id: c.repo.id,
    agreement_id: c.agreement.id,
    recipients: [c.repo.seller, c.repo.buyer],
    dedupe_key: `repurchase_date_approaching:${c.repo.id}:${c.repo.maturity}`,
    title: `Repo #${c.repo.id} repurchase date ${iso(c.repo.maturity)}`,
    lines: [
      ...header(c),
      "",
      `Repurchase date: ${iso(c.repo.maturity)}.`,
      `Repurchase price as of ${iso(now)}: ${cash(c, repurchasePrice)} (accrues until paid).`,
      `The seller repurchases with the repurchase call; ${units(c, c.repo.collateral_units)} return in the same transaction.`,
      `Grace after the repurchase date: ${c.agreement.terms.repurchase_grace_secs} seconds.`,
    ],
    facts: { ...baseFacts(c), maturity: c.repo.maturity, repurchase_price: repurchasePrice },
  };
}

export function repurchaseOverdueNotice(c: RepoContext, repurchasePrice: bigint): Notice {
  return {
    kind: "repurchase_overdue",
    repo_id: c.repo.id,
    agreement_id: c.agreement.id,
    recipients: [c.repo.seller, c.repo.buyer],
    dedupe_key: `repurchase_overdue:${c.repo.id}:${c.repo.maturity}`,
    title: `Repo #${c.repo.id} not repurchased: Event of Default available to the buyer`,
    lines: [
      ...header(c),
      "",
      `The repurchase date ${iso(c.repo.maturity)} and the ${c.agreement.terms.repurchase_grace_secs}-second grace period have passed without repurchase.`,
      `Repurchase price now: ${cash(c, repurchasePrice)}.`,
      `The buyer may call declare_default to close out against the collateral (${clause(c.agreement.terms.kind, "default")}).`,
    ],
    facts: { ...baseFacts(c), maturity: c.repo.maturity, repurchase_price: repurchasePrice, default_reason: "RepurchaseFailure" },
  };
}

export function terminationDemandedNotice(c: RepoContext, by: string, terminationDate: number, txHash: string): Notice {
  return {
    kind: "termination_demanded",
    repo_id: c.repo.id,
    agreement_id: c.agreement.id,
    recipients: [c.repo.seller, c.repo.buyer],
    dedupe_key: `termination_demanded:${c.repo.id}:${terminationDate}`,
    title: `Termination of open repo #${c.repo.id} demanded for ${iso(terminationDate)}`,
    lines: [
      ...header(c),
      "",
      `${by === c.repo.seller ? "The seller" : "The buyer"} (${by}) demanded termination under ${clause(c.agreement.terms.kind, "termination")}.`,
      `Repurchase date: ${iso(terminationDate)} (notice period ${c.repo.notice_secs} seconds).`,
      `Transaction: ${txHash}`,
    ],
    facts: { ...baseFacts(c), demanded_by: by, termination_date: terminationDate, tx_hash: txHash },
  };
}

export function substitutionRequestedNotice(c: RepoContext, sub: PendingSubstitution, newAsset: AssetInfo, txHash: string): Notice {
  return {
    kind: "substitution_requested",
    repo_id: c.repo.id,
    agreement_id: c.agreement.id,
    recipients: [c.repo.buyer, c.repo.seller],
    dedupe_key: `substitution_requested:${c.repo.id}:${sub.requested_at}`,
    title: `Substitution requested on repo #${c.repo.id}: buyer's consent needed`,
    lines: [
      ...header(c),
      "",
      `The seller offers ${units(c, sub.new_units, newAsset)} (margin ${sub.new_margin_bps} bps) in place of ${units(c, c.repo.collateral_units)},`,
      `under ${clause(c.agreement.terms.kind, "substitution")}. The new collateral is held in escrow by the contract.`,
      "The buyer approves with approve_substitution or rejects with cancel_substitution.",
      `Transaction: ${txHash}`,
    ],
    facts: { ...baseFacts(c), substitution: sub, new_asset: newAsset, tx_hash: txHash },
  };
}

export function repoProposedNotice(c: RepoContext, txHash: string): Notice {
  const acceptor = c.repo.proposer === c.repo.seller ? c.repo.buyer : c.repo.seller;
  const r = c.repo;
  return {
    kind: "repo_proposed",
    repo_id: r.id,
    agreement_id: c.agreement.id,
    recipients: [acceptor, r.proposer],
    dedupe_key: `repo_proposed:${r.id}`,
    title: `Repo #${r.id} proposed: ${cash(c, r.principal)} against ${units(c, r.collateral_units)}`,
    lines: [
      ...header(c),
      "",
      `Proposed by ${r.proposer === r.seller ? "the seller" : "the buyer"}; the ${r.proposer === r.seller ? "collateral" : "cash"} is held in escrow.`,
      `Purchase price ${cash(c, r.principal)}, rate ${(r.rate_bps / 100).toFixed(2)}% ${r.day_count}, ${r.margin_method === "Haircut" ? `haircut ${(r.margin_bps / 100).toFixed(2)}%` : `margin ratio ${(r.margin_bps / 100).toFixed(2)}%`}.`,
      r.kind === "Open" ? `Open repo, termination notice ${r.notice_secs} seconds.` : `Term ${r.term_secs} seconds${r.kind === "Rolling" ? ", rolling" : ""}.`,
      `Trade confirmation SHA-256: ${r.confirmation_hash}`,
      `Accept with accept_repo before ${iso(r.expires_at)}.`,
      `Transaction: ${txHash}`,
    ],
    facts: { ...baseFacts(c), acceptor, expires_at: r.expires_at, confirmation_hash: r.confirmation_hash, tx_hash: txHash },
  };
}

export function agreementProposedNotice(a: MasterAgreement, txHash: string): Notice {
  return {
    kind: "agreement_proposed",
    repo_id: null,
    agreement_id: a.id,
    recipients: [a.party_b, a.party_a],
    dedupe_key: `agreement_proposed:${a.id}`,
    title: `Master agreement #${a.id} (${a.terms.kind === "Gmra2011" ? "GMRA 2011" : "MRA 1996"}) proposed for signature`,
    lines: [
      `Proposed by ${a.party_a} to ${a.party_b}.`,
      `Document SHA-256: ${a.terms.document_hash}`,
      `Margin deadline ${a.terms.margin_deadline_secs} seconds; repurchase grace ${a.terms.repurchase_grace_secs} seconds.`,
      "Check the hash against your executed copy before signing with sign_agreement.",
      `Transaction: ${txHash}`,
    ],
    facts: { agreement: a, tx_hash: txHash },
  };
}

export function closedOutNotice(c: RepoContext, record: CloseOut, txHash: string): Notice {
  const lines = [
    ...header(c),
    "",
    `Declared ${iso(record.declared_at)} under ${clause(c.agreement.terms.kind, "default")}.`,
    `Repurchase price due: ${cash(c, record.repurchase_price)}; collateral price ${formatPrice(record.price)} ${c.currency}.`,
    `Cash margin applied: ${cash(c, record.cash_applied)}; returned to the seller: ${cash(c, record.cash_returned)}.`,
    `Collateral to the buyer: ${units(c, record.units_to_buyer)}; returned to the seller: ${units(c, record.units_to_seller)}.`,
    record.shortfall > 0n
      ? `Shortfall still owed to the buyer (unsecured claim under the agreement): ${cash(c, record.shortfall)}.`
      : "No shortfall.",
  ];
  if (record.seller_units_pending > 0n || record.seller_cash_pending > 0n) {
    lines.push("Part of the seller's surplus could not be delivered and can be collected with claim_close_out.");
  }
  lines.push(`Transaction: ${txHash}`);
  return {
    kind: "default_closed_out",
    repo_id: c.repo.id,
    agreement_id: c.agreement.id,
    recipients: [c.repo.seller, c.repo.buyer],
    dedupe_key: `default_closed_out:${c.repo.id}`,
    title: `Repo #${c.repo.id} closed out after an Event of Default (${record.reason})`,
    lines,
    facts: { ...baseFacts(c), close_out: record, tx_hash: txHash },
  };
}
