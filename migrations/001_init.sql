-- Rollbook backend schema.
--
-- Token amounts are i128 on chain and are stored as numeric(39,0). The chain
-- is the source of truth: the agreements and repos tables are snapshots read
-- from contract state, refreshed whenever an event touches them.

create table indexer_state (
  key text primary key,
  value jsonb not null,
  updated_at timestamptz not null default now()
);

-- Every event the repo contract published, as decoded from the contract spec.
create table chain_events (
  id text primary key,                 -- RPC event id (ordered)
  ledger integer not null,
  ledger_closed_at timestamptz not null,
  tx_hash text not null,
  contract_id text not null,
  name text not null,
  subject_id bigint,                   -- repo or agreement id, when the event has one
  data jsonb not null,
  inserted_at timestamptz not null default now()
);
create index chain_events_subject on chain_events (name, subject_id);
create index chain_events_ledger on chain_events (ledger);

create table agreements (
  id bigint primary key,
  party_a text not null,
  party_b text not null,
  kind text not null,                  -- Gmra2011 | Mra1996
  status text not null,                -- Proposed | Active | Terminated
  document_hash text not null,         -- hex SHA-256 anchored on chain
  margin_deadline_secs bigint not null,
  repurchase_grace_secs bigint not null,
  proposed_at bigint not null,
  signed_at bigint not null,
  synced_at timestamptz not null default now()
);
create index agreements_parties on agreements (party_a, party_b);

-- Where the executed agreement lives off chain, recorded only after the
-- document's SHA-256 was checked against the on-chain hash.
create table agreement_documents (
  agreement_id bigint primary key references agreements (id),
  document_hash text not null,
  location text not null,              -- URL or document-management reference
  media_type text,
  size_bytes bigint not null,
  filename text,
  verified_via text not null check (verified_via in ('upload', 'url')),
  verified_at timestamptz not null default now()
);

create table repos (
  id bigint primary key,
  agreement_id bigint not null,
  seller text not null,
  buyer text not null,
  proposer text not null,
  kind text not null,                  -- Fixed | Open | Rolling
  status text not null,                -- Proposed | Active | Closed | Cancelled | Defaulted
  cash_asset text not null,
  principal numeric(39, 0) not null,
  rate_bps integer not null,
  day_count text not null,
  collateral_asset text not null,
  collateral_units numeric(39, 0) not null,
  cash_margin numeric(39, 0) not null,
  margin_method text not null,
  margin_bps integer not null,
  min_transfer numeric(39, 0) not null,
  term_secs bigint not null,
  notice_secs bigint not null,
  max_rolls integer not null,
  early_termination boolean not null,
  confirmation_hash text not null,
  expires_at bigint not null,
  created_at bigint not null,
  opened_at bigint not null,
  accrual_start bigint not null,
  maturity bigint not null,
  roll_count integer not null,
  rolling_stopped boolean not null,
  closed_at bigint not null,
  margin_call jsonb,                   -- outstanding MarginCall, if any
  substitution jsonb,                  -- PendingSubstitution, if any
  close_out jsonb,                     -- CloseOut record after a default
  synced_at timestamptz not null default now()
);
create index repos_seller on repos (seller);
create index repos_buyer on repos (buyer);
create index repos_status on repos (status);

-- Trade confirmations whose SHA-256 matched the repo's confirmation_hash.
create table repo_confirmations (
  repo_id bigint primary key references repos (id),
  confirmation_hash text not null,
  body text not null,
  verified_at timestamptz not null default now()
);

-- Valuations taken by the keeper from the contract's own `exposure` view.
create table valuations (
  id bigserial primary key,
  repo_id bigint not null references repos (id),
  observed_at timestamptz not null default now(),
  repurchase_price numeric(39, 0) not null,
  price numeric(39, 0) not null,
  price_timestamp bigint not null,
  market_value numeric(39, 0) not null,
  adjusted_value numeric(39, 0) not null,
  cash_margin numeric(39, 0) not null,
  exposure numeric(39, 0) not null,
  units_to_cure numeric(39, 0) not null
);
create index valuations_repo on valuations (repo_id, observed_at desc);

-- Notices to the parties (margin calls, repurchase dates, defaults...).
create table notices (
  id uuid primary key default gen_random_uuid(),
  kind text not null,
  repo_id bigint,
  agreement_id bigint,
  recipients text[] not null,          -- Stellar accounts the notice is addressed to
  payload jsonb not null,
  body_text text not null,
  sha256 text not null,                -- of the canonical JSON payload
  dedupe_key text not null unique,
  created_at timestamptz not null default now()
);
create index notices_repo on notices (repo_id);
create index notices_recipients on notices using gin (recipients);

-- Domain events waiting to be fanned out to webhook subscriptions.
create table outbox (
  id uuid primary key default gen_random_uuid(),
  type text not null,
  accounts text[] not null default '{}',
  payload jsonb not null,
  created_at timestamptz not null default now(),
  fanned_out_at timestamptz
);
create index outbox_pending on outbox (created_at) where fanned_out_at is null;

create table webhook_subscriptions (
  id uuid primary key default gen_random_uuid(),
  url text not null,
  secret text not null,
  event_types text[] not null default '{}',   -- empty: every type
  accounts text[] not null default '{}',      -- empty: every account
  description text,
  active boolean not null default true,
  created_at timestamptz not null default now()
);

create table webhook_deliveries (
  id bigserial primary key,
  subscription_id uuid not null references webhook_subscriptions (id) on delete cascade,
  outbox_id uuid not null references outbox (id),
  status text not null default 'pending' check (status in ('pending', 'delivered', 'failed')),
  attempts integer not null default 0,
  next_attempt_at timestamptz not null default now(),
  last_status_code integer,
  last_error text,
  delivered_at timestamptz,
  created_at timestamptz not null default now(),
  unique (subscription_id, outbox_id)
);
create index webhook_deliveries_due on webhook_deliveries (next_attempt_at) where status = 'pending';

-- What the keeper did, for the operator's audit trail.
create table keeper_actions (
  id bigserial primary key,
  action text not null,
  repo_id bigint,
  asset text,
  status text not null check (status in ('succeeded', 'failed')),
  tx_hash text,
  detail jsonb,
  created_at timestamptz not null default now()
);
create index keeper_actions_repo on keeper_actions (repo_id, created_at desc);
