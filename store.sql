create table if not exists public.store_checkouts (
  token text primary key,
  start_code text unique not null,
  plan_days integer not null,
  amount integer not null,
  telegram_id bigint,
  order_id text unique,
  payment_id text unique,
  invite text unique,
  invite_until timestamptz,
  notified boolean not null default false,
  created_at timestamptz not null default now(),
  expires_at timestamptz
);
alter table public.store_checkouts enable row level security;
revoke all on public.store_checkouts from anon, authenticated;
grant select, insert, update on public.store_checkouts to service_role;

create or replace function public.activate_store_orders(buyer bigint)
returns void language plpgsql set search_path = public as $$
declare
  deadline timestamptz;
  purchase record;
begin
  perform pg_advisory_xact_lock(buyer);
  select greatest(now(),
    (select max(expires_at) from store_checkouts where telegram_id = buyer),
    (select max(expires_at) from telegram_subscriptions
      where telegram_user_id = buyer and status = 'active'))
    into deadline;
  for purchase in select token, plan_days from store_checkouts
    where telegram_id = buyer and payment_id is not null and expires_at is null
    order by created_at, token for update
  loop
    deadline := deadline + make_interval(secs => purchase.plan_days * 86400);
    update store_checkouts set expires_at = deadline where token = purchase.token;
  end loop;
end;
$$;
revoke execute on function public.activate_store_orders(bigint) from public, anon, authenticated;
grant execute on function public.activate_store_orders(bigint) to service_role;
