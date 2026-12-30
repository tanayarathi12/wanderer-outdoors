-- Scoped test-only credential. No production booking/content/auth changes.
begin;
create schema if not exists wo_sandbox_private;
revoke all on schema wo_sandbox_private from public, anon, authenticated;
create table if not exists wo_sandbox_private.credential (
  singleton boolean primary key default true check (singleton),
  token_hash bytea not null check (octet_length(token_hash) = 32)
);
alter table wo_sandbox_private.credential enable row level security;
revoke all on table wo_sandbox_private.credential from public, anon, authenticated;

create or replace function public.wo_razorpay_sandbox_rpc(
  p_token text, p_method text, p_query jsonb, p_data jsonb
) returns setof public.wo_razorpay_sandbox
language plpgsql security definer set search_path = ''
as $fn$
begin
  if p_token is null or p_token !~ '^[a-f0-9]{96}$'
     or not exists(select 1 from wo_sandbox_private.credential c
                   where c.token_hash = pg_catalog.sha256(pg_catalog.convert_to(p_token,'UTF8'))) then
    raise exception 'Sandbox access denied' using errcode='42501';
  end if;
  if p_method not in ('GET','POST','PATCH') or p_query is null
     or jsonb_typeof(p_query) <> 'object' then
    raise exception 'Invalid sandbox action' using errcode='22023';
  end if;
  if p_method = 'POST' then
    return query insert into public.wo_razorpay_sandbox
      (ref,tester,trip_id,trip_title,plan,participants,total_paise,due_paise,currency,status)
    values ((p_data->>'ref')::uuid,(p_data->>'tester')::uuid,
      left(p_data->>'trip_id',200),left(p_data->>'trip_title',200),
      p_data->>'plan',(p_data->>'participants')::integer,
      (p_data->>'total_paise')::bigint,(p_data->>'due_paise')::bigint,'INR','creating')
    returning *;
    return;
  end if;
  if p_method = 'GET' then
    if not (p_query ? 'ref' or p_query ? 'link_id' or p_query ? 'tester') then
      raise exception 'Missing sandbox filter' using errcode='22023';
    end if;
    return query select l.* from public.wo_razorpay_sandbox l
      where (not (p_query ? 'ref') or l.ref::text = substr(p_query->>'ref',4))
        and (not (p_query ? 'link_id') or l.link_id = substr(p_query->>'link_id',4))
        and (not (p_query ? 'tester') or l.tester::text = substr(p_query->>'tester',4))
      order by l.created_at desc
      limit case when p_query->>'limit' = '30' then 30 else 1 end;
    return;
  end if;
  -- Only a single specified reference can be modified; immutable quote fields cannot be changed.
  if not (p_query ? 'ref') or p_query->>'ref' not like 'eq.%'
     or p_data is null or jsonb_typeof(p_data) <> 'object'
     or p_data->>'status' is null then
    raise exception 'Invalid sandbox update' using errcode='22023';
  end if;
  return query update public.wo_razorpay_sandbox l set
    status = p_data->>'status',
    link_id = coalesce(l.link_id,p_data->>'link_id'),
    payment_id = coalesce(l.payment_id,p_data->>'payment_id'),
    checkout_url = coalesce(l.checkout_url,p_data->>'checkout_url'),
    captured_paise = coalesce((p_data->>'captured_paise')::bigint,l.captured_paise),
    refunded_paise = coalesce((p_data->>'refunded_paise')::bigint,l.refunded_paise),
    updated_at = now()
  where l.ref::text = substr(p_query->>'ref',4)
    and (not (p_query ? 'status') or
      p_query->>'status' = 'eq.' || l.status or
      (p_query->>'status' = 'in.(pending,expired,cancelled)' and l.status in ('pending','expired','cancelled')))
    and (not (p_query ? 'payment_id') or
      (p_query->>'payment_id' = 'is.null' and l.payment_id is null) or
      p_query->>'payment_id' = 'eq.' || l.payment_id)
    and (not (p_query ? 'refunded_paise') or p_query->>'refunded_paise' = 'eq.' || l.refunded_paise::text)
    and (
      (l.status='creating' and p_data->>'status' in ('pending','creation_uncertain'))
      or (l.status='pending' and p_data->>'status' in ('expired','cancelled','paid'))
      or (l.status in ('expired','cancelled') and p_data->>'status'='paid')
      or (l.status in ('paid','partially_refunded','refunded') and p_data->>'status' in ('partially_refunded','refunded')
         and (p_data->>'refunded_paise')::bigint > l.refunded_paise)
    )
  returning l.*;
end;
$fn$;
revoke all on function public.wo_razorpay_sandbox_rpc(text,text,jsonb,jsonb) from public, anon, authenticated;
grant execute on function public.wo_razorpay_sandbox_rpc(text,text,jsonb,jsonb) to anon;
commit;
