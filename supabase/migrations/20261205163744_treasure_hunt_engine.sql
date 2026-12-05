-- Community Treasure Hunt — Campaign Engine kind #3.
-- Plan: docs/treasure-hunt-implementation-plan.md. Extends campaigns /
-- campaign_vouchers; does not replace the giveaway engine.
--
-- Security model: `campaigns` is readable by every signed-in customer (and an
-- anon policy covers active ones), so NOTHING secret lives on it. Answers,
-- participants, submissions and community contacts sit in tables with no
-- customer/anon policy. Customers reach them only through th_* RPCs, which
-- only service_role (the Netlify functions) can execute — except
-- th_public_status (anon) and th_disqualify (staff, checked via auth.uid()).

-- ── Widen whitelist CHECKs without restating their live value lists ─────────
-- Live lists may have grown outside tracked migrations, so read the current
-- definition, add the new value, and rebuild.
create or replace function pg_temp.widen_check(p_table regclass, p_conname text, p_column text, p_value text)
returns void language plpgsql as $$
declare
  v_def text;
  v_values text[];
begin
  select pg_get_constraintdef(oid) into v_def
  from pg_constraint where conrelid = p_table and conname = p_conname;
  if v_def is null then raise exception 'constraint % not found on %', p_conname, p_table; end if;
  select array_agg(m[1]) into v_values from regexp_matches(v_def, '''([^'']+)''', 'g') as m;
  if p_value = any (v_values) then return; end if;
  v_values := v_values || p_value;
  execute format('alter table %s drop constraint %I', p_table, p_conname);
  execute format('alter table %s add constraint %I check (%I = any (%L::text[]))', p_table, p_conname, p_column, v_values);
end;
$$;

select pg_temp.widen_check('campaigns', 'campaigns_campaign_kind_check', 'campaign_kind', 'treasure_hunt');
select pg_temp.widen_check('campaign_sections', 'campaign_sections_section_type_check', 'section_type', 'treasure_hunt');
select pg_temp.widen_check('email_templates', 'email_templates_type_check', 'type', 'treasure_hunt_winner');

-- ── campaigns: public-safe treasure hunt fields only ──────────────────────
alter table campaigns
  add column if not exists community_name text,
  add column if not exists treasure_hunt_prize_valid_days integer not null default 30,
  add column if not exists treasure_hunt_finalized_at timestamptz,
  add column if not exists treasure_hunt_result jsonb;

comment on column campaigns.community_name is 'Treasure hunt: partner community shown publicly (e.g. "Class of 2010 Alumni"). Contact details live in campaign_private_details.';
comment on column campaigns.treasure_hunt_prize_valid_days is 'Treasure hunt: days the minted winner voucher stays valid after finalisation.';
comment on column campaigns.treasure_hunt_result is 'Treasure hunt: public summary written once by th_finalize (counts, abbreviated winner name, reward status). No IDs or codes.';

-- Account-bound vouchers. The voucher-gaps work adds the same column and the
-- checkout enforcement; `if not exists` keeps either order of landing safe.
alter table campaign_vouchers
  add column if not exists owner_customer_id uuid references customers(id) on delete set null;

-- ── Staff-only campaign details (community contact) ───────────────────────
create table if not exists campaign_private_details (
  campaign_id uuid primary key references campaigns(id) on delete cascade,
  community_contact_name text,
  community_contact_phone text,
  community_contact_email text,
  notes text,
  updated_at timestamptz not null default now()
);
alter table campaign_private_details enable row level security;
create policy campaign_private_details_staff_all on campaign_private_details
  for all to authenticated
  using (exists (select 1 from users where id = auth.uid() and role in ('admin', 'manager', 'social_media_manager')))
  with check (exists (select 1 from users where id = auth.uid() and role in ('admin', 'manager', 'social_media_manager')));

-- ── Treasures (the answers) ───────────────────────────────────────────────
create table campaign_treasures (
  id uuid primary key default gen_random_uuid(),
  campaign_id uuid not null references campaigns(id) on delete cascade,
  product_id uuid not null references products(id),
  clue_text text not null check (length(trim(clue_text)) > 0),
  category_hint text,
  instructions text,
  sequence_position integer not null check (sequence_position > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (campaign_id, sequence_position)
);
comment on table campaign_treasures is 'Treasure hunt clues + correct product. product_id is the answer: never expose this table to customers/anon.';
create index idx_campaign_treasures_campaign on campaign_treasures(campaign_id, sequence_position);

alter table campaign_treasures enable row level security;
create policy campaign_treasures_staff_all on campaign_treasures
  for all to authenticated
  using (exists (select 1 from users where id = auth.uid() and role in ('admin', 'manager', 'social_media_manager')))
  with check (exists (select 1 from users where id = auth.uid() and role in ('admin', 'manager', 'social_media_manager')));

-- Clues lock once the hunt is live: editable only while the campaign is
-- draft/scheduled AND not yet started.
create or replace function th_lock_treasures()
returns trigger language plpgsql as $$
declare
  v_campaign campaigns;
begin
  select * into v_campaign from campaigns where id = coalesce(new.campaign_id, old.campaign_id);
  if not found then
    return coalesce(new, old); -- parent campaign being deleted (cascade)
  end if;
  if v_campaign.status not in ('draft', 'scheduled')
     or (v_campaign.start_date is not null and v_campaign.start_date <= now()) then
    raise exception 'treasures are locked once the hunt has started' using errcode = 'P0001';
  end if;
  if tg_op = 'UPDATE' then new.updated_at = now(); end if;
  return coalesce(new, old);
end;
$$;
create trigger campaign_treasures_lock
  before insert or update or delete on campaign_treasures
  for each row execute function th_lock_treasures();

-- ── Participants ──────────────────────────────────────────────────────────
create sequence if not exists treasure_hunt_completion_seq;

create table treasure_hunt_participants (
  id uuid primary key default gen_random_uuid(),
  campaign_id uuid not null references campaigns(id) on delete cascade,
  customer_id uuid not null references customers(id) on delete cascade,
  source text,
  marketing_opt_in boolean not null default false,
  started_at timestamptz not null default now(),
  current_position integer not null default 1,
  completed_at timestamptz,
  completion_seq bigint,
  correct_count integer,
  status text not null default 'in_progress' check (status in ('in_progress', 'completed', 'disqualified')),
  winner_status text not null default 'none' check (winner_status in ('none', 'provisional', 'confirmed')),
  winner_at timestamptz,
  disqualified_reason text,
  disqualified_by uuid references users(id),
  disqualified_at timestamptz,
  prize_voucher_id uuid references campaign_vouchers(id) on delete set null,
  notification_status text not null default 'none' check (notification_status in ('none', 'pending', 'sent', 'failed')),
  notification_attempts integer not null default 0,
  notification_error text,
  unique (campaign_id, customer_id)
);
comment on table treasure_hunt_participants is 'One row per customer per hunt. Holds lead/opt-in data — staff-only.';
comment on column treasure_hunt_participants.completion_seq is 'Global sequence taken at completion: server-side finishing order, used to pick the next winner after a disqualification.';

-- The one-winner guarantee: at most one provisional/confirmed per campaign.
create unique index uq_treasure_hunt_one_winner
  on treasure_hunt_participants(campaign_id)
  where winner_status in ('provisional', 'confirmed');
create index idx_th_participants_campaign_status on treasure_hunt_participants(campaign_id, status);
create index idx_th_participants_completion on treasure_hunt_participants(campaign_id, completion_seq) where status = 'completed';

alter table treasure_hunt_participants enable row level security;
create policy th_participants_staff_select on treasure_hunt_participants
  for select to authenticated
  using (exists (select 1 from users where id = auth.uid() and role in ('admin', 'manager')));

-- ── Submissions ───────────────────────────────────────────────────────────
create table treasure_hunt_submissions (
  id uuid primary key default gen_random_uuid(),
  participant_id uuid not null references treasure_hunt_participants(id) on delete cascade,
  treasure_id uuid not null references campaign_treasures(id) on delete cascade,
  submitted_product_id uuid not null references products(id),
  is_correct boolean not null,
  submitted_at timestamptz not null default now(),
  unique (participant_id, treasure_id)
);
alter table treasure_hunt_submissions enable row level security;
create policy th_submissions_staff_select on treasure_hunt_submissions
  for select to authenticated
  using (exists (select 1 from users where id = auth.uid() and role in ('admin', 'manager')));

-- ── Helpers ───────────────────────────────────────────────────────────────
create or replace function th_is_open(c campaigns)
returns boolean language sql stable as $$
  select c.campaign_kind = 'treasure_hunt'
     and c.status = 'active'
     and c.treasure_hunt_finalized_at is null
     and (c.start_date is null or c.start_date <= now())
     and c.end_date is not null and c.end_date > now();
$$;

create or replace function th_display_name(p_customer_id uuid)
returns text language sql stable security definer set search_path = public as $$
  select nullif(trim(initcap(coalesce(first_name, '')) || ' ' ||
         case when coalesce(last_name, '') <> '' then upper(left(last_name, 1)) || '.' else '' end), '')
  from customers where id = p_customer_id;
$$;

create or replace function th_total_clues(p_campaign_id uuid)
returns integer language sql stable as $$
  select count(*)::int from campaign_treasures where campaign_id = p_campaign_id;
$$;

-- Clue at ordinal position n (1-based) — positions may be non-contiguous.
create or replace function th_clue_at(p_campaign_id uuid, p_n integer)
returns campaign_treasures language sql stable as $$
  select * from campaign_treasures where campaign_id = p_campaign_id
  order by sequence_position offset greatest(p_n - 1, 0) limit 1;
$$;

-- ── Customer-facing RPCs (service_role only) ──────────────────────────────
create or replace function th_get_progress(p_campaign_id uuid, p_customer_id uuid)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  c campaigns;
  p treasure_hunt_participants;
  t campaign_treasures;
  v_total integer;
  v_out jsonb;
  v_code text;
begin
  select * into c from campaigns where id = p_campaign_id and campaign_kind = 'treasure_hunt';
  if not found then raise exception 'campaign_not_found' using errcode = 'P0002'; end if;
  v_total := th_total_clues(c.id);

  select * into p from treasure_hunt_participants where campaign_id = c.id and customer_id = p_customer_id;

  v_out := jsonb_build_object(
    'campaign_id', c.id, 'slug', c.slug, 'title', c.public_title,
    'ends_at', c.end_date, 'is_open', th_is_open(c),
    'finalized', c.treasure_hunt_finalized_at is not null,
    'total_clues', v_total, 'joined', p.id is not null);

  if p.id is null then return v_out; end if;

  v_out := v_out || jsonb_build_object(
    'status', p.status,
    'submitted_count', case when p.status = 'in_progress' then p.current_position - 1 else v_total end);

  if p.status = 'in_progress' and th_is_open(c) then
    t := th_clue_at(c.id, p.current_position);
    v_out := v_out || jsonb_build_object('clue', jsonb_build_object(
      'position', p.current_position, 'text', t.clue_text,
      'category_hint', t.category_hint, 'instructions', t.instructions));
  end if;

  -- Results only after closure; the voucher code only to its owner.
  if c.treasure_hunt_finalized_at is not null and p.status <> 'in_progress' then
    v_out := v_out || jsonb_build_object(
      'correct_count', p.correct_count,
      'answers', (
        select coalesce(jsonb_agg(jsonb_build_object('position', x.n, 'correct', coalesce(s.is_correct, false)) order by x.n), '[]'::jsonb)
        from (select id, row_number() over (order by sequence_position) n from campaign_treasures where campaign_id = c.id) x
        left join treasure_hunt_submissions s on s.treasure_id = x.id and s.participant_id = p.id),
      'is_winner', p.winner_status = 'confirmed');
    if p.winner_status = 'confirmed' and p.prize_voucher_id is not null then
      select code into v_code from campaign_vouchers where id = p.prize_voucher_id and owner_customer_id = p_customer_id;
      v_out := v_out || jsonb_build_object('voucher_code', v_code);
    end if;
  end if;

  return v_out;
end;
$$;

create or replace function th_join(p_campaign_id uuid, p_customer_id uuid, p_source text, p_marketing_opt_in boolean)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  c campaigns;
begin
  select * into c from campaigns where id = p_campaign_id;
  if not found or c.campaign_kind <> 'treasure_hunt' then raise exception 'campaign_not_found' using errcode = 'P0002'; end if;
  if not th_is_open(c) then raise exception 'campaign_not_open' using errcode = 'P0001'; end if;
  if th_total_clues(c.id) = 0 then raise exception 'campaign_not_ready' using errcode = 'P0001'; end if;
  if not exists (select 1 from customers where id = p_customer_id) then raise exception 'customer_not_found' using errcode = 'P0002'; end if;

  insert into treasure_hunt_participants (campaign_id, customer_id, source, marketing_opt_in)
  values (c.id, p_customer_id, left(p_source, 100), coalesce(p_marketing_opt_in, false))
  on conflict (campaign_id, customer_id) do update
    set marketing_opt_in = treasure_hunt_participants.marketing_opt_in or excluded.marketing_opt_in;

  -- Opt-in only ever grants promotions consent; leaving it unticked never revokes an existing preference.
  if coalesce(p_marketing_opt_in, false) then
    insert into customer_notification_prefs (customer_id, promotions, newsletter)
    values (p_customer_id, true, true)
    on conflict (customer_id) do update set promotions = true, newsletter = true, updated_at = now();
  end if;

  return th_get_progress(c.id, p_customer_id);
end;
$$;

create or replace function th_submit_answer(p_campaign_id uuid, p_customer_id uuid, p_position integer, p_product_id uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  c campaigns;
  p treasure_hunt_participants;
  t campaign_treasures;
  v_total integer;
  v_correct integer;
begin
  select * into c from campaigns where id = p_campaign_id;
  if not found or c.campaign_kind <> 'treasure_hunt' then raise exception 'campaign_not_found' using errcode = 'P0002'; end if;
  if not th_is_open(c) then raise exception 'campaign_not_open' using errcode = 'P0001'; end if;

  select * into p from treasure_hunt_participants
  where campaign_id = c.id and customer_id = p_customer_id
  for update;
  if not found then raise exception 'not_joined' using errcode = 'P0001'; end if;
  if p.status <> 'in_progress' then raise exception 'already_completed' using errcode = 'P0001'; end if;
  -- Answers go strictly in order: no skipping, and a replayed request for an earlier clue is rejected.
  if p_position is distinct from p.current_position then raise exception 'wrong_position' using errcode = 'P0001'; end if;
  if not exists (select 1 from products where id = p_product_id and status = 'published') then
    raise exception 'invalid_product' using errcode = 'P0001';
  end if;

  v_total := th_total_clues(c.id);
  t := th_clue_at(c.id, p.current_position);

  insert into treasure_hunt_submissions (participant_id, treasure_id, submitted_product_id, is_correct)
  values (p.id, t.id, p_product_id, t.product_id = p_product_id);

  if p.current_position < v_total then
    update treasure_hunt_participants set current_position = current_position + 1 where id = p.id;
    return th_get_progress(c.id, p_customer_id);
  end if;

  select count(*) filter (where is_correct) into v_correct
  from treasure_hunt_submissions where participant_id = p.id;

  update treasure_hunt_participants
  set status = 'completed', completed_at = now(),
      completion_seq = nextval('treasure_hunt_completion_seq'), correct_count = v_correct
  where id = p.id;

  if v_correct = v_total then
    begin
      -- First committed all-correct finisher takes the slot; a concurrent
      -- finisher blocks on the partial unique index, then gets unique_violation.
      update treasure_hunt_participants
      set winner_status = 'provisional', winner_at = now()
      where id = p.id
        and not exists (select 1 from treasure_hunt_participants w
                        where w.campaign_id = c.id and w.winner_status in ('provisional', 'confirmed'));
    exception when unique_violation then
      null; -- qualified, not the winner
    end;
  end if;

  -- Identical response for everyone: no hint of correctness or winning.
  return th_get_progress(c.id, p_customer_id);
end;
$$;

-- ── Public status (anon) ──────────────────────────────────────────────────
create or replace function th_public_status(p_slug text)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  c campaigns;
begin
  select * into c from campaigns
  where slug = p_slug and campaign_kind = 'treasure_hunt' and status in ('scheduled', 'active', 'paused', 'expired');
  if not found then return null; end if;

  return jsonb_build_object(
    'campaign_id', c.id,
    'status', c.status,
    'starts_at', c.start_date,
    'ends_at', c.end_date,
    'is_open', th_is_open(c),
    'community_name', c.community_name,
    'total_clues', th_total_clues(c.id),
    'participants', (select count(*) from treasure_hunt_participants where campaign_id = c.id and status <> 'disqualified'),
    'completed', (select count(*) from treasure_hunt_participants where campaign_id = c.id and status = 'completed'),
    'prize_secured', exists (select 1 from treasure_hunt_participants where campaign_id = c.id and winner_status in ('provisional', 'confirmed')),
    'finalized', c.treasure_hunt_finalized_at is not null,
    'result', c.treasure_hunt_result);
end;
$$;

-- ── Finalisation (service_role; idempotent) ───────────────────────────────
create or replace function th_finalize(p_campaign_id uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  c campaigns;
  w treasure_hunt_participants;
  tpl campaign_vouchers;
  v_voucher_id uuid;
  v_reward text;
  v_result jsonb;
begin
  select * into c from campaigns where id = p_campaign_id and campaign_kind = 'treasure_hunt' for update;
  if not found then raise exception 'campaign_not_found' using errcode = 'P0002'; end if;
  if c.treasure_hunt_finalized_at is not null then return c.treasure_hunt_result; end if;
  if c.end_date is null or c.end_date > now() then raise exception 'campaign_not_ended' using errcode = 'P0001'; end if;

  select * into w from treasure_hunt_participants
  where campaign_id = c.id and winner_status in ('provisional', 'confirmed')
  for update;

  if w.id is null then
    v_reward := 'no_winner';
  else
    v_voucher_id := w.prize_voucher_id;
    if v_voucher_id is null and c.grand_prize_voucher_id is not null then
      select * into tpl from campaign_vouchers where id = c.grand_prize_voucher_id;
      insert into campaign_vouchers (
        code, campaign_name, description, discount_type, discount_value,
        product_ids, vendor_ids, category_ids, product_skus,
        shipping_discount_type, shipping_discount_value,
        max_uses, current_uses, max_uses_per_customer,
        valid_from, valid_until, status, campaign_id, owner_customer_id,
        created_by, metadata)
      values (
        'JM-TH-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 10)),
        tpl.campaign_name, tpl.description, tpl.discount_type, tpl.discount_value,
        tpl.product_ids, tpl.vendor_ids, tpl.category_ids, tpl.product_skus,
        tpl.shipping_discount_type, tpl.shipping_discount_value,
        1, 0, 1,
        now(), now() + make_interval(days => c.treasure_hunt_prize_valid_days), 'active', c.id, w.customer_id,
        'treasure_hunt_finalize',
        jsonb_build_object('treasure_hunt_participant_id', w.id, 'template_voucher_id', tpl.id))
      returning id into v_voucher_id;
    end if;

    update treasure_hunt_participants
    set winner_status = 'confirmed', prize_voucher_id = v_voucher_id,
        notification_status = case when v_voucher_id is not null and notification_status = 'none' then 'pending' else notification_status end
    where id = w.id;

    v_reward := case when v_voucher_id is not null then 'issued' else 'no_prize_configured' end;
  end if;

  v_result := jsonb_build_object(
    'participants', (select count(*) from treasure_hunt_participants where campaign_id = c.id and status <> 'disqualified'),
    'completed', (select count(*) from treasure_hunt_participants where campaign_id = c.id and status = 'completed'),
    'prize_description', c.grand_prize_description,
    'winner_display_name', case when w.id is not null then th_display_name(w.customer_id) end,
    'reward_status', v_reward);

  update campaigns
  set treasure_hunt_finalized_at = now(), treasure_hunt_result = v_result, status = 'expired'
  where id = c.id;

  insert into activity_logs (user_id, actor_email, action, resource_type, resource_id, details)
  values (null, 'system', 'TREASURE_HUNT_FINALIZED', 'campaigns', c.id::text,
          v_result || jsonb_build_object('winner_participant_id', w.id, 'prize_voucher_id', v_voucher_id));

  return v_result;
end;
$$;

-- ── Disqualification (staff, before finalisation) ─────────────────────────
create or replace function th_disqualify(p_participant_id uuid, p_reason text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_actor users;
  p treasure_hunt_participants;
  c campaigns;
  v_next uuid;
begin
  select * into v_actor from users where id = auth.uid() and role in ('admin', 'manager');
  if not found then raise exception 'forbidden' using errcode = '42501'; end if;
  if coalesce(trim(p_reason), '') = '' then raise exception 'reason_required' using errcode = 'P0001'; end if;

  select * into p from treasure_hunt_participants where id = p_participant_id;
  if not found then raise exception 'participant_not_found' using errcode = 'P0002'; end if;
  select * into c from campaigns where id = p.campaign_id for update; -- serialises with th_finalize
  if c.treasure_hunt_finalized_at is not null then raise exception 'campaign_already_finalized' using errcode = 'P0001'; end if;
  if p.status = 'disqualified' then raise exception 'already_disqualified' using errcode = 'P0001'; end if;

  update treasure_hunt_participants
  set status = 'disqualified', winner_status = 'none', disqualified_reason = trim(p_reason),
      disqualified_by = v_actor.id, disqualified_at = now()
  where id = p.id;

  if p.winner_status in ('provisional', 'confirmed') then
    select id into v_next from treasure_hunt_participants
    where campaign_id = c.id and status = 'completed' and winner_status = 'none'
      and correct_count = th_total_clues(c.id)
    order by completion_seq limit 1;
    if v_next is not null then
      update treasure_hunt_participants set winner_status = 'provisional', winner_at = now() where id = v_next;
    end if;
  end if;

  insert into activity_logs (user_id, actor_email, action, resource_type, resource_id, details)
  values (v_actor.id, v_actor.email, 'TREASURE_HUNT_DISQUALIFIED', 'treasure_hunt_participants', p.id::text,
          jsonb_build_object('campaign_id', c.id, 'reason', trim(p_reason),
                             'was_winner', p.winner_status <> 'none', 'promoted_participant_id', v_next));

  return jsonb_build_object('disqualified', p.id, 'promoted', v_next);
end;
$$;

-- ── Grants ────────────────────────────────────────────────────────────────
revoke all on function th_get_progress(uuid, uuid) from public, anon, authenticated;
revoke all on function th_join(uuid, uuid, text, boolean) from public, anon, authenticated;
revoke all on function th_submit_answer(uuid, uuid, integer, uuid) from public, anon, authenticated;
revoke all on function th_finalize(uuid) from public, anon, authenticated;
revoke all on function th_display_name(uuid) from public, anon, authenticated;
revoke all on function th_public_status(text) from public;
revoke all on function th_disqualify(uuid, text) from public, anon;

grant execute on function th_get_progress(uuid, uuid) to service_role;
grant execute on function th_join(uuid, uuid, text, boolean) to service_role;
grant execute on function th_submit_answer(uuid, uuid, integer, uuid) to service_role;
grant execute on function th_finalize(uuid) to service_role;
grant execute on function th_display_name(uuid) to service_role;
grant execute on function th_public_status(text) to anon, authenticated, service_role;
grant execute on function th_disqualify(uuid, text) to authenticated;
