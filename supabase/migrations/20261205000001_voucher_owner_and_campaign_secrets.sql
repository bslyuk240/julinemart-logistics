-- Campaign/voucher security gaps (Dec 2026)
--   1. Account-bound vouchers: campaign_vouchers.owner_customer_id
--   2. campaigns.secret_code was readable by anyone (anon "Public can read
--      active campaigns" + authenticated using(true)). The secret now lives in
--      campaign_secrets, readable only by admins and the service role.

-- ── 1. Voucher owner ─────────────────────────────────────────────────────────
alter table public.campaign_vouchers
  add column if not exists owner_customer_id uuid null references public.customers(id) on delete set null;
create index if not exists campaign_vouchers_owner_customer_id_idx
  on public.campaign_vouchers(owner_customer_id) where owner_customer_id is not null;

-- ── 2. Campaign secrets ──────────────────────────────────────────────────────
create table if not exists public.campaign_secrets (
  campaign_id uuid primary key references public.campaigns(id) on delete cascade,
  secret_code text not null,
  updated_at timestamptz not null default now()
);
alter table public.campaign_secrets enable row level security;
revoke all on public.campaign_secrets from anon;

drop policy if exists campaign_secrets_admin_all on public.campaign_secrets;
create policy campaign_secrets_admin_all on public.campaign_secrets
  for all to authenticated
  using (exists (select 1 from public.users u where u.id = auth.uid() and u.role = 'admin'))
  with check (exists (select 1 from public.users u where u.id = auth.uid() and u.role = 'admin'));

insert into public.campaign_secrets (campaign_id, secret_code)
select id, secret_code from public.campaigns
where nullif(btrim(secret_code), '') is not null
on conflict (campaign_id) do update set secret_code = excluded.secret_code, updated_at = now();

-- Every existing writer (admin Giveaways page, public-api giveaway create/update)
-- still sends campaigns.secret_code. Divert it into campaign_secrets so the
-- publicly readable row never holds it.
create or replace function public.campaigns_divert_secret_code()
returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if nullif(btrim(new.secret_code), '') is not null then
    if tg_op = 'INSERT' then
      -- the campaigns row does not exist yet; finish in the AFTER trigger
      return new;
    end if;
    insert into public.campaign_secrets (campaign_id, secret_code)
    values (new.id, btrim(new.secret_code))
    on conflict (campaign_id) do update set secret_code = excluded.secret_code, updated_at = now();
  end if;
  new.secret_code := null;
  return new;
end;
$$;

create or replace function public.campaigns_divert_secret_code_after_insert()
returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if nullif(btrim(new.secret_code), '') is not null then
    insert into public.campaign_secrets (campaign_id, secret_code)
    values (new.id, btrim(new.secret_code))
    on conflict (campaign_id) do update set secret_code = excluded.secret_code, updated_at = now();
    update public.campaigns set secret_code = null where id = new.id;
  end if;
  return null;
end;
$$;

revoke all on function public.campaigns_divert_secret_code() from public, anon, authenticated;
revoke all on function public.campaigns_divert_secret_code_after_insert() from public, anon, authenticated;

drop trigger if exists campaigns_divert_secret_code on public.campaigns;
create trigger campaigns_divert_secret_code
  before insert or update of secret_code on public.campaigns
  for each row execute function public.campaigns_divert_secret_code();

drop trigger if exists campaigns_divert_secret_code_after_insert on public.campaigns;
create trigger campaigns_divert_secret_code_after_insert
  after insert on public.campaigns
  for each row execute function public.campaigns_divert_secret_code_after_insert();

update public.campaigns set secret_code = null where secret_code is not null;
