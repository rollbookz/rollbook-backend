# rollbook-backend

The off-chain half of Rollbook, an open repo and collateral engine for tokenized funds on Stellar. It reads the [rollbook-contracts](https://github.com/rollbookz/rollbook-contracts) on chain and provides:

- **Valuation and margin engine.** A BigInt port of the contract's arithmetic (same formulas, same rounding), the live `exposure` view of every position, net exposure per master agreement (GMRA 2011 para 4(c)), and close-out statements (on-chain records and pro-forma previews).
- **Roll scheduler (keeper).** Signs as the contract's keeper account to `roll` rolling repos when a term ends, `issue_margin_call` when exposure exceeds the minimum transfer amount, `refresh_margin_call` once a deficit is gone, and `extend_ttl` for storage.
- **Margin-call notices.** Margin calls, overdue calls, repurchase dates, missed repurchases, termination demands, substitution requests and close-outs, each stored with a SHA-256 of its canonical JSON and citing the GMRA or MRA clause.
- **Legal agreement registry.** Links each on-chain document hash to where the executed GMRA or MRA lives. A document is registered only if its bytes hash to exactly the on-chain value. The backend keeps the location, never a copy.
- **REST API and webhooks.** HMAC-SHA256-signed webhooks with retries and backoff.
- **Event indexer.** Follows the contract's events through Soroban RPC, keeps a Postgres snapshot of agreements and repos, and decodes events with the contract's own spec.

The chain is the source of truth. Postgres holds snapshots and history, and `reconcile` re-reads live state at startup and every ten minutes.

## Testnet deployment

| Contract | Address |
| --- | --- |
| Repo agreement | `CD27NQVMFMGSBYJ3VDMUNYF6CYPOSBAAB7BHUY5MONYS64PZXGFLKDIK` |
| Price adapter | `CCEYVKONES4YN2XFVSIFUWKN6G5NU7ZZLHYCXZMXC52ZZIPBMMNJDXDL` |

The full list (test assets, the OpenZeppelin RWA stack, identities) is in the [contracts README](https://github.com/rollbookz/rollbook-contracts#testnet-deployment). TESTUSD, TESTMMF and TESTRWA are test assets with no value and no underlying fund.

## Run it

Requires Node 22.12 or later and Postgres 16.

```sh
# Postgres without Docker: creates .pg/, starts it on port 54331, creates the
# rollbook and rollbook_test databases (needs Postgres 16 binaries)
./scripts/dev-postgres.sh

cp .env.example .env     # set ROLLBOOK_KEEPER_SECRET to run the keeper
npm install
npm run migrate
npm run dev              # http://127.0.0.1:4100
```

Without `ROLLBOOK_KEEPER_SECRET` the keeper runs watch-only: it values positions and issues notices but sends no transactions. If the secret is not the keeper set in the contract, it also falls back to watch-only and logs why.

`ROLLBOOK_PUBLISH_TEST_NAV` keeps a fixed 1.00 NAV fresh for the labelled test fund-share tokens so their price stays inside the adapter's staleness limit. It is for test assets only. A real fund's NAV must come from its administrator.

## API

Amounts are decimal strings in each token's smallest unit. Token decimals come with every asset.

| Endpoint | |
| --- | --- |
| `GET /v1/network` | contracts, contract config, indexer and keeper status |
| `GET /v1/assets` | cash and collateral tokens, metadata, live price check |
| `GET /v1/counterparties/:account` | on-chain approval record |
| `GET /v1/agreements`, `/v1/agreements/:id` | master agreements and their registered document |
| `POST /v1/agreements/:id/document` | register the executed document: upload bytes (`application/pdf` or `application/octet-stream`) or send `{"url": "https://..."}`. Rejected with 422 unless the SHA-256 equals the on-chain hash |
| `POST /v1/documents/hash` | SHA-256 of an uploaded file, to compare before signing |
| `GET /v1/repos?account=&status=&agreement_id=` | positions |
| `GET /v1/repos/:id` | one position with margin call, substitution and close-out |
| `GET /v1/repos/:id/exposure` | the contract's live valuation and default status |
| `GET /v1/repos/:id/events` | the contract events for this repo, oldest first: its audit trail |
| `GET /v1/repos/:id/valuations` | valuation history taken by the keeper |
| `GET /v1/repos/:id/close-out` | on-chain close-out record, or a pro-forma for an active repo |
| `POST /v1/repos/:id/confirmation` | store the trade confirmation; accepted only if its SHA-256 equals the on-chain `confirmation_hash` |
| `POST /v1/repos/:id/sync` | re-read a repo from chain |
| `GET /v1/exposure?account=&agreement_id=` | per-position valuation and net exposure per agreement and currency |
| `GET /v1/close-outs` | close-out statements grouped by counterparty pair |
| `GET /v1/notices?account=&repo_id=&kind=&since=&until=`, `/v1/notices/:id` | notices, newest first. `kind` takes a comma list (`margin_call,margin_call_overdue`); `since` and `until` are ISO timestamps |
| `POST /v1/notices/verify` | send `{"payload": <notice payload or webhook data>}`; returns its SHA-256 and whether this backend issued it, so an altered notice is caught |
| `GET /v1/events` | indexed contract events |
| `GET /v1/keeper?repo_id=&action=&status=&limit=` | keeper status and its action log, newest first; `status=failed` shows what has been going wrong |
| `GET /health` | liveness: process up, database answers |
| `GET /health/ready` | readiness: also RPC reachable, indexer within `ROLLBOOK_READY_MAX_LAG_LEDGERS` of the chain, keeper pass within three intervals. 503 with the failing check otherwise |
| `POST /v1/webhooks`, `GET /v1/webhooks`, `GET /v1/webhooks/:id` (with delivery counts), `PATCH /v1/webhooks/:id`, `DELETE /v1/webhooks/:id`, `POST /v1/webhooks/:id/test`, `POST /v1/webhooks/:id/rotate-secret`, `GET /v1/webhooks/:id/deliveries?status=&limit=` | subscriptions (admin token); `test` sends a `webhook.test` event to one subscription so a receiver can be checked end to end; `PATCH` pauses, resumes or re-filters (`active`, `event_types`, `accounts`, `description`); `rotate-secret` replaces a leaked signing secret and shows the new one once |

### Webhooks

Create a subscription with `Authorization: Bearer $ROLLBOOK_ADMIN_TOKEN`:

```sh
curl -X POST localhost:4100/v1/webhooks -H "authorization: Bearer $ROLLBOOK_ADMIN_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"url":"https://example.com/hook","event_types":["notice.*"],"accounts":["G..."]}'
```

The response includes the signing secret once. `event_types` matches `notice.<kind>` (for example `notice.margin_call`) and `chain.<event>` (for example `chain.repo_opened`); `*` and `prefix.*` work. `accounts` limits delivery to events involving those accounts. An empty list matches everything.

Each delivery is a JSON POST with `Rollbook-Signature: t=<unix>,v1=<hex>`, where `v1 = HMAC-SHA256(secret, "<t>.<raw body>")`. Reject timestamps more than five minutes old. A non-2xx answer is retried after 30 s, 2 min, 10 min, 30 min, 1 h, 3 h, 6 h and 12 h, then marked failed. Delivery is at least once; use the event `id` to deduplicate. Delivered events are deleted after `ROLLBOOK_WEBHOOK_RETENTION_DAYS` (30 by default, 0 keeps them); failed and still-retrying ones are kept, and notices are never deleted. Redirects are not followed.

Every setting, with its default, is in [docs/configuration.md](docs/configuration.md). See [docs/api-conventions.md](docs/api-conventions.md) for amounts, errors and limits, [docs/architecture.md](docs/architecture.md) for how the parts fit together, and [docs/integration.md](docs/integration.md) for polling, a runnable receiver ([examples/webhook-receiver.mjs](examples/webhook-receiver.mjs)), notice checking and every notice kind.

### Request ids

Every response carries `X-Request-Id`. Send your own (up to 64 characters of letters, digits, `.`, `_` and `-`) and it is used, so you can find your request in the backend's logs; otherwise a UUID is generated. A 500 response also has the id in its body (`request_id`): quote it when reporting a failure.

### Rate limit

The unauthenticated POST endpoints (document hashing and registration, confirmations, notice verification) are limited to `ROLLBOOK_RATE_LIMIT_PER_MIN` requests per client address, 60 by default; `0` turns it off. A refused request gets `429` with `Retry-After`. The counters live in this process, so behind a reverse proxy set `ROLLBOOK_TRUST_PROXY=true` (so the client address is the real one) and limit at the proxy too if you run several instances.

## Notes and limits

- **Net exposure is a view.** The contract margins each repo against its own collateral. `/v1/exposure` nets the per-repo figures across an agreement as GMRA para 4(c) would, so a desk can see the agreement-level position. It does not move collateral.
- **Close-out is per repo on chain.** `/v1/close-outs` groups the per-repo shortfalls by counterparty pair. GMRA para 10 nets everything into one balance; that final netting and any claim are legal steps outside the contract.
- **Executed agreements stay off the backend.** Only the location and hash are stored.
- **The keeper's key** is read from the environment. Use a secrets manager for anything beyond testnet.

## Development

```sh
npm run typecheck
npm test            # unit tests, plus API, keeper and webhook tests against TEST_DATABASE_URL
                    # (default: rollbook_test on port 54331; run scripts/dev-postgres.sh first)
npm run build
```

The engine tests assert the same expected values as the contract's own unit tests, so the TypeScript and Rust arithmetic cannot drift apart unnoticed. At runtime the keeper also cross-checks market value and adjusted value against the contract's `exposure` view and reports any mismatch at `/v1/network`.

## License

Apache-2.0
