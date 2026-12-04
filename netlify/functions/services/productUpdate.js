/**
 * Direct agent edits to a product's commercial and physical fields (products.update).
 *
 * Unlike products.revision.create (content, reviewed in JLO's Suggested Changes), this
 * writes straight to the live product. The gate is on the Skola side: the capability is
 * risk_level 'high' + approval_recommended, so Skola holds each call for a person's
 * approval before it reaches JLO. JLO still validates everything and refuses stale reads.
 */
import { DraftValidationError, isUuid, slugify } from './productDraftService.js';
import { recordAudit } from './auditLog.js';
import { notifyVendorAboutSubmission } from './productSubmissionNotify.js';

const PRODUCT_FIELDS = [
  'regular_price', 'sale_price', 'manage_stock', 'stock_quantity', 'stock_status', 'status', 'vendor_id', 'sku',
  'is_virtual', 'weight', 'length', 'width', 'height', 'warranty_type', 'warranty_months', 'slug', 'type',
];
export const UPDATE_FIELDS = [...PRODUCT_FIELDS, 'variations', 'images'];
const VARIATION_FIELDS = ['regular_price', 'sale_price', 'manage_stock', 'stock_quantity', 'stock_status', 'sku', 'is_active'];
const STATUSES = ['draft', 'published', 'archived']; // never 'trash': deleting stays with people
const STOCK_STATUSES = ['instock', 'outofstock', 'onbackorder'];
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

// eslint-disable-next-line no-control-regex -- stripping control chars from agent text is the point
const plain = (v, max) => (v == null ? '' : String(v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim().slice(0, max));
const bad = (msg) => { throw new DraftValidationError(msg); };

function json(statusCode, body) {
  return { statusCode, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}

function money(v, field, { nullable = false } = {}) {
  if (v === null && nullable) return null;
  const n = Number(v);
  if (v === null || v === '' || !Number.isFinite(n) || n < 0) bad(`${field} must be a number >= 0${nullable ? ' or null' : ''}`);
  return Math.round(n * 100) / 100;
}
function count(v, field, max = 1e9) {
  if (v === null) return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > max) bad(`${field} must be a whole number between 0 and ${max} (or null)`);
  return n;
}
function bool(v, field) {
  if (typeof v !== 'boolean') bad(`${field} must be true or false`);
  return v;
}
function oneOf(v, list, field) {
  if (!list.includes(v)) bad(`${field} must be one of: ${list.join(', ')}`);
  return v;
}
function checkSalePrice(regular, sale, where) {
  if (sale != null && regular != null && sale >= regular) bad(`${where}sale_price must be lower than regular_price`);
}

/**
 * Validates an agent's edit against the live product. Pure: lookups that need the DB
 * (vendor exists, slug/SKU free, image URLs allowed) happen in applyProductUpdate.
 * @param {object} current products row + variations [{id, ...}] + images [{id, src, alt}] (main gallery, in order)
 * @param {object} body { changes, reason }
 * @returns {{ product: object, variations: object[], images: object[]|null, changed: string[] }}
 */
export function buildProductUpdate(current, body) {
  const changes = body?.changes;
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) bad('changes must be an object of field: new value');
  if (!plain(body.reason, 1000)) bad('reason is required: say why each change is right, for the person approving it');

  const product = {};
  for (const [field, value] of Object.entries(changes)) {
    if (!UPDATE_FIELDS.includes(field)) {
      bad(`${field} cannot be changed here. Allowed: ${UPDATE_FIELDS.join(', ')}. Text, SEO and categories go through products.revision.create`);
    }
    if (field === 'variations' || field === 'images') continue;
    let next;
    if (field === 'regular_price' || field === 'sale_price') next = money(value, field, { nullable: true });
    else if (['weight', 'length', 'width', 'height'].includes(field)) next = value === null ? null : money(value, field);
    else if (field === 'stock_quantity') next = count(value, field);
    else if (field === 'warranty_months') { next = count(value, field, 240); if (next === 0) bad('warranty_months must be 1-240, or null for no warranty'); }
    else if (field === 'manage_stock' || field === 'is_virtual') next = bool(value, field);
    else if (field === 'stock_status') next = oneOf(value, STOCK_STATUSES, field);
    else if (field === 'status') next = oneOf(value, STATUSES, field);
    else if (field === 'type') next = oneOf(value, ['simple', 'variable'], field);
    else if (field === 'vendor_id') { next = value === null ? null : String(value); if (next && !isUuid(next)) bad('vendor_id must be a uuid (see vendors.list) or null'); }
    else if (field === 'sku') next = plain(value, 100) || null;
    else if (field === 'warranty_type') next = value === null ? null : oneOf(value, ['none', 'manufacturer', 'seller', 'extended'], field);
    else if (field === 'slug') { next = slugify(plain(value, 200)); if (!SLUG_RE.test(next)) bad('slug must be lowercase words joined by hyphens'); }
    if (next !== (current[field] ?? null) && !(typeof next === 'number' && Number(current[field]) === next)) product[field] = next;
  }

  const after = { ...current, ...product };
  checkSalePrice(after.regular_price, after.sale_price, '');
  if ('type' in product) {
    const active = (current.variations || []).filter((v) => v.is_active).length;
    if (product.type === 'variable' && !active) bad('type cannot become variable: the product has no active variations');
    if (product.type === 'simple' && active) bad('type cannot become simple while it has active variations; deactivate them first (variations: [{id, is_active: false}])');
  }

  const variations = [];
  if (changes.variations !== undefined) {
    if (!Array.isArray(changes.variations)) bad('variations must be an array of { id, ...fields }');
    const byId = Object.fromEntries((current.variations || []).map((v) => [v.id, v]));
    for (const raw of changes.variations) {
      const cur = byId[raw?.id];
      if (!cur) bad(`variation ${raw?.id} is not a variation of this product (see products.read variations)`);
      const patch = {};
      for (const [field, value] of Object.entries(raw)) {
        if (field === 'id') continue;
        if (!VARIATION_FIELDS.includes(field)) bad(`variations.${field} cannot be changed. Allowed: ${VARIATION_FIELDS.join(', ')}`);
        let next;
        if (field === 'regular_price' || field === 'sale_price') next = money(value, `variations.${field}`, { nullable: true });
        else if (field === 'stock_quantity') next = count(value, `variations.${field}`);
        else if (field === 'stock_status') next = oneOf(value, STOCK_STATUSES, `variations.${field}`);
        else if (field === 'sku') next = plain(value, 100) || null;
        else next = bool(value, `variations.${field}`);
        if (next !== (cur[field] ?? null) && !(typeof next === 'number' && Number(cur[field]) === next)) patch[field] = next;
      }
      const v = { ...cur, ...patch };
      checkSalePrice(v.regular_price, v.sale_price, `variation ${cur.id}: `);
      if (Object.keys(patch).length) variations.push({ id: cur.id, ...patch });
    }
  }

  // images = the whole main gallery in display order; the first is the main photo.
  // Existing photos are referenced by id, new ones by src. Photos left out are removed.
  let images = null;
  if (changes.images !== undefined) {
    if (!Array.isArray(changes.images) || !changes.images.length) bad('images must be a non-empty array: [{ id } for kept photos or { src, alt } for new ones], first is the main photo');
    if (changes.images.length > 15) bad('images: at most 15 photos');
    const curById = Object.fromEntries((current.images || []).map((i) => [i.id, i]));
    const seen = new Set();
    images = changes.images.map((img, position) => {
      if (img?.id) {
        if (!curById[img.id]) bad(`image ${img.id} is not one of this product's gallery photos`);
        if (seen.has(img.id)) bad(`image ${img.id} is listed twice`);
        seen.add(img.id);
        return { id: img.id, alt: img.alt === undefined ? curById[img.id].alt : plain(img.alt, 300), position };
      }
      const src = plain(img?.src, 600);
      if (!src) bad('each new image needs src (an https photo URL)');
      return { src, alt: plain(img.alt, 300), position };
    });
    const unchanged = images.length === (current.images || []).length
      && images.every((img, i) => img.id && img.id === current.images[i].id && img.alt === current.images[i].alt);
    if (unchanged) images = null;
  }

  const changed = [...Object.keys(product), ...(variations.length ? ['variations'] : []), ...(images ? ['images'] : [])];
  if (!changed.length) bad('Nothing would change: every value you sent is already on the product');
  return { product, variations, images, changed };
}

async function loadCurrent(adminClient, productId) {
  const { data } = await adminClient.from('products')
    .select(`id, name, source_submission_id, updated_at, ${PRODUCT_FIELDS.join(', ')}, product_images(id, src, alt, position, variation_id), product_variations(id, ${VARIATION_FIELDS.join(', ')})`)
    .eq('id', productId).maybeSingle();
  if (!data) return null;
  const { product_images, product_variations, ...row } = data;
  return {
    ...row,
    variations: product_variations || [],
    images: (product_images || []).filter((i) => !i.variation_id).sort((a, b) => (a.position ?? 0) - (b.position ?? 0)).map((i) => ({ id: i.id, src: i.src, alt: i.alt || '' })),
  };
}

/**
 * PATCH /products/:id (agent, capability products.update).
 * @param {(url: string) => boolean} isAllowedImageUrl the API's trusted-media check for new photos
 */
export async function applyProductUpdate(adminClient, productId, body, apiKeyName, isAllowedImageUrl) {
  if (!isUuid(productId)) return json(400, { error: 'product id must be a uuid' });
  const base = body?.base_updated_at ? new Date(body.base_updated_at) : null;
  if (!base || Number.isNaN(base.getTime())) return json(400, { error: 'base_updated_at is required: the updated_at you read from products.read' });

  const current = await loadCurrent(adminClient, productId);
  if (!current) return json(404, { error: 'Product not found' });
  if (current.status === 'trash') return json(409, { error: 'Product is in the trash' });
  if (new Date(current.updated_at).getTime() !== base.getTime()) {
    return json(409, { error: 'The product changed since you read it. Read it again (products.read) and send your change against the new version.', updated_at: current.updated_at });
  }

  let built;
  try {
    built = buildProductUpdate(current, body);
    for (const img of built.images || []) if (img.src && !isAllowedImageUrl(img.src)) bad(`image ${img.src} must be an https URL on Cloudinary, Supabase Storage or Skola's asset host`);
  } catch (err) {
    if (err instanceof DraftValidationError) return json(400, { error: err.message });
    throw err;
  }
  const { product, variations, images, changed } = built;

  if (product.vendor_id) {
    const { data: vendor } = await adminClient.from('vendors').select('id').eq('id', product.vendor_id).maybeSingle();
    if (!vendor) return json(400, { error: 'vendor_id does not exist (see vendors.list)' });
  }
  if (product.slug) {
    const { data: taken } = await adminClient.from('products').select('id').eq('slug', product.slug).neq('id', productId).limit(1);
    if (taken?.length) return json(409, { error: `slug ${product.slug} is already used by another product` });
  }
  const skus = [product.sku, ...variations.map((v) => v.sku)].filter(Boolean);
  if (skus.length) {
    const [{ data: p }, { data: v }] = await Promise.all([
      adminClient.from('products').select('id').in('sku', skus).neq('id', productId).limit(1),
      adminClient.from('product_variations').select('id').in('sku', skus).neq('product_id', productId).limit(1),
    ]);
    if (p?.length || v?.length) return json(409, { error: 'sku is already used by another product' });
  }

  const before = Object.fromEntries(Object.keys(product).map((k) => [k, current[k] ?? null]));

  // The product row goes first, conditioned on updated_at, so a concurrent edit wins and we stop.
  // shortcut: variations and photos are written after it in separate statements, not one
  // transaction; a failure part-way leaves the product row changed. Move into an RPC if that bites.
  const { data: saved, error } = await adminClient.from('products')
    .update({ ...product, updated_at: new Date().toISOString() })
    .eq('id', productId).eq('updated_at', current.updated_at)
    .select('id, status, updated_at, source_submission_id').maybeSingle();
  if (error) return json(500, { error: error.message });
  if (!saved) return json(409, { error: 'The product changed while saving. Read it again and retry.' });

  for (const { id, ...patch } of variations) {
    const { error: vErr } = await adminClient.from('product_variations').update(patch).eq('id', id).eq('product_id', productId);
    if (vErr) return json(500, { error: `product saved, but variation ${id} failed: ${vErr.message}`, data: saved });
  }

  if (images) {
    const keep = images.filter((i) => i.id).map((i) => i.id);
    const drop = current.images.map((i) => i.id).filter((id) => !keep.includes(id));
    if (drop.length) await adminClient.from('product_images').delete().in('id', drop).eq('product_id', productId);
    for (const img of images) {
      const row = { alt: img.alt, position: img.position, is_thumbnail: img.position === 0 };
      const { error: iErr } = img.id
        ? await adminClient.from('product_images').update(row).eq('id', img.id).eq('product_id', productId)
        : await adminClient.from('product_images').insert({ ...row, product_id: productId, src: img.src });
      if (iErr) return json(500, { error: `product saved, but a photo failed: ${iErr.message}`, data: saved });
    }
  }

  await recordAudit({
    action: 'PRODUCT_UPDATED_BY_AGENT',
    resource_type: 'products',
    resource_id: productId,
    actor_email: `service-api:${apiKeyName}`,
    source: 'skola_ai',
    details: {
      name: current.name, fields: changed, before, after: product, variations, images: images && images.map((i) => i.id || i.src),
      reason: plain(body.reason, 1000), agent_id: plain(body.agent_id, 200) || null, task_id: plain(body.task_id, 200) || null,
    },
  });

  if (product.status === 'published' && saved.source_submission_id) {
    await notifyVendorAboutSubmission(adminClient, saved.source_submission_id, 'published');
  }
  return json(200, { data: { id: saved.id, status: saved.status, updated_at: saved.updated_at, changed } });
}
