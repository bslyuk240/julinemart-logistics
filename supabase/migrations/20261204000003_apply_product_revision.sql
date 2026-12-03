-- Phase 5: a person approves an agent's suggested change to a product (all fields or some).
-- Atomic: content fields, categories, tags and photo alt text change together or not at all.
-- If the product changed after the agent read it, nothing is applied and the suggestion is
-- marked 'conflicted' (the agent can read the product again and re-suggest).
-- Only content fields can ever change here: never price, stock, status or vendor.
create or replace function public.apply_product_revision(p_revision_id uuid, p_reviewer uuid, p_fields text[] default null)
returns jsonb
language plpgsql
set search_path = public
as $$
declare
  r product_revisions%rowtype;
  v_updated timestamptz;
  ch jsonb;
  f text;
  allowed text[] := array['name', 'short_description', 'description', 'seo_title', 'seo_description', 'category_ids', 'tag_ids', 'image_alts'];
  applied text[] := '{}';
begin
  select * into r from product_revisions where id = p_revision_id for update;
  if not found then raise exception 'REVISION_NOT_FOUND' using errcode = 'P0002'; end if;
  if r.status <> 'pending' then raise exception 'REVISION_NOT_PENDING' using errcode = 'P0001'; end if;

  select updated_at into v_updated from products where id = r.product_id for update;
  if not found then raise exception 'PRODUCT_NOT_FOUND' using errcode = 'P0002'; end if;
  if v_updated is distinct from r.base_updated_at then
    update product_revisions set status = 'conflicted', reviewed_by = p_reviewer, reviewed_at = now(),
      review_note = 'The product changed after the suggestion was made' where id = r.id;
    return jsonb_build_object('status', 'conflicted');
  end if;

  ch := r.proposed;
  foreach f in array allowed loop
    continue when not (ch ? f);
    continue when p_fields is not null and not (f = any (p_fields));
    applied := applied || f;
  end loop;
  if cardinality(applied) = 0 then raise exception 'NO_FIELDS_SELECTED' using errcode = 'P0001'; end if;

  update products set
    name              = case when 'name' = any (applied) then ch->>'name' else name end,
    short_description = case when 'short_description' = any (applied) then ch->>'short_description' else short_description end,
    description       = case when 'description' = any (applied) then ch->>'description' else description end,
    seo_title         = case when 'seo_title' = any (applied) then nullif(ch->>'seo_title', '') else seo_title end,
    seo_description   = case when 'seo_description' = any (applied) then nullif(ch->>'seo_description', '') else seo_description end,
    updated_at        = now()
  where id = r.product_id;

  if 'category_ids' = any (applied) then
    delete from product_category_map where product_id = r.product_id;
    insert into product_category_map (product_id, category_id)
    select distinct r.product_id, x::uuid from jsonb_array_elements_text(ch->'category_ids') x;
  end if;
  if 'tag_ids' = any (applied) then
    delete from product_tag_map where product_id = r.product_id;
    insert into product_tag_map (product_id, tag_id)
    select distinct r.product_id, x::uuid from jsonb_array_elements_text(ch->'tag_ids') x;
  end if;
  if 'image_alts' = any (applied) then
    update product_images pi set alt = a->>'alt'
      from jsonb_array_elements(ch->'image_alts') a
     where pi.id = (a->>'image_id')::uuid and pi.product_id = r.product_id;
  end if;

  update product_revisions set status = 'approved', reviewed_by = p_reviewer, reviewed_at = now(),
    review_note = case when p_fields is null then null else 'applied: ' || array_to_string(applied, ', ') end
  where id = r.id;
  return jsonb_build_object('status', 'approved', 'applied', to_jsonb(applied));
end;
$$;

revoke all on function public.apply_product_revision(uuid, uuid, text[]) from public, anon, authenticated;
grant execute on function public.apply_product_revision(uuid, uuid, text[]) to service_role;

create index if not exists product_revisions_pending_idx on public.product_revisions (product_id) where status = 'pending';
