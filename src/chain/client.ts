/**
 * Talks to the Rollbook contracts on Stellar through Soroban RPC.
 *
 * Reads are simulated (no fee, no signature). Writes are signed by the keeper
 * or the test NAV publisher and submitted. The contract spec is read from the
 * deployed wasm at startup, so arguments and results are encoded exactly as
 * the contract declares them.
 */
import {
  Account,
  BASE_FEE,
  Contract,
  Keypair,
  TransactionBuilder,
  contract,
  rpc,
  scValToNative,
  type xdr,
} from "@stellar/stellar-sdk";
import * as d from "./decode.js";
import type {
  AssetPriceConfig,
  CashAsset,
  CloseOut,
  CollateralAsset,
  ContractConfig,
  Counterparty,
  DefaultReason,
  Exposure,
  MarginCall,
  MasterAgreement,
  NavPoint,
  PendingSubstitution,
  PriceCheck,
  Repo,
} from "./types.js";

export interface ChainOptions {
  rpcUrl: string;
  networkPassphrase: string;
  repoContract: string;
  priceAdapter: string;
}

/** A contract call that the contract rejected with one of its error codes. */
export class ContractError extends Error {
  constructor(
    readonly method: string,
    readonly code: number,
    readonly errorName: string,
  ) {
    super(`${method} failed: ${errorName} (#${code})`);
  }
}

/** The result of a submitted transaction. */
export interface Submitted<T> {
  hash: string;
  ledger: number | undefined;
  result: T;
}

// Any method on a spec-generated client: takes named args, returns a
// simulated transaction.
type Method = (args?: Record<string, unknown>) => Promise<contract.AssembledTransaction<unknown>>;
type DynamicClient = contract.Client & Record<string, Method>;

const CONTRACT_ERROR = /Error\(Contract, #(\d+)\)/;
// Simulations need a source account; any well-formed address works for reads.
const READ_SOURCE = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

export class RollbookChain {
  readonly server: rpc.Server;
  private readonly errorNames: Map<number, string>;

  private constructor(
    readonly options: ChainOptions,
    private readonly repo: DynamicClient,
    private readonly adapter: DynamicClient,
  ) {
    this.server = new rpc.Server(options.rpcUrl, { allowHttp: options.rpcUrl.startsWith("http://") });
    this.errorNames = new Map(repo.spec.errorCases().map((c) => [c.value, c.name.toString()]));
  }

  static async connect(options: ChainOptions): Promise<RollbookChain> {
    const base = { rpcUrl: options.rpcUrl, networkPassphrase: options.networkPassphrase, allowHttp: options.rpcUrl.startsWith("http://") };
    const [repo, adapter] = await Promise.all([
      contract.Client.from({ ...base, contractId: options.repoContract }),
      contract.Client.from({ ...base, contractId: options.priceAdapter }),
    ]);
    return new RollbookChain(options, repo as DynamicClient, adapter as DynamicClient);
  }

  /** The repo contract's spec, used to decode its events. */
  get repoSpec(): contract.Spec {
    return this.repo.spec;
  }

  // ------------------------------------------------------------------
  // Generic call helpers
  // ------------------------------------------------------------------

  /** Simulates a read and returns the decoded value, unwrapping a contract Result. */
  private async read(client: DynamicClient, method: string, args?: Record<string, unknown>): Promise<unknown> {
    const fn = client[method];
    if (!fn) throw new Error(`contract has no method ${method}`);
    const tx = await fn(args);
    this.throwIfContractError(method, tx);
    const result = tx.result;
    if (result instanceof contract.Ok) return result.unwrap();
    return result;
  }

  private throwIfContractError(method: string, tx: contract.AssembledTransaction<unknown>): void {
    const sim = tx.simulation;
    if (sim && rpc.Api.isSimulationError(sim)) {
      const match = sim.error.match(CONTRACT_ERROR);
      if (match) {
        const code = Number(match[1]);
        throw new ContractError(method, code, this.errorNames.get(code) ?? "Unknown");
      }
      throw new Error(`${method} simulation failed: ${sim.error}`);
    }
  }

  /**
   * Builds a write client for the given signer. The signer is the
   * transaction source, so its own `require_auth` is covered by the
   * transaction signature.
   */
  async writer(secret: string): Promise<ChainWriter> {
    const keypair = Keypair.fromSecret(secret);
    const signer = contract.basicNodeSigner(keypair, this.options.networkPassphrase);
    const base = {
      rpcUrl: this.options.rpcUrl,
      networkPassphrase: this.options.networkPassphrase,
      allowHttp: this.options.rpcUrl.startsWith("http://"),
      publicKey: keypair.publicKey(),
      ...signer,
    };
    const [repo, adapter] = await Promise.all([
      contract.Client.from({ ...base, contractId: this.options.repoContract }),
      contract.Client.from({ ...base, contractId: this.options.priceAdapter }),
    ]);
    return new ChainWriter(keypair.publicKey(), repo as DynamicClient, adapter as DynamicClient, (m, tx) =>
      this.throwIfContractError(m, tx),
    );
  }

  /** Simulates a call on any contract (used for token metadata). */
  async simulate(contractId: string, method: string, ...args: xdr.ScVal[]): Promise<unknown> {
    const tx = new TransactionBuilder(new Account(READ_SOURCE, "0"), {
      fee: BASE_FEE,
      networkPassphrase: this.options.networkPassphrase,
    })
      .addOperation(new Contract(contractId).call(method, ...args))
      .setTimeout(30)
      .build();
    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw new Error(`${method} on ${contractId}: ${sim.error}`);
    if (!sim.result) throw new Error(`${method} on ${contractId}: no result`);
    return scValToNative(sim.result.retval);
  }

  // ------------------------------------------------------------------
  // Repo agreement reads
  // ------------------------------------------------------------------

  /** Each contract's `version()`, or null if the deployed code predates it. */
  async versions(): Promise<{ repo_agreement: string | null; price_adapter: string | null }> {
    const one = async (client: DynamicClient) => {
      if (!client.version) return null;
      return String(await this.read(client, "version"));
    };
    const [repo_agreement, price_adapter] = await Promise.all([one(this.repo), one(this.adapter)]);
    return { repo_agreement, price_adapter };
  }

  async config(): Promise<ContractConfig> {
    return d.toConfig((await this.read(this.repo, "config")) as never);
  }

  async repoCount(): Promise<number> {
    return d.num(await this.read(this.repo, "repo_count"));
  }

  async agreementCount(): Promise<number> {
    return d.num(await this.read(this.repo, "agreement_count"));
  }

  async getRepo(id: number): Promise<Repo> {
    return d.toRepo((await this.read(this.repo, "repo", { id: BigInt(id) })) as never);
  }

  async getAgreement(id: number): Promise<MasterAgreement> {
    return d.toAgreement((await this.read(this.repo, "agreement", { id: BigInt(id) })) as never);
  }

  /** The contract's own live valuation of an active repo. */
  async exposure(id: number): Promise<Exposure> {
    return d.toExposure((await this.read(this.repo, "exposure", { id: BigInt(id) })) as never);
  }

  async repurchasePrice(id: number): Promise<bigint> {
    return d.big(await this.read(this.repo, "repurchase_price", { id: BigInt(id) }));
  }

  async marginCall(id: number): Promise<MarginCall | null> {
    const raw = await this.read(this.repo, "margin_call", { id: BigInt(id) });
    return raw == null ? null : d.toMarginCall(raw as never);
  }

  async substitution(id: number): Promise<PendingSubstitution | null> {
    const raw = await this.read(this.repo, "substitution", { id: BigInt(id) });
    return raw == null ? null : d.toSubstitution(raw as never);
  }

  async closeOut(id: number): Promise<CloseOut | null> {
    const raw = await this.read(this.repo, "close_out", { id: BigInt(id) });
    return raw == null ? null : d.toCloseOut(raw as never);
  }

  async defaultReason(id: number): Promise<DefaultReason> {
    return d.tag<DefaultReason>(await this.read(this.repo, "default_reason", { id: BigInt(id) }));
  }

  async counterparty(account: string): Promise<Counterparty | null> {
    const raw = await this.read(this.repo, "counterparty", { account });
    return raw == null ? null : d.toCounterparty(raw as never);
  }

  async cashAsset(token: string): Promise<CashAsset | null> {
    const raw = await this.read(this.repo, "cash_asset", { token });
    return raw == null ? null : d.toCashAsset(raw as never);
  }

  async collateralAsset(token: string): Promise<CollateralAsset | null> {
    const raw = await this.read(this.repo, "collateral_asset", { token });
    return raw == null ? null : d.toCollateralAsset(raw as never);
  }

  // ------------------------------------------------------------------
  // Price adapter reads
  // ------------------------------------------------------------------

  async priceCheck(asset: string): Promise<PriceCheck> {
    return d.toPriceCheck((await this.read(this.adapter, "check", { asset })) as never);
  }

  async assetPriceConfig(asset: string): Promise<AssetPriceConfig | null> {
    const raw = await this.read(this.adapter, "asset_config", { asset });
    return raw == null ? null : d.toAssetPriceConfig(raw as never);
  }

  async nav(asset: string): Promise<NavPoint | null> {
    const raw = await this.read(this.adapter, "nav", { asset });
    return raw == null ? null : d.toNavPoint(raw as never);
  }

  // ------------------------------------------------------------------
  // Tokens (SAC or any SEP-41 token)
  // ------------------------------------------------------------------

  async tokenMetadata(token: string): Promise<{ symbol: string; name: string; decimals: number }> {
    const [symbol, name, decimals] = await Promise.all([
      this.simulate(token, "symbol"),
      this.simulate(token, "name"),
      this.simulate(token, "decimals"),
    ]);
    return { symbol: String(symbol), name: String(name), decimals: d.num(decimals) };
  }

  async latestLedger(): Promise<{ sequence: number }> {
    const l = await this.server.getLatestLedger();
    return { sequence: l.sequence };
  }
}

/** Signs and submits calls as one account (the keeper or the NAV publisher). */
export class ChainWriter {
  constructor(
    readonly account: string,
    private readonly repo: DynamicClient,
    private readonly adapter: DynamicClient,
    private readonly check: (method: string, tx: contract.AssembledTransaction<unknown>) => void,
  ) {}

  private async send(client: DynamicClient, method: string, args: Record<string, unknown>): Promise<Submitted<unknown>> {
    const fn = client[method];
    if (!fn) throw new Error(`contract has no method ${method}`);
    const tx = await fn(args);
    this.check(method, tx);
    // `force`: calls like extend_ttl write no contract data, so the SDK would
    // otherwise treat them as reads and refuse to submit them.
    const sent = await tx.signAndSend({ force: true });
    const response = sent.getTransactionResponse;
    const hash = sent.sendTransactionResponse?.hash ?? "";
    if (!response || response.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
      throw new Error(`${method} transaction ${hash} did not succeed (${response?.status ?? "no response"})`);
    }
    const result = sent.result;
    return {
      hash,
      ledger: response.ledger,
      result: result instanceof contract.Ok ? result.unwrap() : result,
    };
  }

  roll(id: number) {
    return this.send(this.repo, "roll", { caller: this.account, id: BigInt(id) });
  }

  issueMarginCall(id: number) {
    return this.send(this.repo, "issue_margin_call", { caller: this.account, id: BigInt(id) });
  }

  refreshMarginCall(id: number) {
    return this.send(this.repo, "refresh_margin_call", { id: BigInt(id) });
  }

  extendTtl(id: number) {
    return this.send(this.repo, "extend_ttl", { id: BigInt(id) });
  }

  publishNav(asset: string, value: bigint, asOf: number) {
    return this.send(this.adapter, "publish_nav", { asset, value, as_of: BigInt(asOf) });
  }
}
