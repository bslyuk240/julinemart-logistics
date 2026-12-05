-- App-exclusive participation for treasure hunts (additive).
--   app_participation_mode: off (today's behaviour), recommend (gateway shown
--   as a suggestion, browser play still allowed) or require (play only from
--   an allowed app environment). 'recommend' is the fallback if Play policy
--   on install incentives rules out 'require' for a prize campaign.
--   reference_code: short public code a customer types into the app to find
--   the hunt again after installing (no shared browser storage needed).
--   Identifies the campaign only.

alter table campaigns
  add column if not exists app_participation_mode text not null default 'off',
  add column if not exists allowed_app_environments text[] not null
    default array['android_native', 'android_pwa', 'ios_pwa']::text[],
  add column if not exists reference_code text;

alter table campaigns
  add constraint campaigns_app_participation_mode_check
    check (app_participation_mode in ('off', 'recommend', 'require')),
  add constraint campaigns_allowed_app_environments_check
    check (allowed_app_environments <@ array['android_native', 'android_pwa', 'ios_pwa', 'desktop_pwa']::text[]),
  add constraint campaigns_app_environments_nonempty
    check (app_participation_mode <> 'require' or cardinality(allowed_app_environments) > 0);

-- 6 characters, no 0/O/1/I/L so it survives being read aloud or retyped.
create or replace function campaign_new_reference_code()
returns text language sql volatile as $$
  select string_agg(substr('ABCDEFGHJKMNPQRSTUVWXYZ23456789', 1 + floor(random() * 31)::int, 1), '')
  from generate_series(1, 6);
$$;

update campaigns set reference_code = campaign_new_reference_code() where reference_code is null;
alter table campaigns alter column reference_code set default campaign_new_reference_code();
create unique index if not exists campaigns_reference_code_key on campaigns (reference_code);

-- Fairness: once a hunt is published/started the policy can only be relaxed
-- (to off/recommend), never tightened or re-scoped. The code never changes.
create or replace function th_lock_participation_policy()
returns trigger language plpgsql as $$
begin
  if new.reference_code is distinct from old.reference_code then
    raise exception 'reference_code cannot be changed' using errcode = 'P0001';
  end if;
  if (old.status not in ('draft', 'scheduled') or (old.start_date is not null and old.start_date <= now()))
     and new.app_participation_mode = 'require'
     and (old.app_participation_mode is distinct from 'require'
          or new.allowed_app_environments is distinct from old.allowed_app_environments) then
    raise exception 'participation_policy_locked: the app requirement cannot be added or changed after the hunt is published'
      using errcode = 'P0001';
  end if;
  return new;
end;
$$;

create trigger campaigns_participation_policy_lock
  before update of app_participation_mode, allowed_app_environments, reference_code on campaigns
  for each row execute function th_lock_participation_policy();

-- Where each player joined from (best-effort client signal, for reporting).
alter table treasure_hunt_participants add column if not exists app_environment text;
