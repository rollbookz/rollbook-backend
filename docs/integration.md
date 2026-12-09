# Integrating with Rollbook

How a back-office or risk system consumes Rollbook: poll the REST API, or receive signed webhooks, and check that what it received is what was issued.

## Two ways to follow a repo

| | Polling | Webhooks |
| --- | --- | --- |
| Use when | you already run a scheduler | you want to react within seconds |
| Notices | `GET /v1/notices?since=<last poll>&kind=margin_call` | `notice.<kind>` events |
| Chain events | `GET /v1/events`, `GET /v1/repos/:id/events` | `chain.<event>` events |
| Miss one? | no, you ask for everything since your cursor | retried for almost 23 hours, then marked failed |

For polling, keep the `created_at` of the newest notice you handled and pass it as `since` next time. `since` is inclusive and `until` is exclusive, so two consecutive windows never overlap or leave a gap. Deduplicate on the notice `id`.

## Receiving webhooks

[`examples/webhook-receiver.mjs`](../examples/webhook-receiver.mjs) is a complete receiver in about 65 lines with no dependencies:

```sh
ROLLBOOK_WEBHOOK_SECRET=whsec_... node examples/webhook-receiver.mjs
```

Create the subscription with the admin token (see the README), then send yourself a `webhook.test` event with `POST /v1/webhooks/:id/test`. A receiver must:

1. **Verify the signature over the raw body**, before parsing it. `Rollbook-Signature: t=<unix>,v1=<hex>` with `v1 = HMAC-SHA256(secret, "<t>.<raw body>")`. Compare in constant time.
2. **Reject old timestamps.** More than five minutes from your clock is a replay.
3. **Deduplicate on the event `id`.** Delivery is at least once: a slow `2xx` can be retried.
4. **Answer `2xx` quickly** and do the work afterwards. Anything else is retried after 30 s, 2 min, 10 min, 30 min, 1 h, 3 h, 6 h and 12 h. Redirects are not followed.

A delivery looks like this (`data` for a notice is the notice itself):

```json
{
  "id": "5f0c…",
  "type": "notice.margin_call",
  "created_at": "2026-12-08T09:30:00.000Z",
  "data": { "notice_id": "…", "kind": "margin_call", "title": "…", "facts": { }, "body_text": "…", "sha256": "…" }
}
```

To take a receiver down for maintenance, pause it with `PATCH /v1/webhooks/:id` and `{"active": false}`. Deliveries already queued wait and go out on resume, but events issued while it is paused are not queued for it: poll `GET /v1/notices?since=` to catch up.

If a secret may have leaked, `POST /v1/webhooks/:id/rotate-secret` returns a new one (shown once) and keeps the subscription and its history. Update the receiver straight after: retries still pending are signed with the new secret.

## Checking a notice

Every notice carries a `sha256` of its canonical JSON: the payload with keys sorted at every level, bigints as decimal strings, no whitespace. The payload is the notice without `notice_id`, `body_text` and `sha256`. Two ways to check one:

- **Yourself.** Recompute the hash as `noticeIntact` does in the example. The desk does the same in the browser.
- **Ask the backend.** `POST /v1/notices/verify` with `{"payload": <the data object>}` returns the hash it computed, whether this backend issued a notice with that hash, and when. A notice someone altered, or invented, comes back with `issued_by_this_backend: false`.

The hash proves the notice was not changed after it was issued. It does not prove the facts are true: for that, check them against the contract (`GET /v1/repos/:id/exposure` reads the contract's own view, and every notice names the transaction it came from).

## Notice kinds

| Kind | Sent when | Governing clause (GMRA 2011 / MRA 1996) |
| --- | --- | --- |
| `agreement_proposed` | a master agreement is proposed to you | none |
| `repo_proposed` | a repo is proposed to you | none |
| `margin_call` | a margin call opens | para 4(a) / 4(a) |
| `margin_call_met` | the call is covered | none |
| `margin_call_overdue` | the deadline passes unmet | para 10 / 11 |
| `repurchase_date_approaching` | a repurchase date is within `ROLLBOOK_MATURITY_NOTICE_SECS` | none |
| `repurchase_overdue` | the repurchase date and grace period pass unpaid | para 10 / 11 |
| `termination_demanded` | a party demands termination of an open repo | para 3 / 3 |
| `substitution_requested` | the seller asks to swap collateral | para 8 / 9 |
| `default_closed_out` | the buyer closes out after an Event of Default | para 10 / 11 |

Notices that ask a party to act (`agreement_proposed`, `repo_proposed`, `margin_call`, `substitution_requested`) are skipped when the action has already happened by the time the backend sees the event, for example when it catches up on old events.
