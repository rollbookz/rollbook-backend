# Contributing to rollbook-backend

Thanks for helping. This repo is Rollbook's off-chain service: the valuation and margin engine, the roll keeper, margin-call notices, the agreement document registry, the REST API and webhooks. The contracts and the desk live in [rollbook-contracts](https://github.com/rollbookz/rollbook-contracts) and [rollbook-frontend](https://github.com/rollbookz/rollbook-frontend).

## Picking up an issue

- Comment on the issue to claim it before you start, so two people do not do the same work.
- Each issue lists the files involved and its acceptance criteria. If something is unclear, ask on the issue before writing code.
- Keep a pull request to one issue. Work that spans repos is split into one linked issue per repo.

## Setup

- Node.js 22.12 or later
- PostgreSQL 16 or later. `scripts/dev-postgres.sh` starts a local instance on port 54331 without Docker.

```sh
npm ci
cp .env.example .env        # testnet contract addresses are already filled in
scripts/dev-postgres.sh     # or point DATABASE_URL at your own Postgres
npm run dev                 # API on http://127.0.0.1:4100
```

The keeper runs watch-only without `ROLLBOOK_KEEPER_SECRET`: it values repos and issues notices but sends no transactions. You do not need a key to work on almost anything here.

```sh
npm run typecheck
npm test                    # database tests use rollbook_test, or TEST_DATABASE_URL
npm run build
```

## What a good pull request looks like

- **Tests.** Every behaviour change has a test under `test/`. Engine changes need cases that pin rounding at the boundary, not just a typical value.
- **The engine matches the contract.** `src/engine/math.ts` is a BigInt port of the contract's `math.rs`. It must give the same result, rounded the same way. The keeper compares the two on every pass and logs mismatches in `/v1/keeper`. If you find a difference, open an issue in rollbook-contracts as well.
- **Amounts.** Token amounts are `bigint` in the smallest unit and go out as decimal strings. Never convert them to `number`.
- **Notices.** A notice's payload is hashed with its canonical JSON. Changing a payload's shape changes every future hash, so say so in the pull request and in the README.
- **Migrations.** Add a new numbered file under `migrations/`. Never edit one that has been released.
- **Comments.** Explain the why in plain language, and name the GMRA or MRA paragraph a rule comes from.
- **Commits.** One-line messages in the imperative ("Add …", "Fix …").

## Secrets

Never commit `.env`, keys, or admin tokens. Tests must not need a funded account or a live RPC; mock the chain as `test/keeper.test.ts` does.

## License

By contributing you agree that your contribution is licensed under Apache-2.0, the license of this repository.
