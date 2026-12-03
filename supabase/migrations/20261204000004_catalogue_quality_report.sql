-- Phase 5: which live products most need better content, worst first.
-- Used by the products.quality.list agent capability and the weekly catalogue audit.
-- Skips products with a suggestion waiting for review, and products a person reviewed
-- a suggestion for in the last 30 days (so a rejected idea is not proposed again next week).
create or replace function public.catalogue_quality_report(p_vendor_id uuid default null, p_limit int default 25, p_offset int default 0)
returns table (id uuid, name text, slug text, vendor_id uuid, score int, issues text[], updated_at timestamptz, total bigint)
language sql
stable
set search_path = public
as $$
  with base as (
    select p.id, p.name, p.slug, p.vendor_id, p.updated_at,
      length(btrim(regexp_replace(coalesce(p.description, ''), '<[^>]*>', ' ', 'g'))) as desc_len,
      length(btrim(regexp_replace(coalesce(p.short_description, ''), '<[^>]*>', ' ', 'g'))) as short_len,
      nullif(btrim(coalesce(p.seo_title, '')), '') is null as no_seo_title,
      nullif(btrim(coalesce(p.seo_description, '')), '') is null as no_seo_desc,
      not exists (select 1 from product_category_map m where m.product_id = p.id) as no_category,
      (select count(*) from product_images i where i.product_id = p.id and i.variation_id is null) as image_count,
      exists (select 1 from product_images i where i.product_id = p.id and i.variation_id is null and nullif(btrim(coalesce(i.alt, '')), '') is null) as missing_alt,
      (length(btrim(p.name)) < 10 or length(p.name) > 120 or (p.name ~ '[A-Za-z]{4}' and p.name = upper(p.name))) as weak_name
    from products p
    where p.status = 'published'
      and (p_vendor_id is null or p.vendor_id = p_vendor_id)
      and not exists (
        select 1 from product_revisions r
        where r.product_id = p.id
          and (r.status = 'pending' or (r.reviewed_at > now() - interval '30 days' and r.status in ('approved', 'rejected')))
      )
  ),
  scored as (
    select b.*,
      array_remove(array[
        case when b.desc_len = 0 then 'description_missing' when b.desc_len < 150 then 'description_short' end,
        case when b.short_len = 0 then 'short_description_missing' end,
        case when b.no_seo_title then 'seo_title_missing' end,
        case when b.no_seo_desc then 'seo_description_missing' end,
        case when b.no_category then 'no_category' end,
        case when b.image_count = 0 then 'no_images' when b.image_count < 2 then 'few_images' end,
        case when b.missing_alt then 'image_alt_missing' end,
        case when b.weak_name then 'weak_name' end
      ], null) as issues,
      (case when b.desc_len = 0 then 4 when b.desc_len < 150 then 3 else 0 end)
      + (case when b.short_len = 0 then 1 else 0 end)
      + (case when b.no_seo_title then 2 else 0 end)
      + (case when b.no_seo_desc then 2 else 0 end)
      + (case when b.no_category then 3 else 0 end)
      + (case when b.image_count = 0 then 4 when b.image_count < 2 then 1 else 0 end)
      + (case when b.missing_alt then 1 else 0 end)
      + (case when b.weak_name then 2 else 0 end) as score
    from base b
  )
  select s.id, s.name, s.slug, s.vendor_id, s.score::int, s.issues, s.updated_at, count(*) over () as total
  from scored s
  where s.score > 0
  order by s.score desc, s.updated_at asc
  limit least(greatest(coalesce(p_limit, 25), 1), 100) offset greatest(coalesce(p_offset, 0), 0);
$$;

revoke all on function public.catalogue_quality_report(uuid, int, int) from public, anon, authenticated;
grant execute on function public.catalogue_quality_report(uuid, int, int) to service_role;
