-- Isolated sandbox ledger. No production booking, content or auth rows changed.
-- Run only after review. No payment is possible by running this SQL.
begin;
create table if not exists public.wo_razorpay_sandbox (
  ref uuid primary key,
  tester uuid not null,
  trip_id text not null,
  trip_title text not null,
  plan text not null check (plan in ('full','advance')),
  participants integer not null check (participants between 1 and 100),
  total_paise bigint not null check (total_paise > 0),
  due_paise bigint not null check (due_paise > 0 and due_paise <= total_paise),
  currency text not null default 'INR' check (currency = 'INR'),
  status text not null default 'creating' check (status in ('creating','pending','paid','expired','cancelled','creation_uncertain','refunded','partially_refunded')),
  link_id text unique,
  payment_id text unique,
  checkout_url text,
  captured_paise bigint not null default 0 check (captured_paise >= 0 and captured_paise <= due_paise),
  refunded_paise bigint not null default 0 check (refunded_paise >= 0 and refunded_paise <= captured_paise),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (status not in ('paid','refunded','partially_refunded') or (payment_id is not null and link_id is not null and captured_paise=due_paise))
);
alter table public.wo_razorpay_sandbox enable row level security;
-- Deny direct browser access, even for signed-in users. Server verifies identity and scope.
revoke all on table public.wo_razorpay_sandbox from public, anon, authenticated;
grant select, insert, update on table public.wo_razorpay_sandbox to service_role;
commit;
