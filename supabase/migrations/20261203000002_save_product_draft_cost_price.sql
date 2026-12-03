-- save_product_draft now also writes the vendor's optional cost_price (product and variations).
-- Same function as 20261203000001 otherwise.
create or replace function public.save_product_draft(p_product_id uuid, p jsonb)
returns jsonb
language plpgsql
set search_path = public
as $$
declare
  v_id uuid;
  v_status product_status;
  v_vendor uuid;
  v_hub uuid;
  v_attr jsonb;
  v_attr_id uuid;
  v_attr_slug text;
  v_i integer := 0;
  v_var jsonb;
  v_var_id uuid;
  v_kept uuid[];
begin
  if p_product_id is null then
    insert into products (
      name, slug, description, short_description, status, type,
      regular_price, sale_price, cost_price, sku, manage_stock, stock_quantity, stock_status,
      is_virtual, ships_from_abroad, vendor_id, hub_id, seo_title, seo_description,
      weight, length, width, height, source, source_meta, source_submission_id
    ) values (
      p->>'name', p->>'slug', p->>'description', p->>'short_description', 'draft',
      coalesce(nullif(p->>'type', ''), 'simple')::product_type,
      nullif(p->>'regular_price', '')::numeric, nullif(p->>'sale_price', '')::numeric,
      nullif(p->>'cost_price', '')::numeric,
      nullif(p->>'sku', ''), coalesce((p->>'manage_stock')::boolean, false),
      nullif(p->>'stock_quantity', '')::integer,
      coalesce(nullif(p->>'stock_status', ''), 'instock')::stock_status_type,
      coalesce((p->>'is_virtual')::boolean, false), coalesce((p->>'ships_from_abroad')::boolean, false),
      nullif(p->>'vendor_id', '')::uuid, nullif(p->>'hub_id', '')::uuid,
      nullif(p->>'seo_title', ''), nullif(p->>'seo_description', ''),
      nullif(p->>'weight', '')::numeric, nullif(p->>'length', '')::numeric,
      nullif(p->>'width', '')::numeric, nullif(p->>'height', '')::numeric,
      coalesce(nullif(p->>'source', ''), 'manual'), p->'source_meta',
      nullif(p->>'source_submission_id', '')::uuid
    )
    returning id, vendor_id, hub_id into v_id, v_vendor, v_hub;
  else
    select status, vendor_id, hub_id into v_status, v_vendor, v_hub
      from products where id = p_product_id for update;
    if not found then raise exception 'PRODUCT_NOT_FOUND' using errcode = 'P0002'; end if;
    if v_status <> 'draft' then raise exception 'PRODUCT_NOT_DRAFT' using errcode = 'P0001'; end if;
    v_id := p_product_id;

    -- vendor_id, status and source fields are deliberately not updatable here.
    update products set
      name              = case when p ? 'name' then p->>'name' else name end,
      slug              = case when p ? 'slug' then p->>'slug' else slug end,
      description       = case when p ? 'description' then p->>'description' else description end,
      short_description = case when p ? 'short_description' then p->>'short_description' else short_description end,
      type              = case when p ? 'type' then (p->>'type')::product_type else type end,
      regular_price     = case when p ? 'regular_price' then nullif(p->>'regular_price', '')::numeric else regular_price end,
      sale_price        = case when p ? 'sale_price' then nullif(p->>'sale_price', '')::numeric else sale_price end,
      cost_price        = case when p ? 'cost_price' then nullif(p->>'cost_price', '')::numeric else cost_price end,
      sku               = case when p ? 'sku' then nullif(p->>'sku', '') else sku end,
      manage_stock      = case when p ? 'manage_stock' then coalesce((p->>'manage_stock')::boolean, false) else manage_stock end,
      stock_quantity    = case when p ? 'stock_quantity' then nullif(p->>'stock_quantity', '')::integer else stock_quantity end,
      stock_status      = case when p ? 'stock_status' then (p->>'stock_status')::stock_status_type else stock_status end,
      is_virtual        = case when p ? 'is_virtual' then coalesce((p->>'is_virtual')::boolean, false) else is_virtual end,
      ships_from_abroad = case when p ? 'ships_from_abroad' then coalesce((p->>'ships_from_abroad')::boolean, false) else ships_from_abroad end,
      hub_id            = case when p ? 'hub_id' then nullif(p->>'hub_id', '')::uuid else hub_id end,
      seo_title         = case when p ? 'seo_title' then nullif(p->>'seo_title', '') else seo_title end,
      seo_description   = case when p ? 'seo_description' then nullif(p->>'seo_description', '') else seo_description end,
      weight            = case when p ? 'weight' then nullif(p->>'weight', '')::numeric else weight end,
      length            = case when p ? 'length' then nullif(p->>'length', '')::numeric else length end,
      width             = case when p ? 'width' then nullif(p->>'width', '')::numeric else width end,
      height            = case when p ? 'height' then nullif(p->>'height', '')::numeric else height end,
      source_meta       = case when p ? 'source_meta' then p->'source_meta' else source_meta end,
      updated_at        = now()
    where id = v_id
    returning hub_id into v_hub;
  end if;

  if p ? 'images' then
    delete from product_images where product_id = v_id and variation_id is null;
    insert into product_images (product_id, src, alt, position, is_thumbnail)
    select v_id, img->>'src', coalesce(img->>'alt', ''),
           coalesce(nullif(img->>'position', '')::integer, (ord - 1)::integer),
           coalesce((img->>'is_thumbnail')::boolean, ord = 1)
      from jsonb_array_elements(p->'images') with ordinality as t(img, ord);
  end if;

  if p ? 'category_ids' then
    delete from product_category_map where product_id = v_id;
    insert into product_category_map (product_id, category_id)
    select distinct v_id, x::uuid from jsonb_array_elements_text(p->'category_ids') x;
  end if;

  if p ? 'tag_ids' then
    delete from product_tag_map where product_id = v_id;
    insert into product_tag_map (product_id, tag_id)
    select distinct v_id, x::uuid from jsonb_array_elements_text(p->'tag_ids') x;
  end if;

  if p ? 'attributes' then
    delete from product_attribute_map where product_id = v_id;
    for v_attr in select * from jsonb_array_elements(p->'attributes') loop
      continue when coalesce(btrim(v_attr->>'name'), '') = '';
      v_attr_slug := trim(both '-' from regexp_replace(lower(btrim(v_attr->>'name')), '[^a-z0-9]+', '-', 'g'));
      insert into product_attributes (name, slug) values (btrim(v_attr->>'name'), v_attr_slug)
        on conflict (slug) do update set name = product_attributes.name  
        returning id into v_attr_id;
      insert into product_attribute_map (product_id, attribute_id, options, is_variation, display_order)
      values (v_id, v_attr_id, coalesce(v_attr->'options', '[]'::jsonb),
              coalesce((v_attr->>'is_variation')::boolean, true), v_i);
      v_i := v_i + 1;
    end loop;
  end if;

  if p ? 'variations' then
    select coalesce(array_agg((v->>'id')::uuid), '{}') into v_kept
      from jsonb_array_elements(p->'variations') v where coalesce(v->>'id', '') <> '';
    update product_variations set is_active = false, updated_at = now()
      where product_id = v_id and is_active and not (id = any (v_kept));

    for v_var in select * from jsonb_array_elements(p->'variations') loop
      if coalesce(v_var->>'id', '') <> '' then
        update product_variations set
          sku = nullif(v_var->>'sku', ''),
          regular_price = nullif(v_var->>'regular_price', '')::numeric,
          sale_price = nullif(v_var->>'sale_price', '')::numeric,
          cost_price = nullif(v_var->>'cost_price', '')::numeric,
          stock_status = coalesce(nullif(v_var->>'stock_status', ''), 'instock')::stock_status_type,
          manage_stock = coalesce((v_var->>'manage_stock')::boolean, false),
          stock_quantity = case when coalesce((v_var->>'manage_stock')::boolean, false)
                                then nullif(v_var->>'stock_quantity', '')::integer end,
          attributes = coalesce(v_var->'attributes', '[]'::jsonb),
          is_active = true, updated_at = now()
        where id = (v_var->>'id')::uuid and product_id = v_id
        returning id into v_var_id;
        if v_var_id is null then raise exception 'VARIATION_NOT_FOUND %', v_var->>'id' using errcode = 'P0002'; end if;
      else
        insert into product_variations (product_id, vendor_id, hub_id, sku, regular_price, sale_price, cost_price,
                                        stock_status, manage_stock, stock_quantity, attributes, is_active)
        values (v_id, v_vendor, v_hub, nullif(v_var->>'sku', ''),
                nullif(v_var->>'regular_price', '')::numeric, nullif(v_var->>'sale_price', '')::numeric,
                nullif(v_var->>'cost_price', '')::numeric,
                coalesce(nullif(v_var->>'stock_status', ''), 'instock')::stock_status_type,
                coalesce((v_var->>'manage_stock')::boolean, false),
                case when coalesce((v_var->>'manage_stock')::boolean, false)
                     then nullif(v_var->>'stock_quantity', '')::integer end,
                coalesce(v_var->'attributes', '[]'::jsonb), true)
        returning id into v_var_id;
      end if;

      if coalesce(v_var->>'image_url', '') <> '' then
        delete from product_images where variation_id = v_var_id;
        insert into product_images (product_id, variation_id, src, alt, position, is_thumbnail)
        values (v_id, v_var_id, v_var->>'image_url', coalesce(v_var->>'image_alt', ''), 0, true);
      end if;
      v_var_id := null;
    end loop;
  end if;

  return (select jsonb_build_object('id', id, 'slug', slug, 'name', name, 'status', status, 'updated_at', updated_at)
            from products where id = v_id);
end;
$$;

revoke all on function public.save_product_draft(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.save_product_draft(uuid, jsonb) to service_role;
