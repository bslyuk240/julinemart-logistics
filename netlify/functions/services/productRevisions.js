/**
 * Suggested changes to existing products (Phase 5 of docs/ai-product-management-plan.md).
 *
 * Agents propose content changes with a reason per field (products.revision.create);
 * the live product stays unchanged until a person approves some or all fields in the
 * dashboard's Suggested Changes page. Approval runs apply_product_revision(), which
 * refuses (marks 'conflicted') if the product changed after the agent read it.
 *
 * Only content can be suggested: never price, stock, status, vendor or SKU.
 * Agent text is untrusted: HTML is sanitised and plain fields stripped of control chars.
 */
import { DraftValidationError, isUuid, sanitizeProductHtml } from './productDraftService.js';
import { recordAudit } from './auditLog.js';

export const REVISION_FIELDS = ['name', 'short_description', 'description', 'seo_title', 'seo_description', 'category_ids', 'tag_ids', 'image_alts'];

const REVIEWABLE_STATUSES = ['published', 'draft'];
// eslint-disable-next-line no-control-regex -- stripping control chars from agent text is the point
const plain = (v, max) => (v == null ? '' : String(v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim().slice(0, max));
const sameSet = (a, b) => a.length === b.length && a.every((x) => b.includes(x));

function json(statusCode, body) {
  return { statusCode, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}

function uuidList(value, field) {
  if (!Array.isArray(value)) throw new DraftValidationError(`${field} must be an array of ids`);
  const ids = [...new Set(value.map(String))];
  if (ids.some((x) => !isUuid(x))) throw new DraftValidationError(`${field} must contain uuids`);
  return ids;
}

/**
 * Validates an agent's suggestion against the live product.
 * @param {object} current { name, short_description, description, seo_title, seo_description, category_ids, tag_ids, images: [{id, alt}] }
 * @param {object} body    { changes: {field: value}, reasons: {field: string} }
 * @returns {{ proposed: object, reasons: object }} only fields that really change
 */
export function buildRevision(current, body) {
  const changes = body?.changes;
  const reasons = body?.reasons || {};
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) throw new DraftValidationError('changes must be an object of field: new value');

  const proposed = {};
  const why = {};
  for (const [field, value] of Object.entries(changes)) {
    if (!REVISION_FIELDS.includes(field)) {
      throw new DraftValidationError(`${field} cannot be suggested. Only content can change: ${REVISION_FIELDS.join(', ')}`);
    }
    let next;
    let same;
    if (field === 'name') {
      next = plain(value, 200);
      if (!next) throw new DraftValidationError('name cannot be empty');
      same = next === (current.name || '');
    } else if (field === 'short_description' || field === 'description') {
      next = sanitizeProductHtml(value).slice(0, field === 'description' ? 20000 : 2000);
      same = next === (current[field] || '');
    } else if (field === 'seo_title' || field === 'seo_description') {
      next = plain(value, field === 'seo_title' ? 160 : 320);
      same = next === (current[field] || '');
    } else if (field === 'category_ids' || field === 'tag_ids') {
      next = uuidList(value, field);
      if (field === 'category_ids' && !next.length) throw new DraftValidationError('category_ids cannot be empty: a product needs a category');
      same = sameSet(next, current[field] || []);
    } else {
      if (!Array.isArray(value)) throw new DraftValidationError('image_alts must be [{ image_id, alt }]');
      const imgs = new Map((current.images || []).map((i) => [i.id, i.alt || '']));
      next = [];
      for (const [i, a] of value.entries()) {
        const id = String(a?.image_id || '');
        if (!imgs.has(id)) throw new DraftValidationError(`image_alts[${i}].image_id is not a photo of this product`);
        const alt = plain(a.alt, 200);
        if (!alt) throw new DraftValidationError(`image_alts[${i}].alt cannot be empty`);
        if (alt !== imgs.get(id) && !next.some((x) => x.image_id === id)) next.push({ image_id: id, alt });
      }
      same = next.length === 0;
    }
    if (same) continue;
    const reason = plain(reasons[field], 500);
    if (!reason) throw new DraftValidationError(`reasons.${field} is required: say why this change is better`);
    proposed[field] = next;
    why[field] = reason;
  }
  if (!Object.keys(proposed).length) throw new DraftValidationError('Nothing to change: every suggested value matches the live product');
  return { proposed, reasons: why };
}

const PRODUCT_FIELDS =
  'id, name, slug, status, vendor_id, updated_at, short_description, description, seo_title, seo_description, product_category_map(category_id), product_tag_map(tag_id), product_images(id, src, alt, position, variation_id)';

async function loadCurrent(adminClient, productId) {
  const { data, error } = await adminClient.from('products').select(PRODUCT_FIELDS).eq('id', productId).maybeSingle();
  if (error) throw error;
  if (!data) return null;
  const { product_category_map, product_tag_map, product_images, ...rest } = data;
  return {
    ...rest,
    category_ids: (product_category_map || []).map((m) => m.category_id),
    tag_ids: (product_tag_map || []).map((m) => m.tag_id),
    images: (product_images || []).filter((i) => !i.variation_id).sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
      .map(({ id, src, alt }) => ({ id, src, alt })),
  };
}

async function missingIds(adminClient, table, ids) {
  if (!ids?.length) return false;
  const { data, error } = await adminClient.from(table).select('id').in('id', ids);
  if (error) throw error;
  return (data || []).length !== ids.length;
}

/** POST /products/:id/revisions (agent). */
export async function createRevision(adminClient, productId, body, apiKeyName) {
  if (!isUuid(productId)) return json(400, { error: 'product id must be a uuid' });
  const base = body?.base_updated_at ? new Date(body.base_updated_at) : null;
  if (!base || Number.isNaN(base.getTime())) return json(400, { error: 'base_updated_at is required: the updated_at you read from products.read' });

  const current = await loadCurrent(adminClient, productId);
  if (!current) return json(404, { error: 'Product not found' });
  if (!REVIEWABLE_STATUSES.includes(current.status)) return json(409, { error: `Product is ${current.status}; only published or draft products can get suggestions` });
  if (new Date(current.updated_at).getTime() !== base.getTime()) {
    return json(409, { error: 'The product changed since you read it. Read it again (products.read) and suggest against the new version.', updated_at: current.updated_at });
  }

  let built;
  try {
    built = buildRevision(current, body);
  } catch (err) {
    if (err instanceof DraftValidationError) return json(400, { error: err.message });
    throw err;
  }
  if (await missingIds(adminClient, 'categories', built.proposed.category_ids)) return json(400, { error: 'category_ids: one or more ids do not exist (see categories.list)' });
  if (await missingIds(adminClient, 'tags', built.proposed.tag_ids)) return json(400, { error: 'tag_ids: one or more ids do not exist (see tags.list)' });

  // One open suggestion per product: the newer one replaces the older.
  await adminClient.from('product_revisions')
    .update({ status: 'rejected', reviewed_at: new Date().toISOString(), review_note: 'Replaced by a newer suggestion' })
    .eq('product_id', productId).eq('status', 'pending');

  const { data, error } = await adminClient.from('product_revisions').insert({
    product_id: productId,
    proposed: built.proposed,
    reasons: built.reasons,
    base_updated_at: current.updated_at,
    agent_id: plain(body.agent_id, 200) || null,
    task_id: plain(body.task_id, 200) || null,
  }).select('id, status, created_at').single();
  if (error) return json(500, { error: error.message });

  await recordAudit({
    action: 'PRODUCT_REVISION_SUGGESTED',
    resource_type: 'products',
    resource_id: productId,
    actor_email: `service-api:${apiKeyName}`,
    source: 'skola_ai',
    details: { revision_id: data.id, fields: Object.keys(built.proposed), agent_id: body.agent_id || null, task_id: body.task_id || null },
  });
  return json(201, { data: { ...data, fields: Object.keys(built.proposed) } });
}

/** GET /products/:id/revisions (agent): past suggestions and what people decided. */
export async function listRevisions(adminClient, productId) {
  if (!isUuid(productId)) return json(400, { error: 'product id must be a uuid' });
  const { data, error } = await adminClient.from('product_revisions')
    .select('id, status, proposed, reasons, review_note, created_at, reviewed_at')
    .eq('product_id', productId).order('created_at', { ascending: false }).limit(20);
  if (error) return json(500, { error: error.message });
  return json(200, { data });
}

/** GET /products/quality (agent): live products most in need of better content. */
export async function listProductQuality(adminClient, query) {
  if (query.vendor_id && !isUuid(query.vendor_id)) return json(400, { error: 'vendor_id must be a uuid' });
  const { data, error } = await adminClient.rpc('catalogue_quality_report', {
    p_vendor_id: query.vendor_id || null,
    p_limit: Math.min(100, Math.max(1, Number(query.limit) || 25)),
    p_offset: Math.max(0, Number(query.offset) || 0),
  });
  if (error) return json(500, { error: error.message });
  const count = data?.[0]?.total ?? 0;
  return json(200, { data: (data || []).map(({ total, ...row }) => row), count });
}

// ── staff (dashboard) ───────────────────────────────────────────────────

async function namesFor(adminClient, table, ids) {
  if (!ids.length) return {};
  const { data } = await adminClient.from(table).select('id, name').in('id', ids);
  return Object.fromEntries((data || []).map((r) => [r.id, r.name]));
}

/** GET admin-product-revisions[?status=&product_id=|?id=] */
export async function staffListRevisions(adminClient, query) {
  if (query.id) {
    if (!isUuid(query.id)) return { status: 400, body: { error: 'id must be a uuid' } };
    const { data: rev, error } = await adminClient.from('product_revisions').select('*').eq('id', query.id).maybeSingle();
    if (error) throw error;
    if (!rev) return { status: 404, body: { error: 'Suggestion not found' } };
    const current = await loadCurrent(adminClient, rev.product_id);
    const catIds = [...new Set([...(current?.category_ids || []), ...(rev.proposed.category_ids || [])])];
    const tagIds = [...new Set([...(current?.tag_ids || []), ...(rev.proposed.tag_ids || [])])];
    const [categories, tags] = await Promise.all([namesFor(adminClient, 'categories', catIds), namesFor(adminClient, 'tags', tagIds)]);
    const stale = current ? new Date(current.updated_at).getTime() !== new Date(rev.base_updated_at).getTime() : true;
    return { status: 200, body: { data: { revision: rev, product: current, names: { categories, tags }, stale } } };
  }

  const status = query.status || 'pending';
  let q = adminClient.from('product_revisions')
    .select('id, product_id, status, proposed, agent_id, created_at, reviewed_at, review_note, products(name, slug, vendor_id, vendors(store_name))')
    .order('created_at', { ascending: false }).limit(200);
  if (status !== 'all') q = q.eq('status', status);
  if (query.product_id) q = q.eq('product_id', query.product_id);
  const { data, error } = await q;
  if (error) throw error;
  const rows = (data || []).map(({ proposed, products, ...r }) => ({
    ...r,
    fields: Object.keys(proposed || {}),
    product_name: products?.name || null,
    product_slug: products?.slug || null,
    vendor_name: products?.vendors?.store_name || null,
  }));
  return { status: 200, body: { data: rows } };
}

/** POST admin-product-revisions { action: approve|reject, id, fields?, note? } */
export async function staffReviewRevision(adminClient, actor, body) {
  const { action, id } = body || {};
  if (!isUuid(id)) return { status: 400, body: { error: 'id must be a uuid' } };

  if (action === 'approve') {
    const fields = Array.isArray(body.fields) ? body.fields.filter((f) => REVISION_FIELDS.includes(f)) : null;
    if (fields && !fields.length) return { status: 400, body: { error: 'Pick at least one change to apply' } };
    const { data, error } = await adminClient.rpc('apply_product_revision', { p_revision_id: id, p_reviewer: actor.id, p_fields: fields });
    if (error) {
      const known = {
        REVISION_NOT_FOUND: [404, 'Suggestion not found'],
        PRODUCT_NOT_FOUND: [404, 'The product no longer exists'],
        REVISION_NOT_PENDING: [409, 'This suggestion is no longer waiting for review'],
        NO_FIELDS_SELECTED: [400, 'None of the picked changes are in this suggestion'],
      };
      const code = Object.keys(known).find((k) => error.message?.includes(k));
      if (code) return { status: known[code][0], body: { error: known[code][1], code } };
      throw error;
    }
    const { data: rev } = await adminClient.from('product_revisions').select('product_id').eq('id', id).maybeSingle();
    await recordAudit({
      action: data?.status === 'approved' ? 'PRODUCT_REVISION_APPROVED' : 'PRODUCT_REVISION_CONFLICTED',
      resource_type: 'products',
      resource_id: rev?.product_id || null,
      user_id: actor.id,
      actor_email: actor.email,
      details: { revision_id: id, applied: data?.applied || [] },
    });
    if (data?.status === 'conflicted') {
      return { status: 409, body: { error: 'The product was edited after this suggestion was made, so nothing was changed. The agent can suggest again.', status_now: 'conflicted' } };
    }
    return { status: 200, body: { data } };
  }

  if (action === 'reject') {
    const { data, error } = await adminClient.from('product_revisions')
      .update({ status: 'rejected', reviewed_by: actor.id, reviewed_at: new Date().toISOString(), review_note: plain(body.note, 1000) || null })
      .eq('id', id).eq('status', 'pending').select('id, product_id').maybeSingle();
    if (error) throw error;
    if (!data) return { status: 409, body: { error: 'This suggestion is no longer waiting for review' } };
    await recordAudit({
      action: 'PRODUCT_REVISION_REJECTED',
      resource_type: 'products',
      resource_id: data.product_id,
      user_id: actor.id,
      actor_email: actor.email,
      details: { revision_id: id, note: plain(body.note, 1000) || null },
    });
    return { status: 200, body: { data: { id, status: 'rejected' } } };
  }

  return { status: 400, body: { error: 'action must be approve or reject' } };
}
