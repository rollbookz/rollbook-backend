# Configuration

Settings come from the environment, or from a `.env` file in the working
directory (see `.env.example`). They are validated at startup, so a typo stops
the process with the name of the setting. The schema is in `src/config.ts`.

A test checks that every setting in the schema is listed here.

## Server

| Setting | Default | Meaning |
| --- | --- | --- |
| `DATABASE_URL` | `postgres://rollbook@localhost:54331/rollbook` | Postgres connection string |
| `HOST` | `127.0.0.1` | interface to listen on |
| `PORT` | `4100` | port to listen on |
| `LOG_LEVEL` | `info` | `fatal`, `error`, `warn`, `info`, `debug`, `trace` or `silent` |
| `ROLLBOOK_CORS_ORIGINS` | `http://localhost:3000` | comma separated origins allowed to call the API from a browser |
| `ROLLBOOK_TRUST_PROXY` | `false` | read the client address from `X-Forwarded-For`; set only behind a proxy you control |
| `ROLLBOOK_RATE_LIMIT_PER_MIN` | `60` | requests per minute per client address on the unauthenticated POST endpoints; `0` turns it off |
| `ROLLBOOK_MAX_DOCUMENT_BYTES` | `26214400` | largest agreement document accepted, in bytes |
| `ROLLBOOK_ADMIN_TOKEN` | none | bearer token for the webhook admin endpoints, at least 24 characters. Without it they answer `503` |

## Chain

| Setting | Default | Meaning |
| --- | --- | --- |
| `ROLLBOOK_RPC_URL` | `https://soroban-testnet.stellar.org` | Soroban RPC endpoint |
| `ROLLBOOK_NETWORK_PASSPHRASE` | testnet passphrase | must match the RPC network |
| `ROLLBOOK_REPO_CONTRACT` | required | the repo-agreement contract id (`C...`) |
| `ROLLBOOK_PRICE_ADAPTER` | required | the price adapter contract id (`C...`) |
| `ROLLBOOK_START_LEDGER` | `0` | first ledger the indexer reads. Set it to the ledger the contract was deployed at |

## Background jobs

| Setting | Default | Meaning |
| --- | --- | --- |
| `ROLLBOOK_ENABLE_INDEXER` | `true` | copy contract events and state into Postgres |
| `ROLLBOOK_ENABLE_KEEPER` | `true` | value open repos, issue notices and (with a secret) send keeper transactions |
| `ROLLBOOK_ENABLE_WEBHOOKS` | `true` | deliver queued webhook events |
| `ROLLBOOK_INDEXER_INTERVAL_SECS` | `5` | pause between indexer passes |
| `ROLLBOOK_KEEPER_INTERVAL_SECS` | `60` | pause between keeper passes |
| `ROLLBOOK_READY_MAX_LAG_LEDGERS` | `120` | `/health/ready` fails when the indexer is further behind than this (about 5 seconds a ledger) |
| `ROLLBOOK_WEBHOOK_RETENTION_DAYS` | `30` | delete delivered webhook events after this many days; `0` keeps them. Failed and pending ones are kept |

## Keeper

| Setting | Default | Meaning |
| --- | --- | --- |
| `ROLLBOOK_KEEPER_SECRET` | none | secret key (`S...`) of the keeper account set in the contract. Without it, or if it is not the contract's keeper, the keeper only watches |
| `ROLLBOOK_TTL_EXTEND_SECS` | `86400` | extend each open repo's storage lifetime at most this often |
| `ROLLBOOK_MATURITY_NOTICE_SECS` | `86400` | issue a "repurchase date approaching" notice this long before a final repurchase date |

## Test NAV publisher (test assets only)

These keep a fixed 1.00 NAV fresh for the labelled test fund-share tokens. Never
enable them for a real asset: a real fund's NAV must come from its
administrator.

| Setting | Default | Meaning |
| --- | --- | --- |
| `ROLLBOOK_PUBLISH_TEST_NAV` | `false` | turn the publisher on. Needs the next two |
| `ROLLBOOK_NAV_PUBLISHER_SECRET` | none | secret key of the account allowed to publish NAV |
| `ROLLBOOK_TEST_NAV_ASSETS` | none | comma separated token contract ids to publish for |
| `ROLLBOOK_TEST_NAV_REPUBLISH_SECS` | `43200` | how often to publish again |
