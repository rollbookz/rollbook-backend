# Security policy

Rollbook runs on Stellar **testnet** only. The backend has tests and runs against the testnet deployment, and has **not been audited**. Do not use it with real assets.

## Reporting a vulnerability

Please report privately through GitHub's [private vulnerability reporting](https://github.com/rollbookz/rollbook-backend/security/advisories/new) rather than in a public issue. Include the endpoint or component, the steps or a failing test, and what an attacker could gain.

We will acknowledge the report, keep you updated while we fix it, and credit you in the advisory unless you ask us not to.

## Scope

In scope:

- The REST API, including admin authentication and input validation
- Webhook signing, delivery and the SSRF guard on subscriber and document URLs
- The document registry (hash checks before a document is recorded)
- Notice integrity (canonical hashing and `/v1/notices/verify`)
- The keeper's handling of its signing key

Out of scope: the contracts (report in [rollbook-contracts](https://github.com/rollbookz/rollbook-contracts/security/policy)), the test assets (they have no value), and denial of service against the public testnet RPC.

## Known trust assumptions

- The backend is not a source of truth. Every amount it reports can be checked against the contracts, and the desk reads positions from chain.
- The admin token controls webhook subscriptions only. It cannot move funds.
- The keeper key can roll repos and open margin calls the agreement already permits. It cannot move collateral or cash.
