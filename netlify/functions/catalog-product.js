/**
 * GET /api/catalog-product?id=<uuid>
 * GET /api/catalog-product?woo_id=<int>
 * GET /api/catalog-product?slug=<slug>
 *
 * Returns a single product with full detail:
 * vendor, hub, images, categories, tags, attributes, variations.
 *
 * Variation row order follows the cartesian order of variation attribute options (same as
 * Product Upload), not lexicographic attribute text — so CJ imports without woo_variation_id
 * still align images with option labels.
 */

import {
  headers,
  jsonResponse,
  adminClient,
} from './services/global-sourcing-utils.js';
import { checkRateLimit } from './services/rate-limit.js';

/** Short — mirrors catalog-products; this is also fetched with `cache: 'no-store'`
 * by the storefront so edits/unpublishes show up immediately. */
const CACHE_CONTROL = 'public, max-age=5, stale-while-revalidate=30';

export async function handler(event) {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 200, headers, body: '' };
  if (event.httpMethod !== 'GET') return jsonResponse(405, { error: 'Method not allowed' });

  const { limited, response } = await checkRateLimit(event, {
    name: 'catalog-product',
    max: 90,
    window: '1 m',
    retryAfterSeconds: 60,
  });
  if (limited) return response;

  if (!adminClient) return jsonResponse(503, { error: 'Database not configured' });

  const q = event.queryStringParameters || {};

  try {
    let productQuery = adminClient
      .from('products')
      .select(
        `id, woo_product_id, name, slug, description, short_description, status, type,
         regular_price, sale_price, sku, weight, length, width, height,
         manage_stock, stock_quantity, stock_status,
         is_virtual, is_downloadable, ships_from_abroad, sold_individually,
         average_rating, rating_count, reviews_allowed,
         sourcing_meta, seo_title, seo_description, created_at, updated_at, source_submission_id,
         warranty_type, warranty_months,
         vendors!vendor_id ( id, store_name, store_slug, woocommerce_vendor_id, phone, city, state ),
         hubs!hub_id ( id, name, code, city, state ),
         product_images ( id, src, alt, position, is_thumbnail, variation_id, photo_source ),
         product_category_map ( categories ( id, name, slug, parent_id ) ),
         product_tag_map ( tags ( id, name, slug ) ),
         product_attribute_map (
           id, options, is_variation, display_order,
           product_attributes ( id, name, slug, type )
         ),
         product_variations (
           id, woo_variation_id, sku, regular_price, sale_price,
           stock_quantity, stock_status, manage_stock, attributes, is_active,
           vendor_id, hub_id, sourcing_meta,
           product_images ( id, src, alt, position )
         )`
      );

    if (q.id) {
      productQuery = productQuery.eq('id', q.id);
    } else if (q.woo_id) {
      productQuery = productQuery.eq('woo_product_id', Number(q.woo_id));
    } else if (q.slug) {
      productQuery = productQuery.eq('slug', q.slug);
    } else {
      return jsonResponse(400, { error: 'Provide id, woo_id, or slug' });
    }

    // Storefront (slug / woo_id): only published, matching catalog-products.
    // Lookup by Supabase id is used by the dashboard Product Upload editor — allow any status.
    const listStatus = q.status || 'published';
    const isStorefrontLookup = !q.id && Boolean(q.slug || q.woo_id);
    if (isStorefrontLookup && listStatus !== 'all') {
      productQuery = productQuery.eq('status', listStatus);
    }

    const { data, error } = await productQuery.maybeSingle();

    if (error) return jsonResponse(500, { success: false, error: error.message });
    if (!data) return jsonResponse(404, { success: false, error: 'Product not found' });

    let customisationSchema = null;
    if (data.id) {
      const { data: schemaRow } = await adminClient
        .from('product_customisation_schemas')
        .select(
          'id, product_id, vendor_id, pilot_vertical, requires_approval, production_days_min, production_days_max, fields'
        )
        .eq('product_id', data.id)
        .maybeSingle();
      if (schemaRow?.fields?.length) customisationSchema = schemaRow;
    }

    return {
      statusCode: 200,
      headers: { ...headers, 'Cache-Control': CACHE_CONTROL },
      body: JSON.stringify({
        success: true,
        data: normalizeProductDetail(data, customisationSchema),
      }),
    };
  } catch (error) {
    return jsonResponse(error?.statusCode || 500, {
      success: false,
      error: 'Failed to load product',
      message: error?.message || String(error),
    });
  }
}

function variationStableSortKey(v) {
  const attrs = Array.isArray(v.attributes) ? v.attributes : [];
  const attrPart = attrs
    .map((a) => {
      const name = String(a?.name ?? '').trim().toLowerCase();
      const value = String(a?.value ?? a?.option ?? '').trim().toLowerCase();
      return `${name}::${value}`;
    })
    .filter((pair) => pair !== '::')
    .sort()
    .join('|');
  const woo = Number(v.woo_variation_id);
  const wooPart = Number.isFinite(woo) && woo > 0 ? woo : 0;
  const meta = v.sourcing_meta && typeof v.sourcing_meta === 'object' ? v.sourcing_meta : {};
  const cjVid = String(meta.cj_vid ?? meta.cj_variant_id ?? '').trim();
  const cjPart = cjVid || '';
  return [attrPart, wooPart, cjPart, String(v.id || '')].join('\0');
}

/**
 * Matrix signature aligned with dashboard ProductUpload `attrSignature` (for combo matching).
 * Collapses internal whitespace so CJ / storage quirks still match option strings.
 */
function attrMatrixSignature(attrList) {
  const attrs = Array.isArray(attrList) ? attrList : [];
  return attrs
    .map((a) => {
      const name = String(a?.name ?? '')
        .trim()
        .toLowerCase()
        .replace(/\s+/g, ' ');
      const value = String(a?.value ?? a?.option ?? '')
        .trim()
        .toLowerCase()
        .replace(/\s+/g, ' ');
      return `${name}::${value}`;
    })
    .filter((pair) => pair !== '::')
    .sort()
    .join('||');
}

/** Cartesian order of variation options — same rules as Product Upload `generateCombinations`. */
function generateCombinationsFromAttributes(attributes) {
  const active = (attributes || [])
    .filter(
      (a) =>
        a.is_variation &&
        String(a.name || '').trim() &&
        Array.isArray(a.options) &&
        a.options.length > 0
    )
    .map((a) => ({
      name: String(a.name).trim(),
      values: a.options.map((o) => String(o).trim()).filter(Boolean),
    }));

  if (active.length === 0) return [];

  return active.reduce(
    (combos, attr) =>
      combos.flatMap((combo) => attr.values.map((v) => [...combo, { name: attr.name, value: v }])),
    [[]]
  );
}

function matrixComboIndex(variation, combos) {
  const sig = attrMatrixSignature(variation.attributes);
  for (let i = 0; i < combos.length; i++) {
    if (attrMatrixSignature(combos[i]) === sig) return i;
  }
  return -1;
}

/**
 * CJ / Supabase imports often have no woo_variation_id; lexicographic sort then disagrees with
 * the attribute option list (comma) order used in the editor — images look "reversed".
 * When we can build a matrix from product attributes, sort variations by that index first.
 */
function sortVariationsForDetail(variations, attributes) {
  const combos = generateCombinationsFromAttributes(attributes);
  if (combos.length === 0) {
    return variations.slice().sort((a, b) => {
      const wooDiff = (a.woo_variation_id || 0) - (b.woo_variation_id || 0);
      if (wooDiff !== 0) return wooDiff;
      return variationStableSortKey(a).localeCompare(variationStableSortKey(b), undefined, { numeric: true });
    });
  }

  return variations.slice().sort((a, b) => {
    const ia = matrixComboIndex(a, combos);
    const ib = matrixComboIndex(b, combos);
    const rankA = ia < 0 ? Number.MAX_SAFE_INTEGER : ia;
    const rankB = ib < 0 ? Number.MAX_SAFE_INTEGER : ib;
    if (rankA !== rankB) return rankA - rankB;
    const wooDiff = (a.woo_variation_id || 0) - (b.woo_variation_id || 0);
    if (wooDiff !== 0) return wooDiff;
    return variationStableSortKey(a).localeCompare(variationStableSortKey(b), undefined, { numeric: true });
  });
}

function normalizeProductDetail(p, customisationSchema = null) {
  const allImages = (p.product_images || []).sort((a, b) => a.position - b.position);
  const productImages = allImages.filter((img) => !img.variation_id);

  const attributes = (p.product_attribute_map || [])
    .sort((a, b) => a.display_order - b.display_order)
    .map((a) => ({
      id: a.product_attributes?.id,
      name: a.product_attributes?.name,
      slug: a.product_attributes?.slug,
      type: a.product_attributes?.type,
      options: a.options || [],
      is_variation: a.is_variation,
    }));

  const rawVariations = (p.product_variations || [])
    .filter((v) => v.is_active)
    .map((v) => {
      const vImages = (v.product_images || []).slice().sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
      return {
        ...v,
        image: vImages[0] || null,
        product_images: undefined,
      };
    });

  const variations = sortVariationsForDetail(rawVariations, attributes);

  return {
    ...p,
    vendor: p.vendors || null,
    hub: p.hubs || null,
    images: productImages,
    categories: (p.product_category_map || []).map((r) => r.categories).filter(Boolean),
    tags: (p.product_tag_map || []).map((r) => r.tags).filter(Boolean),
    attributes,
    variations,
    customisation_schema: customisationSchema,
    // Remove raw relation keys
    vendors: undefined,
    hubs: undefined,
    product_images: undefined,
    product_category_map: undefined,
    product_tag_map: undefined,
    product_attribute_map: undefined,
    product_variations: undefined,
  };
}
