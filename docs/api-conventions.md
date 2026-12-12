# API conventions

Rules that hold across every endpoint. The endpoint list is in the [README](../README.md); this page is what a client needs to know to call them well.

## Amounts and times

- **Amounts are decimal strings** in the token's smallest unit, because the contracts use `i128` and a JSON number cannot hold one. `"1000000000"` of a 7-decimal token is 100. Every asset in a response carries its `decimals`.
- **Prices have 18 decimals**: `1.00` is `"1000000000000000000"`.
- **Ids are numbers.** Repo and agreement ids are small integers, and are returned as JSON numbers.
- **Chain times are Unix seconds** (numbers). Times the backend records itself (`created_at`, `issued_at`) are ISO 8601 strings in UTC.
- **Stellar addresses** are `G...` accounts or `C...` contracts. A query parameter that should be one is validated: a malformed one is a `400`, not an empty list.

## Errors

Every error is JSON with an `error` field. The status code says what kind.

| Status | Body | Means |
| --- | --- | --- |
| `400` | `{"error":"invalid_request","issues":[{"path","message"}]}` | the request did not validate. `path` names the field, for example `status.0` for the first entry of a list. Also used for a refused document or webhook URL, with just `error` |
| `401` | `{"error":"unauthorized"}` | the admin token is missing or wrong |
| `404` | `{"error":"unknown repo"}` | no such id. An unknown path answers `{"error":"not_found","path"}` |
| `409` | `{"error":"contract_error","method","code","name"}` | the contract refused the call. `code` and `name` are from its [error codes](https://github.com/rollbookz/rollbook-contracts/blob/main/docs/errors.md). Other `409`s have only an `error` message, for example asking for the exposure of a closed repo |
| `413` | `{"error":"document is larger than N bytes"}` | an uploaded or fetched document is over `ROLLBOOK_MAX_DOCUMENT_BYTES` |
| `422` | `{"error":"... does not match the on-chain hash ..."}` | a document or confirmation hashed to something other than what is on chain. Nothing was stored |
| `429` | `{"error":"rate_limited","retry_after_secs":N}` | too many requests from this address. Also sent as `Retry-After` |
| `500` | `{"error":"internal_error","request_id"}` | a bug or an outage. Quote the `request_id` |
| `502` | `{"error":"could not fetch the document: ..."}` | the document URL could not be fetched |
| `503` | `{"error":"admin endpoints are disabled: ..."}` | `ROLLBOOK_ADMIN_TOKEN` is not set. `/health/ready` also answers `503` when a check fails |

## Authentication

Read endpoints and the document and notice tools are open. Webhook management needs `Authorization: Bearer <ROLLBOOK_ADMIN_TOKEN>`. The token controls webhooks only; it cannot move funds. CORS allows the origins in `ROLLBOOK_CORS_ORIGINS`, and exposes `X-Request-Id` and `Retry-After` to browsers.

## Headers

Every response carries `X-Content-Type-Options: nosniff` and `Cache-Control: no-store`, because the data is live chain state.

## Request ids

Every response has `X-Request-Id`. Send your own (up to 64 characters of letters, digits, `.`, `_`, `-`) to find the request in the backend's logs; otherwise a UUID is generated.

## Limits

- The unauthenticated `POST` endpoints are limited per client address (`ROLLBOOK_RATE_LIMIT_PER_MIN`, default 60). Reads and the webhook admin routes are not.
- List endpoints return everything that matches, newest first, except `/v1/events`, `/v1/notices` and `/v1/keeper`, which take a `limit` (default 100, at most 500). There is no pagination cursor yet.
- Documents and confirmations are sent as raw bytes (`application/octet-stream` or `application/pdf`), because the SHA-256 is taken over exactly what was signed. Do not wrap them in JSON.

## Filtering

| Parameter | On | Notes |
| --- | --- | --- |
| `account` | repos, agreements, notices, exposure | a Stellar address; matches either party |
| `status` | repos | comma list of `Proposed`, `Active`, `Closed`, `Cancelled`, `Defaulted` |
| `kind` | notices | comma list of [notice kinds](integration.md#notice-kinds) |
| `since`, `until` | notices | ISO timestamps. `since` is inclusive, `until` exclusive |
| `repo_id`, `action`, `status` | keeper log | `status` is `succeeded` or `failed` |
