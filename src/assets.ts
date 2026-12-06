/**
 * Token metadata (symbol, name, decimals) read from each token contract and
 * cached in memory. Works for SAC tokens and OpenZeppelin RWA tokens alike,
 * since both implement the SEP-41 metadata functions.
 */
import type { RollbookChain } from "./chain/client.js";

export interface AssetInfo {
  contract_id: string;
  symbol: string;
  name: string;
  decimals: number;
}

export class AssetDirectory {
  private readonly cache = new Map<string, Promise<AssetInfo>>();

  constructor(private readonly chain: Pick<RollbookChain, "tokenMetadata">) {}

  get(contractId: string): Promise<AssetInfo> {
    let entry = this.cache.get(contractId);
    if (!entry) {
      entry = this.chain.tokenMetadata(contractId).then((m) => ({ contract_id: contractId, ...m }));
      // Do not cache failures (the RPC may be briefly unavailable).
      entry.catch(() => this.cache.delete(contractId));
      this.cache.set(contractId, entry);
    }
    return entry;
  }
}

/** Formats an integer amount with the token's decimals: 1234500 (7) -> "0.1234500". */
export function formatUnits(amount: bigint, decimals: number): string {
  const negative = amount < 0n;
  const digits = (negative ? -amount : amount).toString().padStart(decimals + 1, "0");
  const whole = digits.slice(0, digits.length - decimals).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const fraction = decimals > 0 ? `.${digits.slice(digits.length - decimals)}` : "";
  return `${negative ? "-" : ""}${whole}${fraction}`;
}

/** Formats an 18-decimal price to a fixed number of places. */
export function formatPrice(price: bigint, places = 6): string {
  const scaled = (price * 10n ** BigInt(places)) / 10n ** 18n;
  return formatUnits(scaled, places);
}
