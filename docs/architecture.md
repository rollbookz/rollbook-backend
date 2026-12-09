# Architecture

rollbook-backend is a single Node process (Fastify) with Postgres. It follows the contracts on Stellar, keeps a database snapshot of them, runs the keeper role, and serves the API and webhooks. **The chain is the source of truth**: the database can be rebuilt from it, and nothing here can move funds except the keeper's own calls, which the contract already permits.

```
Soroban RPC ──events──▶ indexer ──▶ chain_events, agreements, repos ──▶ REST API ──▶ desk
     ▲                      │                                              ▲
     │                      ├─▶ notices ──▶ outbox ──▶ dispatcher ──▶ signed webhooks
     │                      │
     └──── keeper ◀─────────┘   (values repos, rolls, margin calls, notices, TTL)
```

## Components

Each runs on its own timer inside the process, and can be turned off (`ROLLBOOK_ENABLE_INDEXER`, `_KEEPER`, `_WEBHOOKS`). A timer is a [`PollLoop`](../src/loop.ts): one pass at a time, and on shutdown it finishes the pass in progress.

| Component | Code | Does |
| --- | --- | --- |
| Chain client | `src/chain/` | Reads contract views by simulation (no fee, no signature). Builds typed calls from the spec of the deployed wasm, so arguments are encoded as the contract declares. Signs the keeper's writes. Reads each contract's `version()` at startup. |
| Indexer | `src/indexer/` | Reads the repo contract's events page by page from a saved cursor, decodes each with the contract's own spec, stores it, refreshes the snapshot of the repo or agreement it touched, and issues notices. Every 10 minutes it re-reads all live state, so a missed event cannot leave the snapshot wrong. |
| Engine | `src/engine/` | A BigInt port of the contract's `math.rs`, plus agreement-level netting (GMRA para 4(c)) and pro-forma close-out. It never writes to the chain. |
| Keeper | `src/keeper/` | For each active repo: rolls it when due, values it with the contract's `exposure` view and checks the engine gets the same numbers, opens or clears margin calls, sends time-based notices, and extends storage TTL daily. Without a valid keeper key it only watches. |
| Notices | `src/notices/` | Builds each notice with the governing clause, stores it with a SHA-256 of its canonical JSON, and deduplicates on a key per real-world occurrence. |
| Dispatcher | `src/webhooks/` | Fans outbox events out to matching subscriptions, then delivers with an HMAC signature and retries with backoff. |
| API | `src/api/` | Reads the database (and the chain for live views), checks and stores agreement documents and trade confirmations, and manages webhooks. |

## Data

Schema: [`migrations/001_init.sql`](../migrations/001_init.sql). Amounts are `numeric(39,0)`, because the contracts use `i128`.

| Table | Holds | Rebuilt from chain? |
| --- | --- | --- |
| `indexer_state` | the event cursor | resets to the oldest retained ledger |
| `chain_events` | every decoded event, by RPC id | yes, within the RPC's retention |
| `agreements`, `repos` | snapshots of contract state, with the margin call, substitution and close-out | yes: the 10-minute reconcile |
| `agreement_documents`, `repo_confirmations` | where a document lives and the stored confirmation, **recorded only after its SHA-256 matched the on-chain hash** | no: this is off-chain data |
| `valuations` | the keeper's valuations over time | no |
| `notices`, `outbox` | notices and the events waiting to be sent | no |
| `webhook_subscriptions`, `webhook_deliveries` | subscriptions and delivery attempts | no |
| `keeper_actions` | what the keeper did and whether it worked | no |

So losing the database loses the off-chain records (documents, notices, delivery history), but not any position.

## Trust boundaries

- **RPC is trusted for reads.** Point it at a node you trust. The indexer and keeper do not verify ledger proofs.
- **The keeper key** can do what the contract lets the keeper role do (roll, open margin calls, extend TTL). It cannot move collateral or cash. It is a plain environment variable: keep it out of logs and the repository.
- **The admin token** guards webhook management only.
- **Webhook and document URLs are fetched by the server**, so both are checked against private address ranges, and redirects are not followed. A webhook URL is checked when the subscription is created, a document URL on every fetch. Neither pins the resolved address, so a hostname that changes its answer between the check and the request is not caught: this is a known gap.

## Where to start

- A new API route: `src/api/routes/`, with a test in `test/api.test.ts` (it runs against a real Postgres, `rollbook_test`).
- A new notice: add a kind and builder in `src/notices/`, issue it from the indexer or keeper, and add it to the table in [integration.md](integration.md).
- A new contract event: it is decoded from the spec automatically. Add handling in `Indexer.notify` only if it should produce a notice.
- A new column or table: a new numbered file in `migrations/`; never edit a released one.
