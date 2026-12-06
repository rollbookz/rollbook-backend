/**
 * Refreshes the database snapshot of a repo or agreement from contract state.
 */
import * as store from "../db/store.js";
import type { Services } from "../services.js";

export async function syncRepo(s: Services, id: number): Promise<store.RepoRecord> {
  const [repo, margin_call, substitution, close_out] = await Promise.all([
    s.chain.getRepo(id),
    s.chain.marginCall(id),
    s.chain.substitution(id),
    s.chain.closeOut(id),
  ]);
  // A repo references its agreement, so make sure the agreement row exists.
  if (!(await store.getAgreement(s.db, repo.agreement_id))) {
    await syncAgreement(s, repo.agreement_id);
  }
  await store.upsertRepo(s.db, repo, { margin_call, substitution, close_out });
  return (await store.getRepo(s.db, id))!;
}

export async function syncAgreement(s: Services, id: number): Promise<void> {
  await store.upsertAgreement(s.db, await s.chain.getAgreement(id));
}

/**
 * Brings every agreement and every repo that is not yet final up to date.
 * Runs at startup and periodically, so the snapshot is right even if events
 * were missed (for example, older than the RPC's retention window).
 */
export async function reconcile(s: Services): Promise<{ agreements: number; repos: number }> {
  const [agreementCount, repoCount] = await Promise.all([s.chain.agreementCount(), s.chain.repoCount()]);
  for (let id = 1; id <= agreementCount; id++) {
    await syncAgreement(s, id);
  }
  const final = new Set(["Closed", "Cancelled", "Defaulted"]);
  let synced = 0;
  for (let id = 1; id <= repoCount; id++) {
    const existing = await store.getRepo(s.db, id);
    if (existing && final.has(existing.repo.status) && !existing.close_out?.seller_units_pending && !existing.close_out?.seller_cash_pending) {
      continue;
    }
    await syncRepo(s, id);
    synced++;
  }
  return { agreements: agreementCount, repos: synced };
}
