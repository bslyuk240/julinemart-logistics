/**
 * Pure logic for agent-made product drafts (no I/O, unit-tested in
 * tests/unit/productDraftService.test.ts). The I/O side is
 * services/productSubmissionsApi.js; the write is the save_product_draft RPC.
 *
 * Rule this file enforces: the agent supplies *content* (title, descriptions,
 * SEO, categories, tags, which photo goes where). Everything commercial —
 * prices, stock, variations, SKUs, weight/dimensions, vendor, hub — is copied
 * from the submission the vendor or staff member made, never from the agent.
 */

export const SUBMISSION_STATUSES = [
  'incomplete', 'submitted', 'queued', 'ai_processing', 'awaiting_information',
  'ready_for_review', 'changes_requested', 'approved', 'published', 'rejected', 'processing_failed',
];

// Transitions an agent (service API key) may make. Approve/publish/reject are staff-only.
export const AGENT_STATUS_TRANSITIONS = {
  submitted: ['ai_processing'],
  queued: ['ai_processing'],
  ai_processing: ['ready_for_review', 'awaiting_information', 'processing_failed'],
  awaiting_information: ['ai_processing'],
  changes_requested: ['ai_processing'],
  processing_failed: ['ai_processing'],
};

export function canAgentTransition(from, to) {
  return (AGENT_STATUS_TRANSITIONS[from] || []).includes(to);
}

const ALLOWED_TAGS = ['p', 'br', 'ul', 'ol', 'li', 'strong', 'b', 'em', 'i', 'h2', 'h3', 'h4', 'table', 'thead', 'tbody', 'tr', 'th', 'td'];
const DROP_WITH_CONTENT = /<(script|style|iframe|object|embed|noscript|template|svg|math)\b[\s\S]*?<\/\1\s*>/gi;

/**
 * Allow-list HTML sanitizer for storefront descriptions. Every kept tag is
 * rebuilt with no attributes (so no on*, style, href=javascript:), anything
 * else is removed, and any leftover '<' is escaped.
 */
export function sanitizeProductHtml(value) {
  let html = String(value ?? '').replace(DROP_WITH_CONTENT, '').replace(/<!--[\s\S]*?-->/g, '');
  html = html.replace(/<\s*(\/?)\s*([a-z0-9]+)\b[^>]*>/gi, (_m, slash, tag) => {
    const t = tag.toLowerCase();
    if (!ALLOWED_TAGS.includes(t)) return '';
    return t === 'br' ? '<br>' : `<${slash ? '/' : ''}${t}>`;
  });
  const clean = new RegExp(`<(?!/?(?:${ALLOWED_TAGS.join('|')})>)`, 'g');
  return html.replace(clean, '&lt;').trim();
}

export function slugify(text) {
  return String(text || '')
    .toLowerCase()
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
    .replace(/-+$/g, '');
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (v) => UUID_RE.test(String(v || ''));

class DraftValidationError extends Error {
  constructor(message) { super(message); this.statusCode = 400; }
}
export { DraftValidationError };

const nonNeg = (v) => {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
};

const text = (v, max) => (v == null ? '' : String(v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim().slice(0, max));

/** Stable key for a variation's attribute combination, e.g. "colour=black|size=40". */
export function variationKey(attributes) {
  return (Array.isArray(attributes) ? attributes : [])
    .map((a) => `${String(a?.name || '').trim().toLowerCase()}=${String(a?.value ?? '').trim().toLowerCase()}`)
    .sort()
    .join('|');
}

function uuidList(value, field) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new DraftValidationError(`${field} must be an array of ids`);
  const ids = [...new Set(value.map(String))];
  if (ids.some((x) => !isUuid(x))) throw new DraftValidationError(`${field} must contain uuids`);
  return ids;
}

/**
 * Builds the save_product_draft() payload.
 *
 * @param {object} args
 * @param {object} args.submission  product_submissions row (raw = vendor form)
 * @param {object} args.vendor      { id, hub_id }
 * @param {object} args.content     agent body
 * @param {Map<string,string>} args.imageUrls  submission image id -> durable product-images URL
 * @param {Array} [args.existingVariations]    current draft variations [{id, attributes}] (update only)
 * @param {boolean} args.isCreate
 * @returns {object} payload (keys only present when they should be written)
 */
export function buildDraftPayload({ submission, vendor, content, imageUrls, existingVariations = [], isCreate }) {
  const raw = submission.raw || {};
  const c = content || {};
  const payload = {};

  // ── agent content ──
  const name = text(c.name, 200);
  if (isCreate && !name) throw new DraftValidationError('name is required');
  if (name) payload.name = name;
  if (c.slug !== undefined || isCreate) {
    const slug = slugify(c.slug || name);
    if (!slug) throw new DraftValidationError('slug could not be made from the name');
    payload.slug = slug;
  }
  if (c.short_description !== undefined) payload.short_description = sanitizeProductHtml(c.short_description).slice(0, 2000);
  if (c.description !== undefined) payload.description = sanitizeProductHtml(c.description).slice(0, 20000);
  if (c.seo_title !== undefined) payload.seo_title = text(c.seo_title, 160);
  if (c.seo_description !== undefined) payload.seo_description = text(c.seo_description, 320);
  const categoryIds = uuidList(c.category_ids, 'category_ids');
  if (categoryIds) payload.category_ids = categoryIds;
  const tagIds = uuidList(c.tag_ids, 'tag_ids');
  if (tagIds) payload.tag_ids = tagIds;

  if (c.images !== undefined) {
    if (!Array.isArray(c.images)) throw new DraftValidationError('images must be an array');
    const anyThumb = c.images.some((i) => i?.is_thumbnail === true);
    payload.images = c.images.map((img, i) => {
      const src = imageUrls.get(String(img?.image_id));
      if (!src) throw new DraftValidationError(`images[${i}].image_id is not a photo of this submission`);
      return { src, alt: text(img.alt, 200), position: i, is_thumbnail: anyThumb ? img.is_thumbnail === true : i === 0 };
    });
  }

  // ── commercial fields: always from the submission ──
  const type = submission.type === 'variable' ? 'variable' : 'simple';
  payload.type = type;
  for (const f of ['weight', 'length', 'width', 'height']) payload[f] = nonNeg(raw[f]);
  payload.ships_from_abroad = !!raw.ships_from_abroad;
  if (vendor?.hub_id) payload.hub_id = vendor.hub_id;

  if (type === 'simple') {
    payload.regular_price = nonNeg(raw.regular_price);
    payload.sale_price = nonNeg(raw.sale_price);
    payload.cost_price = nonNeg(raw.cost_price);
    payload.sku = text(raw.sku, 64) || null;
    payload.manage_stock = !!raw.manage_stock;
    payload.stock_quantity = raw.manage_stock ? nonNeg(raw.stock_quantity) : null;
    payload.stock_status = raw.stock_status || 'instock';
  } else {
    // Variable: prices live on variations, as everywhere else in JLO.
    payload.regular_price = null;
    payload.sale_price = null;
    payload.cost_price = null;
    payload.sku = null;
    payload.manage_stock = false;
    payload.stock_quantity = null;

    const rawVariations = Array.isArray(raw.variations) ? raw.variations : [];
    const existingByKey = new Map(existingVariations.map((v) => [variationKey(v.attributes), v.id]));
    const imageByKey = new Map();
    for (const vi of Array.isArray(c.variation_images) ? c.variation_images : []) {
      const url = imageUrls.get(String(vi?.image_id));
      if (!url) throw new DraftValidationError('variation_images: image_id is not a photo of this submission');
      imageByKey.set(variationKey(vi.attributes), { url, alt: text(vi.alt, 200) });
    }
    const rawKeys = new Set(rawVariations.map((v) => variationKey(v.attributes)));
    for (const k of imageByKey.keys()) {
      if (!rawKeys.has(k)) throw new DraftValidationError(`variation_images: no submitted variation matches "${k}"`);
    }

    payload.variations = rawVariations.map((v) => {
      const key = variationKey(v.attributes);
      const vendorImage = v.image_id ? imageUrls.get(String(v.image_id)) : null;
      const chosen = imageByKey.get(key);
      return {
        ...(existingByKey.get(key) && { id: existingByKey.get(key) }),
        attributes: (v.attributes || []).map((a) => ({ name: text(a.name, 60), value: text(a.value, 120) })),
        regular_price: nonNeg(v.regular_price),
        sale_price: nonNeg(v.sale_price),
        cost_price: nonNeg(v.cost_price),
        sku: text(v.sku, 64) || null,
        manage_stock: !!v.manage_stock,
        stock_quantity: v.manage_stock ? nonNeg(v.stock_quantity) : null,
        stock_status: v.stock_status || 'instock',
        ...((chosen?.url || vendorImage) && { image_url: chosen?.url || vendorImage, image_alt: chosen?.alt || '' }),
      };
    });

    // Attribute options = only values that actually have a variation (never assume the full matrix exists).
    const used = new Map();
    for (const v of rawVariations) {
      for (const a of v.attributes || []) {
        const n = text(a.name, 60);
        if (!n) continue;
        if (!used.has(n)) used.set(n, new Set());
        used.get(n).add(text(a.value, 120));
      }
    }
    payload.attributes = [...used.entries()].map(([n, vals]) => ({ name: n, options: [...vals], is_variation: true }));
  }

  return payload;
}

/** Returns the field list the agent still needs before a draft is reviewable, from the submission alone. */
export function missingCommercialInfo(submission) {
  const raw = submission.raw || {};
  const missing = [];
  if (submission.type === 'variable') {
    const vars = Array.isArray(raw.variations) ? raw.variations : [];
    if (!vars.length) missing.push('variations');
    vars.forEach((v, i) => { if (nonNeg(v.regular_price) == null) missing.push(`variations[${i}].regular_price`); });
  } else if (nonNeg(raw.regular_price) == null) {
    missing.push('regular_price');
  }
  if (nonNeg(raw.weight) == null) missing.push('weight');
  return missing;
}

// ── Submission form (vendor / staff) ─────────────────────────────────────────

export const MAX_SUBMISSION_PHOTOS = 15;
const MAX_VARIATIONS = 100;
const CONDITIONS = ['new', 'used', 'refurbished'];
const STOCK_STATUSES = ['instock', 'outofstock', 'onbackorder'];

const cleanAttrs = (attrs) =>
  (Array.isArray(attrs) ? attrs : [])
    .slice(0, 5)
    .map((a) => ({ name: text(a?.name, 60), value: text(a?.value, 120) }))
    .filter((a) => a.name && a.value);

const cleanStock = (src) => ({
  manage_stock: !!src?.manage_stock,
  stock_quantity: src?.manage_stock ? nonNeg(src?.stock_quantity) : null,
  stock_status: STOCK_STATUSES.includes(src?.stock_status) ? src.stock_status : 'instock',
});

/**
 * Keeps only known submission fields, trimmed and bounded. This is the trust boundary
 * for what vendors/staff type: anything else in the body is dropped.
 */
export function normalizeSubmissionRaw(input, type) {
  const r = input && typeof input === 'object' ? input : {};
  const raw = {
    name: text(r.name, 200),
    brand: text(r.brand, 100),
    model: text(r.model, 100),
    notes: text(r.notes, 3000),
    specifications: text(r.specifications, 3000),
    materials: text(r.materials, 500),
    condition: CONDITIONS.includes(r.condition) ? r.condition : '',
    weight: nonNeg(r.weight),
    length: nonNeg(r.length),
    width: nonNeg(r.width),
    height: nonNeg(r.height),
    ships_from_abroad: !!r.ships_from_abroad,
  };
  if (type === 'variable') {
    raw.attributes = (Array.isArray(r.attributes) ? r.attributes : []).slice(0, 5)
      .map((a) => ({ name: text(a?.name, 60), options: [...new Set((Array.isArray(a?.options) ? a.options : []).map((o) => text(o, 120)).filter(Boolean))].slice(0, 30) }))
      .filter((a) => a.name && a.options.length);
    const seen = new Set();
    raw.variations = (Array.isArray(r.variations) ? r.variations : []).slice(0, MAX_VARIATIONS)
      .map((v) => ({
        attributes: cleanAttrs(v?.attributes),
        regular_price: nonNeg(v?.regular_price),
        sale_price: nonNeg(v?.sale_price),
        cost_price: nonNeg(v?.cost_price),
        sku: text(v?.sku, 64),
        ...cleanStock(v),
        image_id: isUuid(v?.image_id) ? v.image_id : null,
      }))
      .filter((v) => {
        const k = variationKey(v.attributes);
        if (!v.attributes.length || seen.has(k)) return false;
        seen.add(k);
        return true;
      });
  } else {
    Object.assign(raw, {
      regular_price: nonNeg(r.regular_price),
      sale_price: nonNeg(r.sale_price),
      cost_price: nonNeg(r.cost_price),
      sku: text(r.sku, 64),
      ...cleanStock(r),
    });
  }
  return raw;
}

/** What still blocks sending a submission to the pool. Empty array = ready. */
export function submissionProblems(raw, type, uploadedPhotoCount) {
  const problems = [];
  if (!raw.name) problems.push('Add the product name.');
  if (uploadedPhotoCount < 1) problems.push('Add at least one photo.');
  const priceProblem = (p, label) => {
    if (p.regular_price == null || p.regular_price <= 0) problems.push(`Add the selling price${label}.`);
    else if (p.sale_price != null && p.sale_price >= p.regular_price) problems.push(`The sale price${label} must be lower than the selling price.`);
  };
  if (type === 'variable') {
    if (!raw.variations?.length) problems.push('Add at least one variation (for example a colour or size you have in stock).');
    (raw.variations || []).forEach((v) => priceProblem(v, ` for ${v.attributes.map((a) => a.value).join(' / ')}`));
  } else {
    priceProblem(raw, '');
  }
  return problems;
}

/** Image type from the file's own first bytes (never trust the browser's label). */
export function sniffImageType(bytes) {
  const b = bytes;
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b.length >= 12 && String.fromCharCode(...b.slice(0, 4)) === 'RIFF' && String.fromCharCode(...b.slice(8, 12)) === 'WEBP') return 'image/webp';
  return null;
}
