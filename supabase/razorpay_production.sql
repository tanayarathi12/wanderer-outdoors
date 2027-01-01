-- Production booking gateway, additive migration. No customer data copied or deleted.
-- The live secret is not in this file; the credential table is empty on first install.
begin;
alter table public.bookings
 add column if not exists payment_provider text,
 add column if not exists payment_plan text,
 add column if not exists payment_total_paise bigint,
 add column if not exists payment_due_paise bigint,
 add column if not exists payment_received_paise bigint,
 add column if not exists payment_refunded_paise bigint,
 add column if not exists payment_link_id text,
 add column if not exists payment_id text;
create unique index if not exists wo_gateway_ref_unique on public.bookings(ref) where payment_provider='razorpay';
create unique index if not exists wo_gateway_payment_unique on public.bookings(payment_id) where payment_provider='razorpay' and payment_id is not null;
create schema if not exists wo_live_private;
revoke all on schema wo_live_private from public, anon, authenticated;
create table if not exists wo_live_private.credential (
 singleton boolean primary key default true check(singleton),
 token_hash bytea not null check(octet_length(token_hash)=32)
);
alter table wo_live_private.credential enable row level security;
revoke all on table wo_live_private.credential from public, anon, authenticated;
create table if not exists wo_live_private.payment (
 ref uuid primary key,
 booking_id uuid unique not null references public.bookings(id),
 access_hash bytea not null check(octet_length(access_hash)=32),
 ip_hash bytea not null check(octet_length(ip_hash)=32),
 trip_key text not null,
 plan text not null check(plan in ('full','advance')),
 participants integer not null check(participants between 1 and 100),
 total_paise bigint not null check(total_paise between 100 and 50000000),
 due_paise bigint not null check(due_paise between 100 and total_paise),
 currency text not null default 'INR' check(currency='INR'),
 status text not null default 'creating' check(status in ('creating','pending','creation_uncertain','paid','expired','cancelled','partially_refunded','refunded')),
 link_id text unique, checkout_url text, payment_id text unique,
 captured_paise bigint not null default 0 check(captured_paise in (0,due_paise)),
 refunded_paise bigint not null default 0 check(refunded_paise between 0 and captured_paise),
 created_at timestamptz not null default now(), updated_at timestamptz not null default now()
);
alter table wo_live_private.payment enable row level security;
revoke all on table wo_live_private.payment from public, anon, authenticated;
create index if not exists wo_live_payment_ip_created on wo_live_private.payment(ip_hash,created_at);
create index if not exists wo_live_payment_created on wo_live_private.payment(created_at);
-- Browser clients (including administrators) cannot alter verified provider fields.
-- The RPC executes as its owner; regular manual records retain existing rules.
create or replace function public.wo_guard_gateway_booking()
returns trigger language plpgsql set search_path='' as $$
begin
 if current_user in ('anon','authenticated') then
  if TG_OP='DELETE' then
   if old.payment_provider='razorpay' then raise exception 'Gateway record cannot be deleted through the browser'; end if;
   return old;
  end if;
  if TG_OP='INSERT' then
   if new.payment_provider is not null or new.payment_plan is not null or new.payment_total_paise is not null or new.payment_due_paise is not null or new.payment_received_paise is not null or new.payment_refunded_paise is not null or new.payment_link_id is not null or new.payment_id is not null then
    raise exception 'Gateway fields are server-owned';
   end if;
  elsif old.payment_provider='razorpay' or new.payment_provider is not null then
   if (new.payment_provider,new.payment_plan,new.payment_total_paise,new.payment_due_paise,new.payment_received_paise,new.payment_refunded_paise,new.payment_link_id,new.payment_id,new.payment_status,new.ref,new.special_req,new.source,new.trip_title,new.trip_kind,new.travel_date,new.people,new.trip_id)
      is distinct from (old.payment_provider,old.payment_plan,old.payment_total_paise,old.payment_due_paise,old.payment_received_paise,old.payment_refunded_paise,old.payment_link_id,old.payment_id,old.payment_status,old.ref,old.special_req,old.source,old.trip_title,old.trip_kind,old.travel_date,old.people,old.trip_id) then
    raise exception 'Gateway payment and booking snapshot are server-owned';
   end if;
   if new.status='confirmed' and new.status is distinct from old.status and old.payment_status not in ('Paid','Advance paid') then raise exception 'Payment must be verified before confirming'; end if;
  end if;
 end if;
 return new;
end;
$$;
drop trigger if exists wo_guard_gateway_booking on public.bookings;
create trigger wo_guard_gateway_booking before insert or update or delete on public.bookings for each row execute function public.wo_guard_gateway_booking();
-- No generic SQL, no service-role key. A hashed capability grants only these actions.
create or replace function public.wo_razorpay_live_rpc(p_token text,p_action text,p_data jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
 r wo_live_private.payment%rowtype;
 v_ref uuid; v_id uuid; v_status text; v_bookref text; v_new boolean:=false;
begin
 if p_token is null or p_token !~ '^[a-f0-9]{96}$' or not exists
  (select 1 from wo_live_private.credential c where c.token_hash=pg_catalog.sha256(pg_catalog.convert_to(p_token,'UTF8'))) then
  raise exception 'Gateway access denied' using errcode='42501';
 end if;
 if p_action='health' then return '{"ready":true}'::jsonb; end if;
 if p_action='by_link' then
  select * into r from wo_live_private.payment where link_id=p_data->>'link_id';
 elsif p_action='by_payment' then
  select * into r from wo_live_private.payment where payment_id=p_data->>'payment_id';
 else
  v_ref := (p_data->>'ref')::uuid;
  select * into r from wo_live_private.payment where ref=v_ref;
 end if;
 if p_action='reserve' then
  -- Repeated/parallel requests are serialized; only the first makes a provider call.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('wo_live_booking_reserve'));
  select * into r from wo_live_private.payment where ref=v_ref;
  if found then
   if r.access_hash <> pg_catalog.decode(p_data->>'access_hash','hex') then raise exception 'Gateway reference unavailable'; end if;
  else
   if (select count(*) from wo_live_private.payment where ip_hash=pg_catalog.decode(p_data->>'ip_hash','hex') and created_at>now()-interval '15 minutes')>=8
    or (select count(*) from wo_live_private.payment where created_at>now()-interval '1 hour')>=100 then raise exception 'Too many booking attempts' using errcode='P0001'; end if;
   v_bookref := 'WO-'||pg_catalog.to_char(now(),'YYYY')||'-'||pg_catalog.upper(pg_catalog.replace(v_ref::text,'-',''));
   insert into public.bookings(ref,name,age,email,phone,whatsapp,trip_kind,trip_title,travel_date,people,special_req,payment_status,status,source,payment_provider,payment_plan,payment_total_paise,payment_due_paise,payment_received_paise,payment_refunded_paise)
   values(v_bookref,p_data->>'name',p_data->>'age',p_data->>'email',p_data->>'phone',p_data->>'phone',p_data->>'trip_kind',p_data->>'trip_title',p_data->>'travel_date',p_data->>'participants',
    'Payment: Razorpay · '|| (p_data->>'plan') || ' | Batch: ' || (p_data->>'batch') || ' | PackageID: ' || (p_data->>'trip_key') || ' | Notes: ' || coalesce(p_data->>'notes',''),
    'Pending','new','web','razorpay',p_data->>'plan',(p_data->>'total_paise')::bigint,(p_data->>'due_paise')::bigint,0,0) returning id into v_id;
   insert into wo_live_private.payment(ref,booking_id,access_hash,ip_hash,trip_key,plan,participants,total_paise,due_paise)
   values(v_ref,v_id,pg_catalog.decode(p_data->>'access_hash','hex'),pg_catalog.decode(p_data->>'ip_hash','hex'),p_data->>'trip_key',p_data->>'plan',(p_data->>'participants')::int,(p_data->>'total_paise')::bigint,(p_data->>'due_paise')::bigint) returning * into r;
   v_new:=true;
  end if;
 elsif p_action in ('get','status','by_link','by_payment') then
  if r.ref is null then return null; end if;
  if p_action='status' and r.access_hash<>pg_catalog.decode(p_data->>'access_hash','hex') then return null; end if;
 elsif p_action in ('attach','uncertain','reconcile') then
  select * into r from wo_live_private.payment where ref=v_ref for update;
  if r.ref is null then return null; end if;
  if p_action='attach' and r.status in ('creating','creation_uncertain') and r.link_id is null then
   if p_data->>'link_id' !~ '^plink_[A-Za-z0-9]{8,40}$' or p_data->>'checkout_url' !~ '^https://rzp[.]io/' then raise exception 'Invalid provider link'; end if;
   update wo_live_private.payment set status='pending',link_id=p_data->>'link_id',checkout_url=p_data->>'checkout_url',updated_at=now() where ref=v_ref returning * into r;
  elsif p_action='uncertain' and r.status='creating' then
   update wo_live_private.payment set status='creation_uncertain',updated_at=now() where ref=v_ref returning * into r;
  elsif p_action='reconcile' then
   v_status:=p_data->>'status';
   if v_status='paid' and r.status in ('pending','expired','cancelled') and r.payment_id is null and p_data->>'payment_id' ~ '^pay_[A-Za-z0-9]{8,40}$' then
    update wo_live_private.payment set status='paid',payment_id=p_data->>'payment_id',captured_paise=due_paise,updated_at=now() where ref=v_ref returning * into r;
   elsif v_status in ('expired','cancelled') and r.status='pending' then
    update wo_live_private.payment set status=v_status,updated_at=now() where ref=v_ref returning * into r;
   elsif v_status in ('partially_refunded','refunded') and r.payment_id=p_data->>'payment_id' and r.status in ('paid','partially_refunded','refunded') and (p_data->>'refunded_paise')::bigint>r.refunded_paise and (p_data->>'refunded_paise')::bigint<=r.captured_paise then
    update wo_live_private.payment set refunded_paise=(p_data->>'refunded_paise')::bigint,status=case when (p_data->>'refunded_paise')::bigint=captured_paise then 'refunded' else 'partially_refunded' end,updated_at=now() where ref=v_ref returning * into r;
   end if;
  end if;
  update public.bookings set
   payment_link_id=r.link_id,payment_id=r.payment_id,payment_received_paise=r.captured_paise,payment_refunded_paise=r.refunded_paise,
   payment_status=case r.status when 'paid' then case when r.plan='advance' then 'Advance paid' else 'Paid' end when 'refunded' then 'Refunded' when 'partially_refunded' then 'Partially refunded' when 'expired' then 'Expired' when 'cancelled' then 'Cancelled' when 'creation_uncertain' then 'Review required' else 'Pending' end
   where id=r.booking_id;
 else raise exception 'Invalid gateway action';
 end if;
 if r.ref is null then return null; end if;
 return (pg_catalog.to_jsonb(r)-'access_hash'-'ip_hash') || pg_catalog.jsonb_build_object('new',v_new,'booking_ref',(select b.ref from public.bookings b where b.id=r.booking_id));
end;
$$;
revoke all on function public.wo_razorpay_live_rpc(text,text,jsonb) from public, anon, authenticated;
grant execute on function public.wo_razorpay_live_rpc(text,text,jsonb) to anon;
commit;
