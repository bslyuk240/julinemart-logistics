/**
 * Versioned public/service API — /api/v1/* (see netlify.toml redirect to
 * this function; event.path retains the real incoming path, same pattern
 * as meta-ads.js / save-courier-credentials.js).
 *
 * Every request needs `Authorization: Bearer <service_api_key>`. Every
 * response is JSON, including errors: { "error": "message" }.
 *
 * This router is a mechanical translation of the capability manifest in
 * services/capabilityCatalog.js — that file is the source of truth for
 * what exists and what each capability id means; this file just wires
 * each enabled capability to its handler. GET /api/v1/capabilities serves
 * the manifest itself so a Custom API consumer (Skola Workforce or
 * anything else) can discover what's available without reading this code.
 *
 * PII is intentionally minimized for an external/agent audience: customer
 * email is only returned by orders.read (single order), list endpoints omit street addresses, and
 * rider live location is advertised in the manifest but not enabled —
 * see capabilityCatalog.js. Customer profile (name/phone) is available
 * under customers.read / customers.orders.read.
 */
import { authenticateServiceApiRequest, jsonError } from './services/serviceApiKeyAuth.js';
import { fetchSourceDetails, summarizeShipment, SHIPMENT_LIST_SELECT } from './services/shipmentSummary.js';
import { getCapabilityManifest } from './services/capabilityCatalog.js';
import { sendTransactionalEmail, sendTransactionalEmailBulk, RESEND_BATCH_LIMIT } from './services/emailNotifications.js';
import { sendPushViaPwa } from './services/pushSendProxy.js';
import { logNotificationHistory, PUSH_HISTORY_ACTION } from './services/notificationHistory.js';
import {
  getCampaigns as getMetaCampaigns,
  syncCampaigns as syncMetaCampaigns,
  getDrafts as getMetaDrafts,
  createDraft as createMetaDraft,
  approveDraft as approveMetaDraft,
  updateCampaignBudget as updateMetaCampaignBudget,
  updateCampaignStatus as updateMetaCampaignStatus,
  publishDraft as publishMetaDraft,
  getAccountInfo as getMetaAccountInfo,
  getRecommendations as getMetaRecommendations,
  uploadVideoToMeta as uploadMetaVideo,
  setVideoThumbnail as setMetaVideoThumbnail,
  TRUSTED_MEDIA_HOSTS,
} from './meta-ads.js';
import {
  postToFacebookPage,
  postToInstagram,
  getFacebookPageProfile,
  listFacebookPagePosts,
  getFacebookPageInsights,
  getInstagramProfile,
  listInstagramMedia,
  getInstagramInsights,
} from './services/metaOrganicPost.js';
import {
  sendWhatsAppText,
  sendWhatsAppTemplate,
  listWhatsAppThreads,
  readWhatsAppThread,
  listWhatsAppTemplates,
} from './services/internalWhatsapp.js';
import { sendWhatsAppTemplateToRecipients } from './helpers/giveawayHelpers.js';
import { signReturnImages } from './services/privateStorage.js';
import {
  listSubmissions,
  readSubmission,
  readSubmissionImages,
  updateSubmissionStatus,
  requestSubmissionInformation,
  createProductDraft,
  updateProductDraft,
  listTags,
  recordAgentTaskCost,
} from './services/productSubmissionsApi.js';
import { createRevision, listRevisions, listProductQuality } from './services/productRevisions.js';
import { applyProductUpdate } from './services/productUpdate.js';
import {
  readRewardsConfig,
  readRewardsSummary,
  readCustomerRewards,
  listReferralReview,
} from './services/rewards-public-api.js';

function json(statusCode, body) {
  return { statusCode, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}

function paginationParams(query) {
  const limit = Math.min(100, Math.max(1, Number(query.limit) || 25));
  const offset = Math.max(0, Number(query.offset) || 0);
  return { limit, offset };
}

// Strips characters significant to PostgREST's .or() filter-string syntax
// (comma separates conditions, parens nest logic groups) before a caller-
// supplied search term is spliced into one. Without this, a `q` containing
// a comma appends an independent filter clause against ANY column on the
// table — e.g. a key scoped only to orders.search (customer_name/order_number)
// could probe order_notes/payment_method, which are only meant to be
// reachable via the separate orders.read capability. Query-builder methods
// like .eq()/.ilike() parameterize correctly; only .or()'s raw string
// argument needs this.
function sanitizeSearchTerm(value) {
  return String(value || '').replace(/[,()%]/g, '').trim().slice(0, 200);
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// ── orders.* ────────────────────────────────────────────────────────────
const ORDER_LIST_FIELDS =
  'id, order_number, woocommerce_order_id, customer_name, delivery_city, delivery_state, delivery_zone, overall_status, payment_status, total_amount, created_at, updated_at';
const ORDER_DETAIL_FIELDS =
  'id, order_number, woocommerce_order_id, customer_name, customer_email, customer_phone, delivery_address, delivery_city, delivery_state, delivery_zone, delivery_lga, delivery_landmark, subtotal, total_amount, shipping_fee_paid, tax_amount, discount_amount, payment_status, overall_status, payment_method, paid_at, order_notes, special_instructions, created_at, updated_at';

async function listOrders(adminClient, query) {
  const { limit, offset } = paginationParams(query);
  let q = adminClient
    .from('orders')
    .select(ORDER_LIST_FIELDS, { count: 'exact' })
    .order('created_at', { ascending: false })
    .range(offset, offset + limit - 1);

  if (query.status) q = q.eq('overall_status', query.status);
  if (query.since) q = q.gte('created_at', query.since);
  const searchTerm = sanitizeSearchTerm(query.q);
  if (searchTerm) q = q.or(`customer_name.ilike.%${searchTerm}%,order_number.eq.${Number(searchTerm) || 0}`);

  const { data, error, count } = await q;
  if (error) return json(500, { error: error.message });
  return json(200, { data, count });
}

async function getOrder(adminClient, id) {
  const { data: order, error } = await adminClient.from('orders').select(ORDER_DETAIL_FIELDS).eq('id', id).maybeSingle();
  if (error) return json(500, { error: error.message });
  if (!order) return json(404, { error: 'Order not found' });

  const { data: subOrders } = await adminClient
    .from('sub_orders')
    .select('id, status, tracking_number, courier_waybill, vendor_id, hub_id, vendors ( store_name ), hubs ( name )')
    .eq('main_order_id', id);

  return json(200, {
    data: {
      ...order,
      sub_orders: (subOrders || []).map((so) => ({
        id: so.id,
        status: so.status,
        tracking_number: so.tracking_number,
        courier_waybill: so.courier_waybill,
        vendor_name: so.vendors?.store_name || null,
        hub_name: so.hubs?.name || null,
      })),
    },
  });
}

async function getOrderStatus(adminClient, id) {
  const { data, error } = await adminClient
    .from('orders')
    .select('id, order_number, overall_status, payment_status, updated_at')
    .eq('id', id)
    .maybeSingle();
  if (error) return json(500, { error: error.message });
  if (!data) return json(404, { error: 'Order not found' });
  return json(200, { data });
}

async function getOrderItems(adminClient, id) {
  const { data: order } = await adminClient.from('orders').select('id').eq('id', id).maybeSingle();
  if (!order) return json(404, { error: 'Order not found' });

  const { data, error } = await adminClient
    .from('order_items')
    .select('id, product_id, product_name, product_sku, variation_id, variation_details, unit_price, quantity, subtotal, tax, warranty_type, warranty_months')
    .eq('order_id', id);

  if (error) return json(500, { error: error.message });

  // order_items.product_id is the product uuid stored as text; resolve it to the
  // storefront link so agents can quote a product URL without a second lookup.
  const items = data || [];
  const productIds = [...new Set(items.map((i) => String(i.product_id)).filter((v) => /^[0-9a-f-]{36}$/i.test(v)))];
  const slugById = {};
  if (productIds.length) {
    const { data: prods } = await adminClient.from('products').select('id, slug').in('id', productIds);
    for (const pr of prods || []) slugById[pr.id] = pr.slug;
  }
  return json(200, { data: items.map((i) => ({ ...i, product_url: storefrontProductUrl(slugById[i.product_id]) })) });
}

// ── shipments.* ─────────────────────────────────────────────────────────
async function listShipments(adminClient, query, { delayedOnly = false } = {}) {
  const { limit, offset } = paginationParams(query);
  let q = adminClient
    .from('shipments')
    .select(SHIPMENT_LIST_SELECT, { count: 'exact' })
    .order('created_at', { ascending: false })
    .range(offset, offset + limit - 1);

  if (query.status) q = q.eq('status', query.status);

  if (delayedOnly) {
    const hours = Math.max(1, Number(query.hours) || 24);
    const cutoff = new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
    q = q
      .not('status', 'in', '(delivered,failed,cancelled,returned)')
      .lt('created_at', cutoff);
  }

  const { data: shipments, error, count } = await q;
  if (error) return json(500, { error: error.message });

  const { subOrderMap, manualMap } = await fetchSourceDetails(adminClient, shipments || []);
  const summarized = (shipments || [])
    .map((s) => summarizeShipment(s, subOrderMap, manualMap))
    .filter(Boolean);

  return json(200, { data: summarized, count });
}

async function getShipment(adminClient, id) {
  const { data: shipment, error } = await adminClient.from('shipments').select(SHIPMENT_LIST_SELECT).eq('id', id).maybeSingle();
  if (error) return json(500, { error: error.message });
  if (!shipment) return json(404, { error: 'Shipment not found' });

  const { subOrderMap, manualMap } = await fetchSourceDetails(adminClient, [shipment]);
  const summary = summarizeShipment(shipment, subOrderMap, manualMap);
  if (!summary) return json(404, { error: 'Shipment not found' });
  return json(200, { data: summary });
}

async function getShipmentTimeline(adminClient, id) {
  const { data: shipment } = await adminClient.from('shipments').select('id').eq('id', id).maybeSingle();
  if (!shipment) return json(404, { error: 'Shipment not found' });

  const { data, error } = await adminClient
    .from('tracking_events')
    .select('id, status, event_time, location_name, location_city, location_state, description, remarks, actor_type, actor_name, source, created_at')
    .eq('shipment_id', id)
    .order('event_time', { ascending: true });

  if (error) return json(500, { error: error.message });
  return json(200, { data: data || [] });
}

async function addShipmentNote(adminClient, id, body, apiKeyName) {
  const note = String(body?.note || '').trim();
  if (!note) return json(400, { error: 'note is required' });
  if (note.length > 2000) return json(400, { error: 'note must be 2000 characters or fewer' });

  const { data: shipment } = await adminClient.from('shipments').select('id').eq('id', id).maybeSingle();
  if (!shipment) return json(404, { error: 'Shipment not found' });

  const author = String(body?.author || apiKeyName || 'service-api').slice(0, 200);
  const { data: created, error } = await adminClient
    .from('shipment_notes')
    .insert({ shipment_id: id, source: 'api', author, note })
    .select('id, shipment_id, source, author, note, created_at')
    .single();

  if (error) return json(500, { error: error.message });
  return json(201, { data: created });
}

// ── vendors.* ───────────────────────────────────────────────────────────
// `id` is the uuid that campaign vouchers (vendor_ids) and campaign drafts (target_id) reference.
const VENDOR_LIST_FIELDS = 'id, store_name, store_slug, email, phone, city, state, is_active, total_orders, fulfilled_orders, created_at';
const VENDOR_DETAIL_FIELDS = `${VENDOR_LIST_FIELDS}, address, description, logo_url`;

async function listVendors(adminClient, query) {
  const { limit, offset } = paginationParams(query);
  let q = adminClient
    .from('vendors')
    .select(VENDOR_LIST_FIELDS, { count: 'exact' })
    .order('store_name', { ascending: true })
    .range(offset, offset + limit - 1);

  if (query.active === 'true') q = q.eq('is_active', true);
  if (query.active === 'false') q = q.eq('is_active', false);
  const vendorSearch = sanitizeSearchTerm(query.q);
  if (vendorSearch) q = q.or(`store_name.ilike.%${vendorSearch}%,store_slug.ilike.%${vendorSearch}%`);

  const { data, error, count } = await q;
  if (error) return json(500, { error: error.message });
  return json(200, { data, count });
}

async function getVendor(adminClient, id) {
  const { data, error } = await adminClient.from('vendors').select(VENDOR_DETAIL_FIELDS).eq('id', id).maybeSingle();
  if (error) return json(500, { error: error.message });
  if (!data) return json(404, { error: 'Vendor not found' });
  return json(200, { data });
}

async function getVendorOrders(adminClient, id, query) {
  const { data: vendor } = await adminClient.from('vendors').select('id').eq('id', id).maybeSingle();
  if (!vendor) return json(404, { error: 'Vendor not found' });

  const { limit, offset } = paginationParams(query);
  const { data, error, count } = await adminClient
    .from('sub_orders')
    .select('id, status, subtotal, created_at, orders:main_order_id ( order_number, overall_status )', { count: 'exact' })
    .eq('vendor_id', id)
    .order('created_at', { ascending: false })
    .range(offset, offset + limit - 1);

  if (error) return json(500, { error: error.message });
  return json(200, {
    data: (data || []).map((so) => ({
      id: so.id,
      status: so.status,
      subtotal: so.subtotal,
      created_at: so.created_at,
      order_number: so.orders?.order_number || null,
      order_status: so.orders?.overall_status || null,
    })),
    count,
  });
}

async function getVendorPerformance(adminClient, id) {
  const { data, error } = await adminClient
    .from('vendors')
    .select('id, store_name, total_orders, fulfilled_orders, average_processing_time_hours, seller_quality_score')
    .eq('id', id)
    .maybeSingle();
  if (error) return json(500, { error: error.message });
  if (!data) return json(404, { error: 'Vendor not found' });
  return json(200, { data });
}

const CUSTOMER_PUBLIC_FIELDS = 'id, first_name, last_name, phone, created_at';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function resolveCustomer(adminClient, idOrPhone) {
  const key = String(idOrPhone || '').trim();
  if (!key) return { status: 400, error: 'Customer id is required' };

  if (UUID_RE.test(key)) {
    const { data, error } = await adminClient.from('customers').select(CUSTOMER_PUBLIC_FIELDS).eq('id', key).maybeSingle();
    if (error) return { status: 500, error: error.message };
    if (!data) return { status: 404, error: 'Customer not found' };
    return { customer: data };
  }

  const digits = key.replace(/\D/g, '');
  if (digits.length < 7) return { status: 404, error: 'Customer not found' };
  const last10 = digits.slice(-10);
  const { data, error } = await adminClient
    .from('customers')
    .select(CUSTOMER_PUBLIC_FIELDS)
    .like('phone', `%${last10}%`)
    .limit(5);
  if (error) return { status: 500, error: error.message };
  const rows = data || [];
  if (rows.length === 0) return { status: 404, error: 'Customer not found' };
  if (rows.length > 1) {
    return { status: 400, error: 'Multiple customers match that phone', matches: rows.map((r) => r.id) };
  }
  return { customer: rows[0] };
}

async function getCustomer(adminClient, idOrPhone) {
  const found = await resolveCustomer(adminClient, idOrPhone);
  if (!found.customer) {
    return json(found.status, { error: found.error, ...(found.matches ? { matches: found.matches } : {}) });
  }
  const c = found.customer;
  const name = [c.first_name, c.last_name].filter(Boolean).join(' ').trim() || null;
  return json(200, { data: { id: c.id, name, first_name: c.first_name || null, last_name: c.last_name || null, phone: c.phone || null, created_at: c.created_at } });
}

// Buyers only: customers with at least one paid order. Email is never returned.
async function listCustomers(adminClient, query) {
  const { limit, offset } = paginationParams(query);
  let since = null;
  if (query.since) {
    const d = new Date(query.since);
    if (Number.isNaN(d.getTime())) return json(400, { error: 'since must be an ISO datetime' });
    since = d.toISOString();
  }
  const q = query.q ? String(query.q).slice(0, 80) : null;
  const { data, error } = await adminClient.rpc('list_customers_with_orders', {
    p_limit: limit, p_offset: offset, p_since: since, p_q: q,
  });
  if (error) return json(500, { error: error.message });
  const rows = data || [];
  return json(200, {
    data: rows.map((r) => ({
      id: r.customer_id || null,
      name: [r.first_name, r.last_name].filter(Boolean).join(' ').trim() || null,
      phone: r.phone || null,
      order_count: Number(r.order_count),
      total_spent: Number(r.total_spent),
      first_order_at: r.first_order_at,
      last_order_at: r.last_order_at,
    })),
    count: rows.length ? Number(rows[0].total_count) : 0,
  });
}

// Every customer/lead INCLUDING email, with purchase flags. Separate capability
// from listCustomers (buyers-only, no email) because it exposes contact data.
async function listCustomerLeads(adminClient, query) {
  const { limit, offset } = paginationParams(query);
  let since = null;
  if (query.since) {
    const d = new Date(query.since);
    if (Number.isNaN(d.getTime())) return json(400, { error: 'since must be an ISO datetime' });
    since = d.toISOString();
  }
  let hasOrdered = null;
  if (query.has_ordered === 'true') hasOrdered = true;
  else if (query.has_ordered === 'false') hasOrdered = false;
  const q = query.q ? String(query.q).slice(0, 80) : null;
  const { data, error } = await adminClient.rpc('list_customer_leads', {
    p_limit: limit, p_offset: offset, p_q: q, p_has_ordered: hasOrdered, p_since: since,
  });
  if (error) return json(500, { error: error.message });
  const rows = data || [];
  return json(200, {
    data: rows.map((r) => ({
      id: r.customer_id || null,
      name: [r.first_name, r.last_name].filter(Boolean).join(' ').trim() || null,
      email: r.email || null,
      phone: r.phone || null,
      signed_up_at: r.signed_up_at,
      has_ordered: !!r.has_ordered,
      order_count: Number(r.order_count),
      total_spent: Number(r.total_spent),
      last_order_at: r.last_order_at,
    })),
    count: rows.length ? Number(rows[0].total_count) : 0,
  });
}

async function getCustomerOrders(adminClient, idOrPhone, query) {
  const found = await resolveCustomer(adminClient, idOrPhone);
  if (!found.customer) {
    return json(found.status, { error: found.error, ...(found.matches ? { matches: found.matches } : {}) });
  }
  const phone = String(found.customer.phone || '').replace(/\D/g, '');
  const last10 = phone.slice(-10);
  if (last10.length < 7) return json(200, { data: [], count: 0 });

  const { limit, offset } = paginationParams(query);
  let q = adminClient
    .from('orders')
    .select(ORDER_LIST_FIELDS, { count: 'exact' })
    .like('customer_phone', `%${last10}%`)
    .order('created_at', { ascending: false })
    .range(offset, offset + limit - 1);
  if (query.status) q = q.eq('overall_status', query.status);

  const { data, error, count } = await q;
  if (error) return json(500, { error: error.message });
  return json(200, { data: data || [], count });
}

// ── gift.* ──────────────────────────────────────────────────────────────
const GIFT_BOX_LIST_FIELDS = 'id, slug, name, description, image_url, list_price, active, recipient_types, occasion_types, sku, average_rating, rating_count, gift_fulfilment_centre_id';
const GIFT_BOX_ITEM_FIELDS = `
  id, product_id, variation_id, quantity, sort_order, line_source, pool_sourced_item_id,
  products (
    id, name, slug, sku, status, type, regular_price, sale_price, stock_status, stock_quantity,
    short_description, description,
    product_images ( src, position, is_thumbnail, variation_id )
  ),
  gift_pool_sourced_items ( id, name, sku, description, image_url, gift_category, available_qty, active )
`;

function storefrontGiftBoxUrl(slug) {
  if (!slug) return null;
  const base = (process.env.PWA_BASE_URL || 'https://julinemart.com').replace(/\/+$/, '');
  return `${base}/gifts/boxes/${slug}`;
}

function presentGiftBox(row) {
  const presented = { ...row, product_url: storefrontGiftBoxUrl(row.slug) };
  if ('gallery_urls' in row) {
    presented.gallery_urls = Array.isArray(row.gallery_urls) ? row.gallery_urls : [];
  }
  return presented;
}

function presentSourcedGiftItem(item) {
  return {
    id: item.id,
    name: item.name || null,
    sku: item.sku || null,
    description: item.description || null,
    image_url: item.image_url || null,
    product_url: null,
    gift_category: item.gift_category || null,
    stock_quantity: item.available_qty ?? null,
    status: item.active === false ? 'inactive' : 'published',
  };
}

function presentGiftBoxItem(row) {
  const sourced = row.line_source === 'jlo_sourced' || (!row.product_id && row.pool_sourced_item_id);
  return {
    id: row.id,
    product_id: sourced ? null : row.product_id,
    variation_id: row.variation_id || null,
    quantity: row.quantity,
    sort_order: row.sort_order,
    line_source: sourced ? 'jlo_sourced' : (row.line_source || 'catalog'),
    pool_sourced_item_id: row.pool_sourced_item_id || null,
    product: sourced
      ? (row.gift_pool_sourced_items ? presentSourcedGiftItem(row.gift_pool_sourced_items) : null)
      : (row.products ? presentProduct(row.products) : null),
  };
}

async function listGiftBoxes(adminClient, query) {
  const { limit, offset } = paginationParams(query);
  let q = adminClient
    .from('gift_boxes')
    .select(GIFT_BOX_LIST_FIELDS, { count: 'exact' })
    .order('sort_order', { ascending: true })
    .range(offset, offset + limit - 1);

  if (query.active === 'true') q = q.eq('active', true);
  if (query.active === 'false') q = q.eq('active', false);
  if (query.occasion) q = q.contains('occasion_types', [String(query.occasion).trim()]);
  if (query.recipient) q = q.contains('recipient_types', [String(query.recipient).trim()]);
  const searchTerm = sanitizeSearchTerm(query.q);
  if (searchTerm) q = q.or(`name.ilike.%${searchTerm}%,sku.ilike.%${searchTerm}%,slug.ilike.%${searchTerm}%`);

  const { data, error, count } = await q;
  if (error) return json(500, { error: error.message });
  return json(200, { data: (data || []).map(presentGiftBox), count });
}

async function getGiftBox(adminClient, id) {
  const { data: box, error } = await adminClient.from('gift_boxes').select(`${GIFT_BOX_LIST_FIELDS}, gallery_urls`).eq('id', id).maybeSingle();
  if (error) return json(500, { error: error.message });
  if (!box) return json(404, { error: 'Gift box not found' });

  const { data: items, error: itemsError } = await adminClient
    .from('gift_box_items')
    .select(GIFT_BOX_ITEM_FIELDS)
    .eq('gift_box_id', id)
    .order('sort_order', { ascending: true });
  if (itemsError) return json(500, { error: itemsError.message });

  return json(200, { data: { ...presentGiftBox(box), items: (items || []).map(presentGiftBoxItem) } });
}

const GIFT_ORDER_LIST_FIELDS = 'id, order_id, gift_box_id, gift_fulfilment_centre_id, gift_status, recipient_city, recipient_state, occasion, requested_delivery_date, created_at, updated_at';
const GIFT_ORDER_DETAIL_FIELDS = `${GIFT_ORDER_LIST_FIELDS}, recipient_name, recipient_phone, recipient_address, recipient_zone, gift_message, sender_visible, customer_subtotal, pack_photo_url, qc_notes, packed_at, dispatched_at, completed_at, occasion_date`;

async function listGiftOrders(adminClient, query) {
  const { limit, offset } = paginationParams(query);
  let q = adminClient
    .from('gift_orders')
    .select(GIFT_ORDER_LIST_FIELDS, { count: 'exact' })
    .order('created_at', { ascending: false })
    .range(offset, offset + limit - 1);

  if (query.status) q = q.eq('gift_status', query.status);

  const { data, error, count } = await q;
  if (error) return json(500, { error: error.message });
  return json(200, { data, count });
}

async function getGiftOrder(adminClient, id) {
  const { data, error } = await adminClient.from('gift_orders').select(GIFT_ORDER_DETAIL_FIELDS).eq('id', id).maybeSingle();
  if (error) return json(500, { error: error.message });
  if (!data) return json(404, { error: 'Gift order not found' });
  return json(200, { data });
}

async function getGiftOrderEvents(adminClient, id) {
  const { data: giftOrder } = await adminClient.from('gift_orders').select('id').eq('id', id).maybeSingle();
  if (!giftOrder) return json(404, { error: 'Gift order not found' });

  const { data, error } = await adminClient
    .from('gift_order_events')
    .select('id, status, note, actor_email, created_at')
    .eq('gift_order_id', id)
    .order('created_at', { ascending: true });

  if (error) return json(500, { error: error.message });
  return json(200, { data: data || [] });
}

async function listGiftFulfilmentCentres(adminClient, query) {
  const { limit, offset } = paginationParams(query);
  const { data, error, count } = await adminClient
    .from('gift_fulfilment_centres')
    .select('id, name, code, country, state, city, address, active, is_default, supported_delivery_zones, cutoff_time, same_day_supported, next_day_supported', { count: 'exact' })
    .order('name', { ascending: true })
    .range(offset, offset + limit - 1);

  if (error) return json(500, { error: error.message });
  return json(200, { data, count });
}

async function listGiftPackagingTypes(adminClient, query) {
  const { limit, offset } = paginationParams(query);
  let q = adminClient
    .from('gift_packaging_types')
    .select('id, code, name, description, price, max_items, sku, active', { count: 'exact' })
    .order('sort_order', { ascending: true })
    .range(offset, offset + limit - 1);

  if (query.active === 'true') q = q.eq('active', true);

  const { data, error, count } = await q;
  if (error) return json(500, { error: error.message });
  return json(200, { data, count });
}

// ── riders.* ────────────────────────────────────────────────────────────
async function listRiders(adminClient, query) {
  const { limit, offset } = paginationParams(query);
  let q = adminClient
    .from('riders')
    .select('id, full_name, phone, status, is_online, last_online_at, created_at', { count: 'exact' })
    .order('created_at', { ascending: false })
    .range(offset, offset + limit - 1);

  if (query.status) q = q.eq('status', query.status);
  if (query.online === 'true') q = q.eq('is_online', true);

  const { data, error, count } = await q;
  if (error) return json(500, { error: error.message });
  return json(200, { data, count });
}

async function getRider(adminClient, id) {
  const { data, error } = await adminClient
    .from('riders')
    .select('id, full_name, email, phone, status, vehicle_type, vehicle_plate, is_online, last_online_at, approved_at, created_at, updated_at')
    .eq('id', id)
    .maybeSingle();
  if (error) return json(500, { error: error.message });
  if (!data) return json(404, { error: 'Rider not found' });
  return json(200, { data });
}

async function getRiderStatus(adminClient, id) {
  const { data, error } = await adminClient
    .from('riders')
    .select('id, full_name, phone, status, is_online, last_online_at, updated_at')
    .eq('id', id)
    .maybeSingle();

  if (error) return json(500, { error: error.message });
  if (!data) return json(404, { error: 'Rider not found' });
  return json(200, { data });
}

// ── catalogue: products.* / categories.* ───────────────────────────────
const PRODUCT_LIST_FIELDS =
  'id, name, slug, sku, status, type, regular_price, sale_price, stock_status, stock_quantity, vendor_id, average_rating, rating_count, created_at, updated_at, product_images(src, position, is_thumbnail, variation_id), product_category_map(category_id)';
const PRODUCT_DETAIL_FIELDS =
  `${PRODUCT_LIST_FIELDS}, description, short_description, seo_title, seo_description, weight, length, width, height, is_virtual, manage_stock, warranty_type, warranty_months, product_tag_map(tag_id), product_variations(id, sku, attributes, regular_price, sale_price, manage_stock, stock_quantity, stock_status, is_active)`;

function storefrontProductUrl(slug) {
  if (!slug) return null;
  const base = (process.env.PWA_BASE_URL || 'https://julinemart.com').replace(/\/+$/, '');
  return `${base}/product/${slug}`;
}

function primaryProductImage(images) {
  const rows = (images || []).filter((img) => img && !img.variation_id && img.src);
  if (!rows.length) return null;
  const thumb = rows.find((img) => img.is_thumbnail);
  const chosen = thumb || rows.slice().sort((a, b) => (a.position ?? 0) - (b.position ?? 0))[0];
  return chosen.src;
}

function presentProduct(row) {
  const { product_images, product_category_map, ...rest } = row;
  return {
    ...rest,
    category_ids: (product_category_map || []).map((m) => m.category_id),
    image_url: primaryProductImage(product_images),
    product_url: storefrontProductUrl(row.slug),
  };
}

async function listProducts(adminClient, query) {
  const { limit, offset } = paginationParams(query);
  let q = adminClient
    .from('products')
    .select(PRODUCT_LIST_FIELDS, { count: 'exact' })
    .order('created_at', { ascending: false })
    .range(offset, offset + limit - 1);

  if (query.status) q = q.eq('status', query.status);
  if (query.vendor_id) q = q.eq('vendor_id', query.vendor_id);
  if (query.stock_status) q = q.eq('stock_status', query.stock_status);
  if (query.category_id) {
    if (!UUID_RE.test(String(query.category_id))) return json(400, { error: 'category_id must be a uuid (see categories.list)' });
    const { data: mapped, error: mapErr } = await adminClient
      .from('product_category_map')
      .select('product_id')
      .eq('category_id', query.category_id)
      .limit(5000);
    if (mapErr) return json(500, { error: mapErr.message });
    const ids = (mapped || []).map((m) => m.product_id);
    if (!ids.length) return json(200, { data: [], count: 0 });
    q = q.in('id', ids);
  }
  const searchTerm = sanitizeSearchTerm(query.q);
  if (searchTerm) q = q.or(`name.ilike.%${searchTerm}%,sku.ilike.%${searchTerm}%`);

  const { data, error, count } = await q;
  if (error) return json(500, { error: error.message });
  return json(200, { data: (data || []).map(presentProduct), count });
}

async function getProduct(adminClient, id) {
  const { data, error } = await adminClient.from('products').select(PRODUCT_DETAIL_FIELDS.replace('product_images(src,', 'product_images(id, alt, src,')).eq('id', id).maybeSingle();
  if (error) return json(500, { error: error.message });
  if (!data) return json(404, { error: 'Product not found' });
  const { product_tag_map, product_variations, ...row } = data;
  row.variations = product_variations || [];
  // Gallery photos with ids and alt text, so an agent can suggest alt text (products.revision.create).
  const images = (data.product_images || []).filter((i) => !i.variation_id)
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
    .map((i) => ({ id: i.id, src: i.src, alt: i.alt || '' }));
  return json(200, { data: { ...presentProduct(row), tag_ids: (product_tag_map || []).map((m) => m.tag_id), images } });
}

// Who created, last updated or deleted this product — reads the staff activity
// log catalog-product-upsert.js now writes to. Resolves user_id to a staff name
// the same way the internal Activity Logs admin page does, since an external
// agent audience has no use for an internal uuid.
async function getProductActivity(adminClient, id) {
  const { data: product } = await adminClient.from('products').select('id').eq('id', id).maybeSingle();
  if (!product) return json(404, { error: 'Product not found' });

  const { data: logs, error } = await adminClient
    .from('activity_logs')
    .select('user_id, actor_email, action, details, created_at')
    .eq('resource_type', 'products')
    .eq('resource_id', id)
    .order('created_at', { ascending: false })
    .limit(50);
  if (error) return json(500, { error: error.message });

  const userIds = [...new Set((logs || []).map((l) => l.user_id).filter(Boolean))];
  let usersById = {};
  if (userIds.length) {
    const { data: users } = await adminClient.from('users').select('id, full_name, role').in('id', userIds);
    usersById = Object.fromEntries((users || []).map((u) => [u.id, u]));
  }

  const data = (logs || []).map((log) => ({
    action: log.action,
    actor_name: usersById[log.user_id]?.full_name || null,
    actor_email: log.actor_email,
    actor_role: usersById[log.user_id]?.role || null,
    details: log.details,
    created_at: log.created_at,
  }));

  return json(200, { data });
}

async function listCategories(adminClient, query) {
  const { limit, offset } = paginationParams(query);
  let q = adminClient
    .from('categories')
    .select('id, name, slug, parent_id, description, display_order', { count: 'exact' })
    .order('display_order', { ascending: true })
    .range(offset, offset + limit - 1);
  if (query.parent_id) q = q.eq('parent_id', query.parent_id);
  const catSearch = sanitizeSearchTerm(query.q);
  if (catSearch) q = q.or(`name.ilike.%${catSearch}%,slug.ilike.%${catSearch}%`);
  const { data, error, count } = await q;

  if (error) return json(500, { error: error.message });
  return json(200, { data, count });
}

// ── returns.* ───────────────────────────────────────────────────────────
const RETURN_LIST_FIELDS = 'id, order_number, status, reason, reason_code, complaint_type, preferred_resolution, refund_amount, refund_status, created_at, updated_at';
const RETURN_DETAIL_FIELDS = `${RETURN_LIST_FIELDS}, customer_name, hub_id, reason_note, images, evidence_urls, fez_tracking, inspection_result, inspection_notes, inspected_at, refund_method, refund_currency, refund_initiated_at, refund_expected_by, refund_completed_at, rejection_reason, seller_response, seller_responded_at, resolution_timeline`;

async function listReturns(adminClient, query) {
  const { limit, offset } = paginationParams(query);
  let q = adminClient
    .from('return_requests')
    .select(RETURN_LIST_FIELDS, { count: 'exact' })
    .order('created_at', { ascending: false })
    .range(offset, offset + limit - 1);

  if (query.status) q = q.eq('status', query.status);

  const { data, error, count } = await q;
  if (error) return json(500, { error: error.message });
  return json(200, { data, count });
}

async function getReturn(adminClient, id) {
  const { data, error } = await adminClient.from('return_requests').select(RETURN_DETAIL_FIELDS).eq('id', id).maybeSingle();
  if (error) return json(500, { error: error.message });
  if (!data) return json(404, { error: 'Return request not found' });
  return json(200, { data: await signReturnImages(adminClient, data, 7 * 24 * 60 * 60) });
}

async function getReturnShipments(adminClient, id) {
  const { data: returnRequest } = await adminClient.from('return_requests').select('id').eq('id', id).maybeSingle();
  if (!returnRequest) return json(404, { error: 'Return request not found' });

  const { data, error } = await adminClient
    .from('return_shipments')
    .select('id, method, return_code, status, fez_tracking, waybill_number, destination_type, destination_address, tracking_submitted_at, created_at, updated_at')
    .eq('return_request_id', id)
    .order('created_at', { ascending: false });

  if (error) return json(500, { error: error.message });
  return json(200, { data: data || [] });
}

// ── finance.* ──────────────────────────────────────────────────────────
const PNL_FIELDS = 'period, revenue, commission_revenue, margin_revenue, shipping_revenue, gross_sales, expenses, gross_profit, profit_margin_pct, vat_collected, order_count';
const EXPENSE_LIST_FIELDS = 'id, category, subcategory, description, amount, currency, payment_method, paid_to, tax_deductible, vat_amount, paid_at, fiscal_year, fiscal_month';
const VENDOR_DEBIT_FIELDS = 'id, vendor_id, return_request_id, amount, status, recovery_method, notes, created_at, updated_at';
const VENDOR_DEBIT_STATUSES = ['pending', 'deducted', 'paid_back', 'waived'];
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

async function getMonthlyPnl(adminClient, query) {
  const limit = Math.min(36, Math.max(1, Number(query.limit) || 12));
  if (query.since && !MONTH_RE.test(query.since)) return json(400, { error: 'since must be YYYY-MM' });
  if (query.until && !MONTH_RE.test(query.until)) return json(400, { error: 'until must be YYYY-MM' });

  let q = adminClient.from('monthly_pnl_view').select(PNL_FIELDS).order('period', { ascending: false }).limit(limit);
  if (query.since) q = q.gte('period', query.since);
  if (query.until) q = q.lte('period', query.until);

  const { data, error } = await q;
  if (error) return json(500, { error: error.message });
  return json(200, { data: data || [] });
}

async function listOperatingExpenses(adminClient, query) {
  const { limit, offset } = paginationParams(query);
  let q = adminClient
    .from('ledger_expenses')
    .select(EXPENSE_LIST_FIELDS, { count: 'exact' })
    .order('paid_at', { ascending: false })
    .range(offset, offset + limit - 1);

  if (query.category) q = q.eq('category', query.category);
  if (query.since) q = q.gte('paid_at', query.since);
  if (query.until) q = q.lte('paid_at', query.until);

  const { data, error, count } = await q;
  if (error) return json(500, { error: error.message });
  return json(200, { data, count });
}

async function listVendorReturnDebits(adminClient, query) {
  const { limit, offset } = paginationParams(query);
  if (query.status && !VENDOR_DEBIT_STATUSES.includes(query.status)) {
    return json(400, { error: `status must be one of: ${VENDOR_DEBIT_STATUSES.join(', ')}` });
  }

  let q = adminClient
    .from('vendor_return_debits')
    .select(VENDOR_DEBIT_FIELDS, { count: 'exact' })
    .order('created_at', { ascending: false })
    .range(offset, offset + limit - 1);

  if (query.vendor_id) q = q.eq('vendor_id', query.vendor_id);
  if (query.status) q = q.eq('status', query.status);

  const { data, error, count } = await q;
  if (error) return json(500, { error: error.message });
  return json(200, { data, count });
}

// ── influencers.* ───────────────────────────────────────────────────────
const INFLUENCER_LIST_FIELDS = 'id, name, handle, platform, coupon_code, tier, status, total_orders, total_sales, commission_rate, total_commission_earned, total_commission_paid, start_date, last_sale_date, created_at';
const INFLUENCER_DETAIL_FIELDS = `${INFLUENCER_LIST_FIELDS}, email, phone, shipping_discount_type, shipping_discount_value, minimum_order_value, maximum_uses, commission_based_on`;

async function listInfluencers(adminClient, query) {
  const { limit, offset } = paginationParams(query);
  let q = adminClient
    .from('influencers')
    .select(INFLUENCER_LIST_FIELDS, { count: 'exact' })
    .order('created_at', { ascending: false })
    .range(offset, offset + limit - 1);

  if (query.status) q = q.eq('status', query.status);
  if (query.tier) q = q.eq('tier', query.tier);

  const { data, error, count } = await q;
  if (error) return json(500, { error: error.message });
  return json(200, { data, count });
}

async function getInfluencer(adminClient, id) {
  const { data, error } = await adminClient.from('influencers').select(INFLUENCER_DETAIL_FIELDS).eq('id', id).maybeSingle();
  if (error) return json(500, { error: error.message });
  if (!data) return json(404, { error: 'Influencer not found' });
  return json(200, { data });
}

async function getInfluencerSales(adminClient, id, query) {
  const { data: influencer } = await adminClient.from('influencers').select('id').eq('id', id).maybeSingle();
  if (!influencer) return json(404, { error: 'Influencer not found' });

  const { limit, offset } = paginationParams(query);
  const { data, error, count } = await adminClient
    .from('influencer_sales')
    .select('id, order_number, product_total, influencer_commission_rate, influencer_commission_amount, commission_status, sale_date, order_status, payment_date, notes, created_at', { count: 'exact' })
    .eq('influencer_id', id)
    .order('sale_date', { ascending: false })
    .range(offset, offset + limit - 1);

  if (error) return json(500, { error: error.message });
  return json(200, { data, count });
}

// ── custom_orders.* ─────────────────────────────────────────────────────
const CUSTOM_ORDER_LIST_FIELDS = 'id, order_id, order_item_id, status, price_adjustment, approved_at, created_at, updated_at';

async function listCustomOrders(adminClient, query) {
  const { limit, offset } = paginationParams(query);
  let q = adminClient
    .from('custom_order_specs')
    .select(CUSTOM_ORDER_LIST_FIELDS, { count: 'exact' })
    .order('created_at', { ascending: false })
    .range(offset, offset + limit - 1);

  if (query.status) q = q.eq('status', query.status);
  if (query.order_id) q = q.eq('order_id', query.order_id);

  const { data, error, count } = await q;
  if (error) return json(500, { error: error.message });
  return json(200, { data, count });
}

async function getCustomOrder(adminClient, id) {
  const { data, error } = await adminClient
    .from('custom_order_specs')
    .select(`${CUSTOM_ORDER_LIST_FIELDS}, field_values, schema_id, approved_proof_url`)
    .eq('id', id)
    .maybeSingle();
  if (error) return json(500, { error: error.message });
  if (!data) return json(404, { error: 'Custom order spec not found' });
  return json(200, { data });
}

// ── campaigns.* ─────────────────────────────────────────────────────────
const CAMPAIGN_LIST_FIELDS = 'id, slug, internal_name, public_title, campaign_objective, status, approval_status, start_date, end_date, target_type, created_at, updated_at';

async function listCampaigns(adminClient, query) {
  const { limit, offset } = paginationParams(query);
  let q = adminClient
    .from('campaigns')
    .select(CAMPAIGN_LIST_FIELDS, { count: 'exact' })
    .order('created_at', { ascending: false })
    .range(offset, offset + limit - 1);

  if (query.status) q = q.eq('status', query.status);
  if (query.approval_status) q = q.eq('approval_status', query.approval_status);

  const { data, error, count } = await q;
  if (error) return json(500, { error: error.message });
  return json(200, { data, count });
}

async function getCampaign(adminClient, id) {
  const { data, error } = await adminClient
    .from('campaigns')
    .select(`${CAMPAIGN_LIST_FIELDS}, target_id, template_id, section_layout, hero_config, product_selection_rules, offer_config, meta_seo, vendor_id`)
    .eq('id', id)
    .maybeSingle();
  if (error) return json(500, { error: error.message });
  if (!data) return json(404, { error: 'Campaign not found' });
  return json(200, { data });
}

function slugifyCampaignTitle(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
}

/**
 * campaigns.giveaway.submit — deliberately narrow input surface. Whitelists
 * exactly the marketing-facts fields an agent may set; anything financial
 * (voucher links, discount terms) or lifecycle-controlling (status,
 * approval_status, campaign_kind) is fixed server-side, never taken from the
 * caller, so a Custom API key can't grant itself more than "propose a draft."
 * Lands as approval_status='pending' in the SAME queue vendor-submitted
 * campaigns use (admin-vendor-campaigns.js) — no separate approval path.
 */
async function submitGiveawayCampaign(adminClient, body) {
  const publicTitle = String(body.public_title || '').trim();
  const secretCode = String(body.secret_code || '').trim();
  const grandPrizeDescription = String(body.grand_prize_description || '').trim();
  if (!publicTitle || !secretCode || !grandPrizeDescription) {
    return json(400, { error: 'public_title, secret_code, and grand_prize_description are required' });
  }

  const heroHeadline = String(body.hero_headline || publicTitle).trim();
  const heroSubtitle = String(body.hero_subtitle || '').trim();
  const startDate = body.start_date ? new Date(body.start_date).toISOString() : null;
  const endDate = body.end_date ? new Date(body.end_date).toISOString() : null;
  const entryLimit = body.entry_limit != null ? Number(body.entry_limit) : null;
  const earlyBirdLimit = body.early_bird_limit != null ? Number(body.early_bird_limit) : null;

  const baseSlug = slugifyCampaignTitle(publicTitle) || 'giveaway';
  const slug = `${baseSlug}-${Math.random().toString(36).slice(2, 6)}`;

  const payload = {
    internal_name: `[Skola proposal] ${publicTitle}`.slice(0, 120),
    public_title: publicTitle,
    slug,
    campaign_objective: 'ai_proposed_giveaway',
    status: 'draft',
    campaign_kind: 'giveaway',
    target_type: 'general',
    approval_status: 'pending',
    submitted_via: 'skola_agent',
    submitted_at: new Date().toISOString(),
    start_date: startDate,
    end_date: endDate,
    secret_code: secretCode,
    entry_limit: Number.isFinite(entryLimit) ? entryLimit : null,
    early_bird_limit: Number.isFinite(earlyBirdLimit) ? earlyBirdLimit : null,
    grand_prize_description: grandPrizeDescription,
    hero_config: { headline: heroHeadline, subtitle: heroSubtitle, ctaLabel: 'Enter Now' },
    product_selection_rules: {},
    review_rules: {},
  };

  const { data: created, error: insertError } = await adminClient
    .from('campaigns')
    .insert(payload)
    .select('id, slug, approval_status, status')
    .single();

  if (insertError) {
    if (insertError.code === '23505') {
      return json(409, { error: 'Generated slug collided — retry the request' });
    }
    return json(500, { error: insertError.message });
  }

  const sections = [
    { campaign_id: created.id, section_type: 'hero', order_index: 0, is_visible: true, config: {} },
    { campaign_id: created.id, section_type: 'giveaway_entry', order_index: 1, is_visible: true, config: {} },
    { campaign_id: created.id, section_type: 'cta_footer', order_index: 2, is_visible: true, config: {} },
  ];
  const { error: sectionError } = await adminClient.from('campaign_sections').insert(sections);
  if (sectionError) return json(500, { error: sectionError.message });

  return json(201, {
    data: {
      ...created,
      message: 'Submitted for review in JulineMart\'s campaign approval queue — a human will attach the real reward voucher(s) and activate it after review.',
    },
  });
}

/**
 * campaigns.giveaway.update — same whitelist as submit. Only the agent's own
 * giveaway rows that are still draft + pending can be edited, so a key cannot
 * rewrite a live drop, a human-owned campaign, or a merchandising draft.
 * Voucher, status, approval, kind, and slug are never taken from the body.
 */
function giveawayDatePatch(value, field) {
  if (value === null || value === '') return null;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return { error: `${field} must be an ISO datetime` };
  return parsed.toISOString();
}

function giveawayLimitPatch(value, field) {
  if (value === null || value === '') return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) return { error: `${field} must be a non-negative integer` };
  return n;
}

async function updateGiveawayCampaign(adminClient, id, body) {
  if (!UUID_RE.test(String(id || ''))) return json(400, { error: 'Campaign id must be a uuid' });
  if (!isPlainObject(body)) return json(400, { error: 'Invalid JSON body' });

  const { data: existing, error: findErr } = await adminClient
    .from('campaigns')
    .select('id, public_title, hero_config, status, approval_status, submitted_via, campaign_kind')
    .eq('id', id)
    .maybeSingle();
  if (findErr) return json(500, { error: findErr.message });
  if (!existing) return json(404, { error: 'Campaign not found' });
  if (existing.submitted_via !== 'skola_agent' || existing.campaign_kind !== 'giveaway' || existing.status !== 'draft' || existing.approval_status !== 'pending') {
    return json(403, { error: 'Only your own giveaway submissions that are still pending review can be edited' });
  }

  const patch = {};
  if (body.public_title !== undefined) {
    const publicTitle = String(body.public_title || '').trim();
    if (!publicTitle) return json(400, { error: 'public_title cannot be empty' });
    patch.public_title = publicTitle;
    patch.internal_name = `[Skola proposal] ${publicTitle}`.slice(0, 120);
  }
  if (body.secret_code !== undefined) {
    const secretCode = String(body.secret_code || '').trim();
    if (!secretCode) return json(400, { error: 'secret_code cannot be empty' });
    patch.secret_code = secretCode;
  }
  if (body.grand_prize_description !== undefined) {
    const description = String(body.grand_prize_description || '').trim();
    if (!description) return json(400, { error: 'grand_prize_description cannot be empty' });
    patch.grand_prize_description = description;
  }
  if (body.hero_headline !== undefined || body.hero_subtitle !== undefined) {
    const hero = { ...(existing.hero_config || {}) };
    if (body.hero_headline !== undefined) {
      hero.headline = String(body.hero_headline || '').trim() || patch.public_title || existing.public_title;
    }
    if (body.hero_subtitle !== undefined) hero.subtitle = String(body.hero_subtitle || '').trim();
    if (!hero.ctaLabel) hero.ctaLabel = 'Enter Now';
    patch.hero_config = hero;
  }
  for (const field of ['start_date', 'end_date']) {
    if (body[field] === undefined) continue;
    const next = giveawayDatePatch(body[field], field);
    if (next && next.error) return json(400, { error: next.error });
    patch[field] = next;
  }
  for (const field of ['entry_limit', 'early_bird_limit']) {
    if (body[field] === undefined) continue;
    const next = giveawayLimitPatch(body[field], field);
    if (next && next.error) return json(400, { error: next.error });
    patch[field] = next;
  }

  if (Object.keys(patch).length === 0) {
    return json(400, { error: 'No editable fields supplied. Send any of public_title, secret_code, grand_prize_description, hero_headline, hero_subtitle, start_date, end_date, entry_limit, early_bird_limit' });
  }

  patch.updated_at = new Date().toISOString();
  const { error } = await adminClient.from('campaigns').update(patch).eq('id', id);
  if (error) return json(500, { error: error.message });
  return json(200, {
    data: {
      id,
      status: 'draft',
      approval_status: 'pending',
      message: 'Giveaway submission updated. Still pending human review — it is not live.',
    },
  });
}

/**
 * campaigns.draft.create / campaigns.draft.update — a full merchandising
 * campaign proposed by the agent. Same trust model as the giveaway submit:
 * status/approval/kind/submitted_via are fixed server-side, a voucherId can
 * never be supplied (the human attaches the real voucher when reviewing), and
 * the row lands as approval_status='pending' in the existing approval queue.
 * The agent may PROPOSE a coupon code + display text; it never goes live and
 * nothing is redeemable until an admin attaches a voucher and activates it.
 * update is restricted to the agent's own still-pending, still-draft rows.
 */
const DRAFT_TARGET_TYPES = new Set(['vendor', 'category', 'product', 'collection', 'multi_vendor', 'general']);
const DRAFT_SECTION_TYPES = ['hero', 'benefits', 'vendor_story', 'products', 'offer', 'reviews', 'media_gallery', 'cta_footer'];
const DRAFT_DEFAULT_SECTIONS = ['hero', 'benefits', 'vendor_story', 'products', 'offer', 'reviews', 'media_gallery'];
const DRAFT_PRODUCT_SOURCES = new Set(['automatic', 'manual', 'rules_based']);
const DRAFT_REVIEW_SCOPES = new Set(['product', 'featured_products', 'vendor', 'category', 'mixed']);
const DRAFT_IMAGE_BUCKET = 'product-images'; // public; 5 MB; jpeg/png/webp/gif
const DRAFT_IMAGE_MAX_BYTES = 5 * 1024 * 1024;

class DraftValidationError extends Error {}
const bad = (msg) => { throw new DraftValidationError(msg); };

function draftSupabaseHost() {
  return (process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL || '').replace(/^https?:\/\//, '').split('/')[0];
}
// Hosts whose URLs are kept as-is (the campaign pages already render these).
function draftIsOwnMediaHost(hostname) {
  return hostname === 'res.cloudinary.com' || (!!draftSupabaseHost() && hostname === draftSupabaseHost());
}
// Photo URLs an agent may add to a live product (products.update): kept as-is, never fetched.
function isAllowedProductImageUrl(value) {
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && (draftIsOwnMediaHost(u.hostname) || TRUSTED_MEDIA_HOSTS.has(u.hostname));
  } catch { return false; }
}

function sniffImageType(buf) {
  if (buf.length > 12 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return ['image/jpeg', 'jpg'];
  if (buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return ['image/png', 'png'];
  if (buf.length > 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return ['image/webp', 'webp'];
  return null;
}

async function draftStoreImage(adminClient, ctx, buffer, field) {
  if (buffer.length > DRAFT_IMAGE_MAX_BYTES) bad(`${field}: image must be 5 MB or smaller`);
  const type = sniffImageType(buffer);
  if (!type) bad(`${field}: image must be a valid JPEG, PNG or WebP`);
  const path = `campaign-drafts/${Date.now()}_${Math.random().toString(36).slice(2, 10)}.${type[1]}`;
  const { data, error } = await adminClient.storage.from(DRAFT_IMAGE_BUCKET).upload(path, buffer, { contentType: type[0], upsert: false });
  if (error) bad(`${field}: upload failed (${error.message})`);
  ctx.uploaded.push(data.path);
  return adminClient.storage.from(DRAFT_IMAGE_BUCKET).getPublicUrl(data.path).data.publicUrl;
}

// Accepts: a Cloudinary/Supabase URL (kept), a trusted asset URL such as Skola's
// own image host (fetched and re-hosted), a data: URI, or { base64 }.
async function draftResolveImage(adminClient, ctx, value, field) {
  if (value === undefined || value === null || value === '') return value;
  if (isPlainObject(value)) {
    const b64 = String(value.base64 || '').replace(/^data:[^;]+;base64,/, '');
    if (!b64) bad(`${field}.base64 is required`);
    return draftStoreImage(adminClient, ctx, Buffer.from(b64, 'base64'), field);
  }
  if (typeof value !== 'string') bad(`${field} must be a URL, a data: URI or { base64 }`);
  const s = value.trim();
  if (s.startsWith('data:')) {
    const m = s.match(/^data:image\/[a-z0-9.+-]+;base64,(.+)$/is);
    if (!m) bad(`${field}: data URI must be a base64 image`);
    return draftStoreImage(adminClient, ctx, Buffer.from(m[1], 'base64'), field);
  }
  let u;
  try { u = new URL(s); } catch { bad(`${field} must be a valid URL`); }
  if (u.protocol !== 'https:') bad(`${field} must use https`);
  if (draftIsOwnMediaHost(u.hostname)) return s;
  if (!TRUSTED_MEDIA_HOSTS.has(u.hostname)) {
    bad(`${field}: host "${u.hostname}" is not allowed. Send the image as base64, or use a Cloudinary, Supabase or Skola asset URL`);
  }
  let res;
  try { res = await fetch(s, { redirect: 'error', signal: AbortSignal.timeout(8000) }); }
  catch { bad(`${field}: could not download the image`); }
  if (!res.ok) bad(`${field}: image download failed (HTTP ${res.status})`);
  const declared = Number(res.headers.get('content-length') || 0);
  if (declared > DRAFT_IMAGE_MAX_BYTES) bad(`${field}: image must be 5 MB or smaller`);
  return draftStoreImage(adminClient, ctx, Buffer.from(await res.arrayBuffer()), field);
}

// Pre-pass: turns every image the agent sent into a final public URL before validation.
async function draftRehostMedia(adminClient, body, ctx) {
  if (!isPlainObject(body)) return;
  const jobs = [];
  const img = (obj, key, field) => {
    if (obj && obj[key] !== undefined) jobs.push(draftResolveImage(adminClient, ctx, obj[key], field).then((v) => { obj[key] = v; }));
  };
  if (isPlainObject(body.hero)) { img(body.hero, 'image_desktop', 'hero.image_desktop'); img(body.hero, 'image_mobile', 'hero.image_mobile'); }
  if (isPlainObject(body.vendor)) { img(body.vendor, 'logo_url', 'vendor.logo_url'); img(body.vendor, 'shop_image_url', 'vendor.shop_image_url'); }
  if (Array.isArray(body.media_gallery) && body.media_gallery.length <= 12) {
    body.media_gallery.forEach((m, i) => {
      if (!isPlainObject(m)) return;
      if (m.type !== 'video') img(m, 'url', `media_gallery[${i}].url`);
      img(m, 'thumbnail_url', `media_gallery[${i}].thumbnail_url`);
    });
  }
  const results = await Promise.allSettled(jobs);
  const failed = results.find((r) => r.status === 'rejected');
  if (failed) throw failed.reason;
}

// Runs a draft create/update with image re-hosting; removes uploaded files if it fails.
async function withDraftMedia(adminClient, body, run) {
  const ctx = { uploaded: [] };
  let res;
  try {
    await draftRehostMedia(adminClient, body, ctx);
    res = await run();
  } catch (e) {
    res = e instanceof DraftValidationError ? json(400, { error: e.message }) : json(500, { error: e.message });
  }
  if (res.statusCode >= 400 && ctx.uploaded.length) {
    await adminClient.storage.from(DRAFT_IMAGE_BUCKET).remove(ctx.uploaded).catch(() => {});
  }
  return res;
}

function draftText(v, max, field) {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string' && typeof v !== 'number') bad(`${field} must be text`);
  const s = String(v).trim();
  return s ? s.slice(0, max) : undefined;
}

function draftMediaUrl(v, field) {
  const s = draftText(v, 600, field);
  if (!s) return undefined;
  let u;
  try { u = new URL(s); } catch { bad(`${field} must be a valid URL`); }
  if (u.protocol !== 'https:' || !(draftIsOwnMediaHost(u.hostname) || TRUSTED_MEDIA_HOSTS.has(u.hostname))) {
    bad(`${field} must be an https URL on Cloudinary, Supabase Storage or Skola's asset host`);
  }
  return s;
}

function draftDate(v, field) {
  if (v === null || v === '') return null;
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) bad(`${field} must be an ISO datetime`);
  return d.toISOString();
}

function draftUuidList(v, field, max = 50) {
  if (!Array.isArray(v)) bad(`${field} must be an array of ids`);
  const ids = [...new Set(v.map((x) => String(x).trim()).filter(Boolean))];
  if (ids.length > max) bad(`${field} accepts at most ${max} ids`);
  if (ids.some((x) => !UUID_RE.test(x))) bad(`${field} must contain uuids`);
  return ids;
}

async function draftAssertExist(adminClient, table, ids, field) {
  if (!ids.length) return;
  const { data, error } = await adminClient.from(table).select('id').in('id', ids);
  if (error) bad(error.message);
  if ((data || []).length !== ids.length) bad(`${field}: one or more ids do not exist`);
}

async function buildCampaignDraftPatch(adminClient, body, existing, isCreate) {
  if (!isPlainObject(body)) bad('Invalid JSON body');
  const patch = {};
  const prev = existing || {};

  if (body.public_title !== undefined || isCreate) {
    const title = draftText(body.public_title, 120, 'public_title');
    if (!title) bad('public_title is required');
    patch.public_title = title;
  }
  const title = patch.public_title || prev.public_title;
  if (isCreate || body.internal_name !== undefined) {
    patch.internal_name = draftText(body.internal_name, 120, 'internal_name') || `[Skola draft] ${title}`.slice(0, 120);
  }
  if (body.campaign_objective !== undefined) patch.campaign_objective = draftText(body.campaign_objective, 300, 'campaign_objective') || null;

  if (body.start_date !== undefined) patch.start_date = draftDate(body.start_date, 'start_date');
  if (body.end_date !== undefined) patch.end_date = draftDate(body.end_date, 'end_date');
  const start = 'start_date' in patch ? patch.start_date : prev.start_date;
  const end = 'end_date' in patch ? patch.end_date : prev.end_date;
  if (start && end && new Date(end) <= new Date(start)) bad('end_date must be after start_date');

  // target
  const targetType = body.target_type !== undefined ? String(body.target_type) : (prev.target_type || 'general');
  if (!DRAFT_TARGET_TYPES.has(targetType)) bad(`target_type must be one of: ${[...DRAFT_TARGET_TYPES].join(', ')}`);
  let targetId = body.target_id !== undefined ? draftText(body.target_id, 100, 'target_id') || null : (prev.target_id || null);
  if (['vendor', 'category', 'product'].includes(targetType)) {
    if (!targetId) bad(`target_id is required when target_type is ${targetType}`);
    if (!UUID_RE.test(targetId)) bad('target_id must be a uuid');
    await draftAssertExist(adminClient, { vendor: 'vendors', category: 'categories', product: 'products' }[targetType], [targetId], 'target_id');
  }
  if (targetType === 'general' || targetType === 'multi_vendor') targetId = null;
  patch.target_type = targetType;
  patch.target_id = targetId;

  // hero
  const prevHero = prev.hero_config || {};
  let hero = { ...prevHero };
  if (body.hero !== undefined) {
    if (!isPlainObject(body.hero)) bad('hero must be an object');
    const h = body.hero;
    const set = (k, v) => { if (v !== undefined) hero[k] = v; };
    if (h.headline !== undefined) set('headline', draftText(h.headline, 120, 'hero.headline') || '');
    if (h.subtitle !== undefined) set('subtitle', draftText(h.subtitle, 240, 'hero.subtitle') || '');
    if (h.cta_label !== undefined) set('ctaLabel', draftText(h.cta_label, 40, 'hero.cta_label'));
    if (h.badge_text !== undefined) set('badgeText', draftText(h.badge_text, 40, 'hero.badge_text'));
    if (h.image_desktop !== undefined) set('heroImageDesktop', draftMediaUrl(h.image_desktop, 'hero.image_desktop'));
    if (h.image_mobile !== undefined) set('heroImageMobile', draftMediaUrl(h.image_mobile, 'hero.image_mobile'));
    if (h.intro_video_url !== undefined) set('introductoryVideoUrl', draftMediaUrl(h.intro_video_url, 'hero.intro_video_url'));
  }
  if (isCreate) {
    hero = { headline: title, subtitle: '', ctaLabel: 'Shop Now', ...hero };
  }
  if (hero.heroImageDesktop && !hero.heroImageMobile) hero.heroImageMobile = hero.heroImageDesktop;
  if (hero.heroImageMobile && !hero.heroImageDesktop) hero.heroImageDesktop = hero.heroImageMobile;
  if (!hero.ctaLabel) hero.ctaLabel = 'Shop Now';
  patch.hero_config = hero;

  // offer: proposal only — voucherId is never accepted
  let offer = { ...(prev.offer_config || {}) };
  if (body.offer !== undefined) {
    if (!isPlainObject(body.offer)) bad('offer must be an object');
    const o = body.offer;
    if (o.display_text !== undefined) offer.displayText = draftText(o.display_text, 160, 'offer.display_text');
    if (o.proposal_note !== undefined) offer.proposalNote = draftText(o.proposal_note, 1000, 'offer.proposal_note');
    if (o.coupon_code !== undefined) {
      const code = draftText(o.coupon_code, 30, 'offer.coupon_code');
      if (code && !/^[A-Za-z0-9_-]{3,30}$/.test(code)) bad('offer.coupon_code must be 3-30 letters, digits, - or _');
      offer.couponCode = code ? code.toUpperCase() : undefined;
    }
    Object.keys(offer).forEach((k) => offer[k] === undefined && delete offer[k]);
  }
  patch.offer_config = offer;

  // vendor story block (vendor-targeted campaigns)
  if (targetType === 'vendor') {
    const { data: vendor } = await adminClient.from('vendors').select('id, store_name, woocommerce_vendor_id').eq('id', targetId).maybeSingle();
    const pv = prev.vendor_override || {};
    const vo = { ...pv, vendorId: targetId };
    if (!vo.name && vendor?.store_name) vo.name = vendor.store_name;
    if (!vo.storeLinkUrl) vo.storeLinkUrl = `/vendor/${vendor?.woocommerce_vendor_id || targetId}`;
    if (body.vendor !== undefined) {
      if (!isPlainObject(body.vendor)) bad('vendor must be an object');
      const v = body.vendor;
      if (v.name !== undefined) vo.name = draftText(v.name, 120, 'vendor.name');
      if (v.story !== undefined) vo.story = draftText(v.story, 1500, 'vendor.story');
      if (v.location !== undefined) vo.location = draftText(v.location, 120, 'vendor.location');
      if (v.years_operating !== undefined) {
        const n = Number(v.years_operating);
        if (!Number.isFinite(n) || n < 0 || n > 200) bad('vendor.years_operating must be a number 0-200');
        vo.yearsOperating = n;
      }
      if (v.store_link_url !== undefined) {
        const link = draftText(v.store_link_url, 300, 'vendor.store_link_url');
        if (link && !(link.startsWith('/vendor/') || /^https:\/\//i.test(link))) bad('vendor.store_link_url must start with /vendor/ or https://');
        if (link) vo.storeLinkUrl = link;
      }
      if (v.logo_url !== undefined) vo.logoUrl = draftMediaUrl(v.logo_url, 'vendor.logo_url');
      if (v.shop_image_url !== undefined) vo.shopImageUrl = draftMediaUrl(v.shop_image_url, 'vendor.shop_image_url');
      if (v.intro_video_url !== undefined) vo.introVideoUrl = draftMediaUrl(v.intro_video_url, 'vendor.intro_video_url');
    }
    Object.keys(vo).forEach((k) => vo[k] === undefined && delete vo[k]);
    patch.vendor_override = vo;
  } else {
    patch.vendor_override = {};
  }

  // product selection
  const rules = { source: 'rules_based', inStockOnly: true, discountedOnly: false, maxProducts: 12, ...(prev.product_selection_rules || {}) };
  if (body.products !== undefined) {
    if (!isPlainObject(body.products)) bad('products must be an object');
    const p = body.products;
    if (p.source !== undefined) {
      if (!DRAFT_PRODUCT_SOURCES.has(p.source)) bad('products.source must be automatic, manual or rules_based');
      rules.source = p.source;
    }
    if (p.category_ids !== undefined) {
      const ids = draftUuidList(p.category_ids, 'products.category_ids', 20);
      await draftAssertExist(adminClient, 'categories', ids, 'products.category_ids');
      rules.categoryIds = ids.length ? ids : undefined;
    }
    if (p.vendor_ids !== undefined) {
      const ids = draftUuidList(p.vendor_ids, 'products.vendor_ids', 50);
      await draftAssertExist(adminClient, 'vendors', ids, 'products.vendor_ids');
      rules.vendorIds = ids.length ? ids : undefined;
    }
    if (p.manual_product_ids !== undefined) {
      const ids = draftUuidList(p.manual_product_ids, 'products.manual_product_ids', 50);
      await draftAssertExist(adminClient, 'products', ids, 'products.manual_product_ids');
      rules.manualProductIds = ids.length ? ids : undefined;
    }
    if (p.min_rating !== undefined) {
      const n = Number(p.min_rating);
      if (!Number.isFinite(n) || n < 0 || n > 5) bad('products.min_rating must be 0-5');
      rules.minimumRating = n;
    }
    if (p.in_stock_only !== undefined) rules.inStockOnly = !!p.in_stock_only;
    if (p.discounted_only !== undefined) rules.discountedOnly = !!p.discounted_only;
    if (p.max_products !== undefined) {
      const n = Math.floor(Number(p.max_products));
      if (!Number.isFinite(n) || n < 1 || n > 50) bad('products.max_products must be 1-50');
      rules.maxProducts = n;
    }
  }
  if (rules.source === 'manual' && !(rules.manualProductIds || []).length) bad('products.manual_product_ids is required when products.source is manual');
  // Inherit the campaign target so landing pages never mix other vendors/categories.
  if (targetType === 'vendor') rules.vendorId = targetId;
  else delete rules.vendorId;
  // multi_vendor: the seller list is the scope. Any other target never carries one, so a stale list can't leak in.
  if (targetType === 'multi_vendor') {
    if (!(rules.vendorIds || []).length) bad('products.vendor_ids (the sellers to feature) is required when target_type is multi_vendor');
    if (rules.vendorIds.length < 2) bad('multi_vendor needs at least 2 vendors in products.vendor_ids — use target_type vendor for a single seller');
  } else delete rules.vendorIds;
  if (targetType === 'category' && !(rules.categoryIds || []).length) rules.categoryIds = [targetId];
  Object.keys(rules).forEach((k) => rules[k] === undefined && delete rules[k]);
  patch.product_selection_rules = rules;

  // review rules
  const rr = { scope: 'mixed', maxReviews: 5, verifiedPurchaseOnly: false, ...(prev.review_rules || {}) };
  if (body.reviews !== undefined) {
    if (!isPlainObject(body.reviews)) bad('reviews must be an object');
    const r = body.reviews;
    if (r.scope !== undefined) {
      if (!DRAFT_REVIEW_SCOPES.has(r.scope)) bad(`reviews.scope must be one of: ${[...DRAFT_REVIEW_SCOPES].join(', ')}`);
      rr.scope = r.scope;
    }
    if (r.min_rating !== undefined) {
      const n = Number(r.min_rating);
      if (!Number.isFinite(n) || n < 0 || n > 5) bad('reviews.min_rating must be 0-5');
      rr.minimumRating = n;
    }
    if (r.max_reviews !== undefined) {
      const n = Math.floor(Number(r.max_reviews));
      if (!Number.isFinite(n) || n < 1 || n > 20) bad('reviews.max_reviews must be 1-20');
      rr.maxReviews = n;
    }
    if (r.verified_purchase_only !== undefined) rr.verifiedPurchaseOnly = !!r.verified_purchase_only;
  }
  patch.review_rules = rr;

  // SEO
  if (body.seo !== undefined) {
    if (!isPlainObject(body.seo)) bad('seo must be an object');
    patch.meta_seo = {
      ...(prev.meta_seo || {}),
      ...(body.seo.title !== undefined ? { title: draftText(body.seo.title, 70, 'seo.title') } : {}),
      ...(body.seo.description !== undefined ? { description: draftText(body.seo.description, 160, 'seo.description') } : {}),
    };
  } else if (isCreate) {
    patch.meta_seo = {};
  }

  // sections + media gallery (replaces the section rows when provided)
  let sectionRows = null;
  if (body.sections !== undefined || body.media_gallery !== undefined || isCreate) {
    let order = DRAFT_DEFAULT_SECTIONS;
    if (body.sections !== undefined) {
      if (!Array.isArray(body.sections) || !body.sections.length) bad('sections must be a non-empty ordered array');
      order = [...new Set(body.sections.map(String))];
      if (order.some((s) => !DRAFT_SECTION_TYPES.includes(s))) bad(`sections may only contain: ${DRAFT_SECTION_TYPES.join(', ')}`);
    }
    let items;
    if (body.media_gallery !== undefined) {
      if (!Array.isArray(body.media_gallery) || body.media_gallery.length > 12) bad('media_gallery must be an array of at most 12 items');
      items = body.media_gallery.map((m, i) => {
        if (!isPlainObject(m)) bad(`media_gallery[${i}] must be an object`);
        const type = m.type === 'video' ? 'video' : 'image';
        const url = draftMediaUrl(m.url, `media_gallery[${i}].url`);
        if (!url) bad(`media_gallery[${i}].url is required`);
        return { type, url, caption: draftText(m.caption, 160, `media_gallery[${i}].caption`) || '', thumbnailUrl: draftMediaUrl(m.thumbnail_url, `media_gallery[${i}].thumbnail_url`) || '' };
      });
    }
    sectionRows = { order, items };
  }

  return { patch, sectionRows };
}

async function writeCampaignDraftSections(adminClient, campaignId, sectionRows, existingGallery) {
  const items = sectionRows.items !== undefined ? sectionRows.items : existingGallery || [];
  const rows = sectionRows.order.map((type, i) => ({
    campaign_id: campaignId,
    section_type: type,
    order_index: i,
    is_visible: true,
    config: type === 'media_gallery' ? { items } : {},
  }));
  const del = await adminClient.from('campaign_sections').delete().eq('campaign_id', campaignId);
  if (del.error) return del.error;
  const ins = await adminClient.from('campaign_sections').insert(rows);
  return ins.error || null;
}

async function createCampaignDraft(adminClient, body) {
  try {
    const { patch, sectionRows } = await buildCampaignDraftPatch(adminClient, body, null, true);
    const slug = `${slugifyCampaignTitle(patch.public_title) || 'campaign'}-${Math.random().toString(36).slice(2, 6)}`;
    const payload = {
      ...patch,
      slug,
      status: 'draft',
      approval_status: 'pending',
      campaign_kind: 'merchandising',
      submitted_via: 'skola_agent',
      submitted_at: new Date().toISOString(),
      review_rules: patch.review_rules,
    };
    const { data: created, error } = await adminClient
      .from('campaigns')
      .insert(payload)
      .select('id, slug, status, approval_status')
      .single();
    if (error) return json(error.code === '23505' ? 409 : 500, { error: error.code === '23505' ? 'Generated slug collided — retry the request' : error.message });
    const secErr = await writeCampaignDraftSections(adminClient, created.id, sectionRows, []);
    if (secErr) return json(500, { error: secErr.message });
    return json(201, {
      data: {
        ...created,
        message: 'Draft saved to JulineMart\'s campaign approval queue. A human will attach the real voucher, review it and activate it. It is not live.',
      },
    });
  } catch (e) {
    if (e instanceof DraftValidationError) return json(400, { error: e.message });
    return json(500, { error: e.message });
  }
}

async function updateCampaignDraft(adminClient, id, body) {
  try {
    if (!UUID_RE.test(String(id || ''))) return json(400, { error: 'Campaign id must be a uuid' });
    const { data: existing, error: findErr } = await adminClient
      .from('campaigns')
      .select('id, public_title, start_date, end_date, target_type, target_id, hero_config, offer_config, vendor_override, product_selection_rules, review_rules, meta_seo, status, approval_status, submitted_via, campaign_kind')
      .eq('id', id)
      .maybeSingle();
    if (findErr) return json(500, { error: findErr.message });
    if (!existing) return json(404, { error: 'Campaign not found' });
    if (existing.submitted_via !== 'skola_agent' || existing.campaign_kind !== 'merchandising' || existing.status !== 'draft' || existing.approval_status !== 'pending') {
      return json(403, { error: 'Only your own merchandising drafts that are still pending review can be edited' });
    }
    const { patch, sectionRows } = await buildCampaignDraftPatch(adminClient, body, existing, false);
    patch.updated_at = new Date().toISOString();
    const { error } = await adminClient.from('campaigns').update(patch).eq('id', id);
    if (error) return json(500, { error: error.message });
    if (sectionRows) {
      if (body.sections === undefined) {
        const { data: cur } = await adminClient.from('campaign_sections').select('section_type, order_index').eq('campaign_id', id).order('order_index');
        if (cur && cur.length) sectionRows.order = cur.map((s) => s.section_type);
      }
      let gallery;
      if (sectionRows.items === undefined) {
        const { data: g } = await adminClient.from('campaign_sections').select('config').eq('campaign_id', id).eq('section_type', 'media_gallery').maybeSingle();
        gallery = g?.config?.items || [];
      }
      const secErr = await writeCampaignDraftSections(adminClient, id, sectionRows, gallery);
      if (secErr) return json(500, { error: secErr.message });
    }
    return json(200, { data: { id, status: 'draft', approval_status: 'pending', message: 'Draft updated. Still pending human review.' } });
  } catch (e) {
    if (e instanceof DraftValidationError) return json(400, { error: e.message });
    return json(500, { error: e.message });
  }
}

// ── meta.ads.* / meta.social.* ──────────────────────────────────────────
// meta.ads.* wraps meta-ads.js's own functions unchanged — same logic JLO's
// internal Ads Manager dashboard uses, reused rather than duplicated. Those
// functions return { statusCode, body: JSON.stringify({ success, data|error }) }
// (meta-ads.js's own response convention); this adapts that into this
// router's { data } / { error } convention. No user session exists on this
// path, so their optional userId/audit-log argument is passed as null —
// same as any other unauthenticated-user call those functions already support.
async function callMetaAdsHandler(fn, ...args) {
  const res = await fn(...args);
  let parsed;
  try {
    parsed = JSON.parse(res.body);
  } catch {
    return json(502, { error: 'Unexpected response from Meta Ads module' });
  }
  if (parsed.success) return json(res.statusCode, { data: parsed.data });
  return json(res.statusCode, { error: parsed.error });
}

async function postFacebookPage(body) {
  if (!isPlainObject(body)) return json(400, { error: 'Invalid JSON body' });
  const imageUrl = body.image_url ? String(body.image_url).trim() : undefined;
  const message = body.message ? String(body.message).trim() : undefined;
  const link = body.link ? String(body.link).trim() : undefined;
  if (!imageUrl && !message) return json(400, { error: 'message is required (or image_url for a photo post)' });
  try {
    const data = await postToFacebookPage({ message, link, imageUrl });
    return json(200, { data });
  } catch (e) {
    return json(502, { error: e.message });
  }
}

async function callMetaSocialRead(fn, ...args) {
  try {
    const data = await fn(...args);
    return json(200, { data });
  } catch (e) {
    return json(502, { error: e.message });
  }
}

function insightsQueryArgs(query) {
  return {
    metrics: query.metrics ? String(query.metrics).split(',').map((m) => m.trim()).filter(Boolean) : undefined,
    period: query.period || undefined,
    since: query.since || undefined,
    until: query.until || undefined,
  };
}

async function postInstagramImage(body) {
  if (!isPlainObject(body)) return json(400, { error: 'Invalid JSON body' });
  const imageUrl = String(body.image_url || '').trim();
  if (!imageUrl) return json(400, { error: 'image_url is required' });
  const caption = body.caption ? String(body.caption).trim() : undefined;
  try {
    const data = await postToInstagram({ imageUrl, caption });
    return json(200, { data });
  } catch (e) {
    return json(502, { error: e.message });
  }
}

/**
 * vouchers.* — agents can READ vouchers and PROPOSE one for a campaign, never
 * activate it. Vouchers cost JulineMart real money, so an agent-created row is
 * always status='draft' (campaign vouchers only redeem while 'active'); a human
 * reviews it on the Vouchers page and activates it. Whitelisted fields only:
 * status, usage counters, financial totals and created_by are set server-side.
 */
const VOUCHER_FIELDS =
  'id, code, campaign_name, campaign_id, description, discount_type, discount_value, shipping_discount_type, shipping_discount_value, vendor_ids, category_ids, product_skus, max_uses, current_uses, max_uses_per_customer, valid_from, valid_until, status, created_at';
const VOUCHER_DISCOUNT_TYPES = new Set(['free', 'percentage', 'fixed_amount']);
const VOUCHER_SHIPPING_TYPES = new Set(['none', 'percentage', 'fixed', 'free']);
const VOUCHER_STATUSES = new Set(['draft', 'active', 'used', 'expired', 'cancelled']);

async function listVouchers(adminClient, query) {
  const { limit, offset } = paginationParams(query);
  let q = adminClient
    .from('campaign_vouchers')
    .select(VOUCHER_FIELDS, { count: 'exact' })
    .order('created_at', { ascending: false })
    .range(offset, offset + limit - 1);
  if (query.status) {
    if (!VOUCHER_STATUSES.has(query.status)) return json(400, { error: 'status must be draft, active, used, expired or cancelled' });
    q = q.eq('status', query.status);
  }
  if (query.campaign_id) {
    if (!UUID_RE.test(String(query.campaign_id))) return json(400, { error: 'campaign_id must be a uuid' });
    q = q.eq('campaign_id', query.campaign_id);
  }
  const term = sanitizeSearchTerm(query.q);
  if (term) q = q.or(`code.ilike.%${term}%,campaign_name.ilike.%${term}%`);
  const { data, error, count } = await q;
  if (error) return json(500, { error: error.message });
  return json(200, { data, count });
}

async function getVoucher(adminClient, id) {
  if (!UUID_RE.test(String(id || ''))) return json(400, { error: 'Voucher id must be a uuid' });
  const { data, error } = await adminClient.from('campaign_vouchers').select(VOUCHER_FIELDS).eq('id', id).maybeSingle();
  if (error) return json(500, { error: error.message });
  if (!data) return json(404, { error: 'Voucher not found' });
  return json(200, { data });
}

async function createVoucherDraft(adminClient, body) {
  try {
    if (!isPlainObject(body)) bad('Invalid JSON body');
    const code = String(draftText(body.code, 50, 'code') || '').toUpperCase();
    if (!/^[A-Z0-9][A-Z0-9_-]{2,49}$/.test(code)) bad('code is required: 3-50 characters, letters/numbers/-/_ only');
    const campaignName = draftText(body.campaign_name, 255, 'campaign_name');
    if (!campaignName) bad('campaign_name is required');

    const discountType = body.discount_type;
    if (!VOUCHER_DISCOUNT_TYPES.has(discountType)) bad('discount_type must be free, percentage or fixed_amount');
    let discountValue = 0;
    if (discountType !== 'free') {
      discountValue = Number(body.discount_value);
      if (!Number.isFinite(discountValue) || discountValue <= 0) bad('discount_value must be greater than 0');
      if (discountType === 'percentage' && discountValue > 100) bad('discount_value for a percentage cannot exceed 100');
    }

    const shippingType = body.shipping_discount_type === undefined ? 'none' : body.shipping_discount_type;
    if (!VOUCHER_SHIPPING_TYPES.has(shippingType)) bad('shipping_discount_type must be none, percentage, fixed or free');
    let shippingValue = 0;
    if (shippingType === 'percentage' || shippingType === 'fixed') {
      shippingValue = Number(body.shipping_discount_value);
      if (!Number.isFinite(shippingValue) || shippingValue <= 0) bad('shipping_discount_value must be greater than 0');
      if (shippingType === 'percentage' && shippingValue > 100) bad('shipping_discount_value for a percentage cannot exceed 100');
    }

    const vendorIds = body.vendor_ids === undefined ? [] : draftUuidList(body.vendor_ids, 'vendor_ids', 50);
    const categoryIds = body.category_ids === undefined ? [] : draftUuidList(body.category_ids, 'category_ids', 20);
    await draftAssertExist(adminClient, 'vendors', vendorIds, 'vendor_ids');
    await draftAssertExist(adminClient, 'categories', categoryIds, 'category_ids');

    let productSkus = [];
    if (body.product_skus !== undefined) {
      if (!Array.isArray(body.product_skus)) bad('product_skus must be an array of SKUs');
      productSkus = [...new Set(body.product_skus.map((x) => String(x).trim()).filter(Boolean))];
      if (productSkus.length > 100) bad('product_skus accepts at most 100 SKUs');
    }
    // An unscoped percentage/fixed voucher would discount every product on the site.
    if (!vendorIds.length && !categoryIds.length && !productSkus.length) {
      bad('Scope the voucher with at least one of vendor_ids, category_ids or product_skus');
    }

    const maxUses = body.max_uses === undefined ? 1 : Math.floor(Number(body.max_uses));
    if (!Number.isFinite(maxUses) || maxUses < 1 || maxUses > 100000) bad('max_uses must be 1-100000');
    const perCustomer = body.max_uses_per_customer === undefined ? 1 : Math.floor(Number(body.max_uses_per_customer));
    if (!Number.isFinite(perCustomer) || perCustomer < 1 || perCustomer > maxUses) bad('max_uses_per_customer must be between 1 and max_uses');

    const validFrom = body.valid_from === undefined ? new Date().toISOString() : draftDate(body.valid_from, 'valid_from');
    const validUntil = body.valid_until === undefined ? null : draftDate(body.valid_until, 'valid_until');
    if (validFrom && validUntil && new Date(validUntil) <= new Date(validFrom)) bad('valid_until must be after valid_from');

    let campaignId = null;
    if (body.campaign_id !== undefined && body.campaign_id !== null) {
      if (!UUID_RE.test(String(body.campaign_id))) bad('campaign_id must be a uuid');
      const { data: camp, error: campErr } = await adminClient
        .from('campaigns')
        .select('id, submitted_via, status, approval_status')
        .eq('id', body.campaign_id)
        .maybeSingle();
      if (campErr) bad(campErr.message);
      if (!camp) bad('campaign_id: campaign not found');
      if (camp.submitted_via !== 'skola_agent' || camp.status !== 'draft' || camp.approval_status !== 'pending') {
        bad('campaign_id must be one of your own campaign drafts that is still pending review');
      }
      campaignId = camp.id;
    }

    const { data: dup } = await adminClient.from('campaign_vouchers').select('id').ilike('code', code).maybeSingle();
    if (dup) return json(409, { error: `Voucher code ${code} already exists — choose another code` });

    const payload = {
      code,
      campaign_name: campaignName,
      description: draftText(body.description, 1000, 'description') || null,
      discount_type: discountType,
      discount_value: discountValue,
      shipping_discount_type: shippingType,
      shipping_discount_value: shippingValue,
      vendor_ids: vendorIds.length ? vendorIds : null,
      category_ids: categoryIds.length ? categoryIds : null,
      product_skus: productSkus.length ? productSkus : null,
      max_uses: maxUses,
      max_uses_per_customer: perCustomer,
      valid_from: validFrom,
      valid_until: validUntil,
      campaign_id: campaignId,
      notes: draftText(body.notes, 1000, 'notes') || null,
      status: 'draft',
      created_by: 'skola_agent',
      metadata: { submitted_via: 'skola_agent' },
    };
    const { data: created, error } = await adminClient.from('campaign_vouchers').insert(payload).select(VOUCHER_FIELDS).single();
    if (error) return json(error.code === '23505' ? 409 : 500, { error: error.code === '23505' ? `Voucher code ${code} already exists — choose another code` : error.message });
    return json(201, {
      data: {
        ...created,
        message: 'Voucher saved as a DRAFT. It cannot be redeemed until a human reviews it on the JLO Vouchers page and activates it.',
      },
    });
  } catch (e) {
    if (e instanceof DraftValidationError) return json(400, { error: e.message });
    return json(500, { error: e.message });
  }
}

// ── whatsapp.* (internal outreach — vendors/leads, not customer care) ───
async function sendWhatsAppMessageRoute(body) {
  if (!isPlainObject(body)) return json(400, { error: 'Invalid JSON body' });
  const to = String(body.to || '').trim();
  const message = String(body.message || '').trim();
  if (!to) return json(400, { error: 'to is required' });
  if (!message) return json(400, { error: 'message is required' });
  try {
    const data = await sendWhatsAppText({
      to,
      message,
      contactName: body.contact_name ? String(body.contact_name).trim() : undefined,
      contactType: body.contact_type === 'vendor' ? 'vendor' : 'lead',
      vendorId: body.vendor_id ? String(body.vendor_id) : undefined,
      sentByAgent: body.sent_by_agent ? String(body.sent_by_agent) : undefined,
    });
    return json(200, { data });
  } catch (e) {
    return json(502, { error: e.message });
  }
}

async function sendWhatsAppTemplateRoute(body) {
  if (!isPlainObject(body)) return json(400, { error: 'Invalid JSON body' });
  const to = String(body.to || '').trim();
  const templateName = String(body.template_name || '').trim();
  if (!to) return json(400, { error: 'to is required' });
  if (!templateName) return json(400, { error: 'template_name is required' });
  const variables = Array.isArray(body.variables) ? body.variables.map(String) : [];
  try {
    const data = await sendWhatsAppTemplate({
      to,
      templateName,
      variables,
      language: body.language ? String(body.language) : undefined,
      contactName: body.contact_name ? String(body.contact_name).trim() : undefined,
      contactType: body.contact_type === 'vendor' ? 'vendor' : 'lead',
      vendorId: body.vendor_id ? String(body.vendor_id) : undefined,
      sentByAgent: body.sent_by_agent ? String(body.sent_by_agent) : undefined,
      headerImageUrl: body.header_image_url ? String(body.header_image_url).trim() : undefined,
      buttons: Array.isArray(body.buttons)
        ? body.buttons.filter(isPlainObject).map((b) => ({ index: Number(b.index), sub_type: b.sub_type ? String(b.sub_type) : undefined, value: b.value }))
        : [],
      buttonUrlSuffix: body.button_url_suffix ?? body.buttonUrlSuffix ?? undefined,
    });
    return json(200, { data });
  } catch (e) {
    return json(502, { error: e.message });
  }
}

// ── Marketing: send to opted-in giveaway leads, audience-based (see
// capabilityCatalog.js's marketing.leads.* — the agent never receives the
// underlying recipient list, only counts/results) ──────────────────────────

async function getMarketingLeadCountRoute(adminClient) {
  const [{ count: whatsappCount, error: waError }, { count: emailCount, error: emailError }] = await Promise.all([
    adminClient.from('whatsapp_marketing_consent').select('id', { count: 'exact', head: true }).eq('opted_in', true).not('phone', 'is', null),
    adminClient.from('whatsapp_marketing_consent').select('id', { count: 'exact', head: true }).eq('opted_in', true).not('email', 'is', null),
  ]);
  if (waError) return json(500, { error: waError.message });
  if (emailError) return json(500, { error: emailError.message });
  return json(200, { data: { whatsappCount: whatsappCount || 0, emailCount: emailCount || 0 } });
}

async function sendMarketingLeadsWhatsAppRoute(adminClient, body) {
  if (!isPlainObject(body)) return json(400, { error: 'Invalid JSON body' });
  const templateName = String(body.template_name || '').trim();
  if (!templateName) return json(400, { error: 'template_name is required' });
  const variables = Array.isArray(body.variables) ? body.variables.map(String) : [];

  const { data: recipients, error } = await adminClient
    .from('whatsapp_marketing_consent')
    .select('phone')
    .eq('opted_in', true)
    .not('phone', 'is', null);
  if (error) return json(500, { error: error.message });
  if (!recipients?.length) return json(400, { error: 'No opted-in WhatsApp leads to send to' });

  const result = await sendWhatsAppTemplateToRecipients(recipients, { templateName, variables });
  return json(200, { data: result });
}

async function sendMarketingLeadsEmailRoute(adminClient, body) {
  if (!isPlainObject(body)) return json(400, { error: 'Invalid JSON body' });
  const templateName = String(body.template_name || '').trim();
  if (!templateName) return json(400, { error: 'template_name is required' });
  const sharedData = isPlainObject(body.data) ? body.data : {};

  const { data: leads, error } = await adminClient
    .from('whatsapp_marketing_consent')
    .select('email')
    .eq('opted_in', true)
    .not('email', 'is', null);
  if (error) return json(500, { error: error.message });
  if (!leads?.length) return json(400, { error: 'No opted-in email leads to send to' });

  const result = await sendTransactionalEmailBulk({
    templateName,
    recipients: leads.map((l) => ({ to: l.email })),
    data: sharedData,
    source: 'marketing.leads.send_email',
  });
  return json(200, { data: result });
}

async function listWhatsAppThreadsRoute(query) {
  try {
    const data = await listWhatsAppThreads({ contactType: query.contact_type || undefined });
    return json(200, { data });
  } catch (e) {
    return json(502, { error: e.message });
  }
}

async function readWhatsAppThreadRoute(query) {
  const phone = String(query.phone || '').trim();
  if (!phone) return json(400, { error: 'phone is required' });
  try {
    const data = await readWhatsAppThread({ phone, limit: query.limit ? Number(query.limit) : undefined });
    return json(200, { data });
  } catch (e) {
    return json(502, { error: e.message });
  }
}

async function listWhatsAppTemplatesRoute() {
  try {
    const data = await listWhatsAppTemplates();
    return json(200, { data });
  } catch (e) {
    return json(502, { error: e.message });
  }
}

// ── notifications.* ─────────────────────────────────────────────────────
async function listEmailTemplates(adminClient, query) {
  const { limit, offset } = paginationParams(query);
  let q = adminClient
    .from('email_templates')
    .select('id, name, type, subject, variables, is_active', { count: 'exact' })
    .order('name', { ascending: true })
    .range(offset, offset + limit - 1);

  if (query.type) q = q.eq('type', query.type);
  if (query.active === 'true') q = q.eq('is_active', true);

  const { data, error, count } = await q;
  if (error) return json(500, { error: error.message });
  return json(200, { data, count });
}

async function sendEmail(body, source) {
  if (!isPlainObject(body)) return json(400, { error: 'Invalid JSON body' });
  const templateName = String(body.template_name || '').trim();
  const to = String(body.to || '').trim();
  if (!templateName) return json(400, { error: 'template_name is required' });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) return json(400, { error: 'A valid "to" email address is required' });

  const data = isPlainObject(body.data) ? body.data : {};
  const orderId = body.order_id ? String(body.order_id) : null;

  const result = await sendTransactionalEmail({ templateName, to, data, orderId, source });
  if (result.sent) return json(200, { data: { sent: true } });
  if (result.reason === 'no_template') return json(400, { error: `Unknown template_name "${templateName}"` });
  if (result.reason === 'disabled') return json(503, { error: 'Email sending is currently disabled' });
  return json(200, { data: { sent: false, reason: result.reason } });
}

async function sendEmailBulk(body, source) {
  if (!isPlainObject(body)) return json(400, { error: 'Invalid JSON body' });
  const templateName = String(body.template_name || '').trim();
  if (!templateName) return json(400, { error: 'template_name is required' });
  const recipients = Array.isArray(body.recipients) ? body.recipients : [];
  if (recipients.length === 0) return json(400, { error: 'recipients must be a non-empty array of { to, data? }' });
  if (recipients.length > RESEND_BATCH_LIMIT) {
    return json(400, { error: `recipients is capped at ${RESEND_BATCH_LIMIT} per request` });
  }
  const sharedData = isPlainObject(body.data) ? body.data : {};
  const result = await sendTransactionalEmailBulk({ templateName, recipients, data: sharedData, source });
  if (result.reason === 'no_template') return json(400, { error: `Unknown template_name "${templateName}"` });
  if (result.reason === 'disabled') return json(503, { error: 'Email sending is currently disabled' });
  return json(200, { data: result });
}

const PUSH_TYPES = new Set(['order_update', 'product', 'promotion', 'general']);

async function sendOrSchedulePush(adminClient, body, { allowedAudiences, apiKeyName }) {
  if (!isPlainObject(body)) return json(400, { error: 'Invalid JSON body' });

  const audience = String(body.audience || '');
  const title = String(body.title || '').trim();
  const message = String(body.message || '').trim();
  const type = String(body.type || '').trim();

  if (!allowedAudiences.has(audience)) {
    return json(400, { error: `audience must be one of: ${[...allowedAudiences].join(', ')}` });
  }
  if (!PUSH_TYPES.has(type)) return json(400, { error: `type must be one of: ${[...PUSH_TYPES].join(', ')}` });
  if (!title) return json(400, { error: 'title is required' });
  if (!message) return json(400, { error: 'message is required' });

  const customerId = audience === 'single' ? String(body.customer_id || '').trim() : '';
  if (audience === 'single' && !customerId) return json(400, { error: 'customer_id is required for audience=single' });

  let segment;
  if (audience === 'segment') {
    const platform = body.segment?.platform ? String(body.segment.platform).toLowerCase() : '';
    if (!['android', 'web'].includes(platform)) return json(400, { error: 'segment.platform must be android or web' });
    segment = { platform };
  }

  const requestPayload = {
    audience, title, message, type,
    ...(isPlainObject(body.data) ? { data: body.data } : {}),
    ...(audience === 'single' ? { customerId } : {}),
    ...(audience === 'segment' ? { segment } : {}),
  };

  // Any valid schedule_at queues. Never fall through to an immediate send —
  // a too-soon or already-past timestamp used to do that silently (the old
  // 60s buffer), which made HITL-approved "send in 5 minutes" fires fire now.
  const scheduleAtRaw = body.schedule_at ?? body.scheduleAt ?? body.scheduled_at;
  const scheduleAt = scheduleAtRaw ? String(scheduleAtRaw).trim() : '';
  if (scheduleAt) {
    const scheduledAtMs = Date.parse(scheduleAt);
    if (Number.isNaN(scheduledAtMs)) {
      return json(400, { error: 'schedule_at must be a valid datetime string' });
    }
    const { data: queued, error } = await adminClient
      .from('scheduled_push_notifications')
      .insert({ schedule_at: new Date(scheduledAtMs).toISOString(), status: 'pending', payload: requestPayload })
      .select('id, schedule_at')
      .single();
    if (error) return json(500, { error: error.message });
    return json(202, { data: { scheduled: true, id: queued.id, schedule_at: queued.schedule_at } });
  }

  const pwaBaseUrl = process.env.PWA_BASE_URL;
  if (!pwaBaseUrl) return json(503, { error: 'Push notification service is not configured' });

  const result = await sendPushViaPwa({
    pwaBaseUrl,
    notificationsAdminSecret: process.env.NOTIFICATIONS_ADMIN_SECRET,
    payload: requestPayload,
  });

  logNotificationHistory(adminClient, {
    action: PUSH_HISTORY_ACTION,
    actorEmail: `service-api:${apiKeyName}`,
    request: requestPayload,
    response: result.body,
    success: !!result.body?.success,
    statusCode: result.statusCode,
    meta: result.body?.meta,
  }).catch(() => {});

  return json(result.statusCode, result.body);
}

export const handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 200, headers: { 'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, Authorization' }, body: '' };
  }

  const path = String(event.path || '').replace(/^\/api\/v1\/?/, '').replace(/\/+$/, '');
  const segments = path.split('/').filter(Boolean);
  const method = event.httpMethod;
  const query = event.queryStringParameters || {};

  try {
    // --- discovery ---
    if (segments[0] === 'capabilities' && segments.length === 1 && method === 'GET') {
      const auth = await authenticateServiceApiRequest(event); // any valid active key, no specific capability
      if (auth.errorResponse) return auth.errorResponse;
      return json(200, getCapabilityManifest());
    }

    // --- orders ---
    if (segments[0] === 'orders') {
      if (segments.length === 1 && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, ['orders.list', 'orders.search']);
        if (auth.errorResponse) return auth.errorResponse;
        return await listOrders(auth.adminClient, query);
      }
      if (segments.length === 2 && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, 'orders.read');
        if (auth.errorResponse) return auth.errorResponse;
        return await getOrder(auth.adminClient, segments[1]);
      }
      if (segments.length === 3 && segments[2] === 'status' && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, 'orders.status');
        if (auth.errorResponse) return auth.errorResponse;
        return await getOrderStatus(auth.adminClient, segments[1]);
      }
      if (segments.length === 3 && segments[2] === 'items' && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, 'orders.items.read');
        if (auth.errorResponse) return auth.errorResponse;
        return await getOrderItems(auth.adminClient, segments[1]);
      }
    }

    // --- shipments ---
    if (segments[0] === 'shipments') {
      if (segments.length === 1 && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, 'shipments.list');
        if (auth.errorResponse) return auth.errorResponse;
        return await listShipments(auth.adminClient, query);
      }
      if (segments.length === 2 && segments[1] === 'delayed' && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, 'shipments.delayed.list');
        if (auth.errorResponse) return auth.errorResponse;
        return await listShipments(auth.adminClient, query, { delayedOnly: true });
      }
      if (segments.length === 2 && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, ['shipments.read', 'shipments.track']);
        if (auth.errorResponse) return auth.errorResponse;
        return await getShipment(auth.adminClient, segments[1]);
      }
      if (segments.length === 3 && segments[2] === 'timeline' && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, 'shipments.timeline.read');
        if (auth.errorResponse) return auth.errorResponse;
        return await getShipmentTimeline(auth.adminClient, segments[1]);
      }
      if (segments.length === 3 && segments[2] === 'notes' && method === 'POST') {
        const auth = await authenticateServiceApiRequest(event, 'shipments.notes.write');
        if (auth.errorResponse) return auth.errorResponse;
        const body = JSON.parse(event.body || '{}');
        return await addShipmentNote(auth.adminClient, segments[1], body, auth.apiKey.name);
      }
    }

    // --- vendors ---
    if (segments[0] === 'vendors') {
      if (segments.length === 1 && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, 'vendors.list');
        if (auth.errorResponse) return auth.errorResponse;
        return await listVendors(auth.adminClient, query);
      }
      if (segments.length === 2 && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, 'vendors.read');
        if (auth.errorResponse) return auth.errorResponse;
        return await getVendor(auth.adminClient, segments[1]);
      }
      if (segments.length === 3 && segments[2] === 'orders' && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, 'vendors.orders.read');
        if (auth.errorResponse) return auth.errorResponse;
        return await getVendorOrders(auth.adminClient, segments[1], query);
      }
      if (segments.length === 3 && segments[2] === 'performance' && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, 'vendors.performance.read');
        if (auth.errorResponse) return auth.errorResponse;
        return await getVendorPerformance(auth.adminClient, segments[1]);
      }
    }

    // --- gift ---
    if (segments[0] === 'gift-boxes') {
      if (segments.length === 1 && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, 'gift_boxes.list');
        if (auth.errorResponse) return auth.errorResponse;
        return await listGiftBoxes(auth.adminClient, query);
      }
      if (segments.length === 2 && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, 'gift_boxes.read');
        if (auth.errorResponse) return auth.errorResponse;
        return await getGiftBox(auth.adminClient, segments[1]);
      }
    }
    if (segments[0] === 'gift-orders') {
      if (segments.length === 1 && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, 'gift_orders.list');
        if (auth.errorResponse) return auth.errorResponse;
        return await listGiftOrders(auth.adminClient, query);
      }
      if (segments.length === 3 && segments[2] === 'events' && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, 'gift_orders.events.read');
        if (auth.errorResponse) return auth.errorResponse;
        return await getGiftOrderEvents(auth.adminClient, segments[1]);
      }
      if (segments.length === 2 && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, 'gift_orders.read');
        if (auth.errorResponse) return auth.errorResponse;
        return await getGiftOrder(auth.adminClient, segments[1]);
      }
    }
    if (segments[0] === 'gift-fulfilment-centres' && segments.length === 1 && method === 'GET') {
      const auth = await authenticateServiceApiRequest(event, 'gift_fulfilment_centres.list');
      if (auth.errorResponse) return auth.errorResponse;
      return await listGiftFulfilmentCentres(auth.adminClient, query);
    }
    if (segments[0] === 'gift-packaging-types' && segments.length === 1 && method === 'GET') {
      const auth = await authenticateServiceApiRequest(event, 'gift_packaging_types.list');
      if (auth.errorResponse) return auth.errorResponse;
      return await listGiftPackagingTypes(auth.adminClient, query);
    }

    // --- riders ---
    if (segments[0] === 'riders') {
      if (segments.length === 1 && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, 'riders.list');
        if (auth.errorResponse) return auth.errorResponse;
        return await listRiders(auth.adminClient, query);
      }
      if (segments.length === 3 && segments[2] === 'status' && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, 'riders.status.read');
        if (auth.errorResponse) return auth.errorResponse;
        return await getRiderStatus(auth.adminClient, segments[1]);
      }
      if (segments.length === 2 && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, 'riders.read');
        if (auth.errorResponse) return auth.errorResponse;
        return await getRider(auth.adminClient, segments[1]);
      }
    }

    // --- customers ---
    if (segments[0] === 'customers') {
      if (segments.length === 1 && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, 'customers.list');
        if (auth.errorResponse) return auth.errorResponse;
        return await listCustomers(auth.adminClient, query);
      }
      if (segments.length === 2 && segments[1] === 'leads' && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, 'customers.leads.list');
        if (auth.errorResponse) return auth.errorResponse;
        return await listCustomerLeads(auth.adminClient, query);
      }
      if (segments.length === 3 && segments[2] === 'orders' && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, 'customers.orders.read');
        if (auth.errorResponse) return auth.errorResponse;
        return await getCustomerOrders(auth.adminClient, segments[1], query);
      }
      if (segments.length === 3 && segments[2] === 'rewards' && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, 'customers.rewards.read');
        if (auth.errorResponse) return auth.errorResponse;
        const found = await resolveCustomer(auth.adminClient, segments[1]);
        if (!found.customer) {
          return json(found.status, { error: found.error, ...(found.matches ? { matches: found.matches } : {}) });
        }
        const r = await readCustomerRewards(auth.adminClient, found.customer);
        return json(r.status, r.body);
      }
      if (segments.length === 2 && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, 'customers.read');
        if (auth.errorResponse) return auth.errorResponse;
        return await getCustomer(auth.adminClient, segments[1]);
      }
    }

    // --- rewards (JulinePoints, read-only) ---
    if (segments[0] === 'rewards' && method === 'GET') {
      if (segments.length === 2 && segments[1] === 'config') {
        const auth = await authenticateServiceApiRequest(event, 'rewards.config.read');
        if (auth.errorResponse) return auth.errorResponse;
        const r = await readRewardsConfig(auth.adminClient);
        return json(r.status, r.body);
      }
      if (segments.length === 2 && segments[1] === 'summary') {
        const auth = await authenticateServiceApiRequest(event, 'rewards.summary.read');
        if (auth.errorResponse) return auth.errorResponse;
        const r = await readRewardsSummary(auth.adminClient);
        return json(r.status, r.body);
      }
      if (segments.length === 3 && segments[1] === 'referrals' && segments[2] === 'review') {
        const auth = await authenticateServiceApiRequest(event, 'rewards.referrals.review.list');
        if (auth.errorResponse) return auth.errorResponse;
        const r = await listReferralReview(auth.adminClient, query);
        return json(r.status, r.body);
      }
    }

    // --- catalogue ---
    // --- product submission pool + agent drafts (services/productSubmissionsApi.js) ---
    if (segments[0] === 'product-submissions') {
      // After auth below: an authenticated agent call also reports its task's AI cost.
      const withCost = async (auth, run) => {
        const res = await run();
        if (segments[1]) await recordAgentTaskCost(auth.adminClient, segments[1], event.headers);
        return res;
      };
      if (segments.length === 1 && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, 'product_submissions.list');
        if (auth.errorResponse) return auth.errorResponse;
        return await listSubmissions(auth.adminClient, query);
      }
      if (segments.length === 2 && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, 'product_submissions.read');
        if (auth.errorResponse) return auth.errorResponse;
        return await withCost(auth, () => readSubmission(auth.adminClient, segments[1]));
      }
      if (segments.length === 3 && segments[2] === 'images' && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, 'product_submissions.images.read');
        if (auth.errorResponse) return auth.errorResponse;
        return await withCost(auth, () => readSubmissionImages(auth.adminClient, segments[1]));
      }
      if (segments.length === 3 && segments[2] === 'status' && method === 'POST') {
        const auth = await authenticateServiceApiRequest(event, 'product_submissions.status.update');
        if (auth.errorResponse) return auth.errorResponse;
        return await withCost(auth, () => updateSubmissionStatus(auth.adminClient, segments[1], JSON.parse(event.body || '{}'), auth.apiKey.name));
      }
      if (segments.length === 3 && segments[2] === 'clarifications' && method === 'POST') {
        const auth = await authenticateServiceApiRequest(event, 'product_submissions.request_information');
        if (auth.errorResponse) return auth.errorResponse;
        return await withCost(auth, () => requestSubmissionInformation(auth.adminClient, segments[1], JSON.parse(event.body || '{}'), auth.apiKey.name));
      }
    }
    if (segments[0] === 'products' && segments[1] === 'drafts') {
      if (segments.length === 2 && method === 'POST') {
        const auth = await authenticateServiceApiRequest(event, 'products.draft.create');
        if (auth.errorResponse) return auth.errorResponse;
        return await createProductDraft(auth.adminClient, JSON.parse(event.body || '{}'), auth.apiKey.name);
      }
      if (segments.length === 3 && (method === 'PUT' || method === 'POST')) {
        const auth = await authenticateServiceApiRequest(event, 'products.draft.update');
        if (auth.errorResponse) return auth.errorResponse;
        return await updateProductDraft(auth.adminClient, segments[2], JSON.parse(event.body || '{}'), auth.apiKey.name);
      }
    }
    if (segments[0] === 'tags' && segments.length === 1 && method === 'GET') {
      const auth = await authenticateServiceApiRequest(event, 'tags.list');
      if (auth.errorResponse) return auth.errorResponse;
      return await listTags(auth.adminClient, query);
    }

    if (segments[0] === 'products') {
      if (segments.length === 2 && segments[1] === 'quality' && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, 'products.quality.list');
        if (auth.errorResponse) return auth.errorResponse;
        return await listProductQuality(auth.adminClient, query);
      }
      if (segments.length === 3 && segments[2] === 'revisions' && method === 'POST') {
        const auth = await authenticateServiceApiRequest(event, 'products.revision.create');
        if (auth.errorResponse) return auth.errorResponse;
        return await createRevision(auth.adminClient, segments[1], JSON.parse(event.body || '{}'), auth.apiKey.name);
      }
      if (segments.length === 3 && segments[2] === 'revisions' && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, 'products.revision.read');
        if (auth.errorResponse) return auth.errorResponse;
        return await listRevisions(auth.adminClient, segments[1]);
      }
      if (segments.length === 1 && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, ['products.list', 'products.search']);
        if (auth.errorResponse) return auth.errorResponse;
        return await listProducts(auth.adminClient, query);
      }
      if (segments.length === 3 && segments[2] === 'activity' && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, 'products.activity.read');
        if (auth.errorResponse) return auth.errorResponse;
        return await getProductActivity(auth.adminClient, segments[1]);
      }
      if (segments.length === 2 && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, 'products.read');
        if (auth.errorResponse) return auth.errorResponse;
        return await getProduct(auth.adminClient, segments[1]);
      }
      if (segments.length === 2 && method === 'PATCH') {
        const auth = await authenticateServiceApiRequest(event, 'products.update');
        if (auth.errorResponse) return auth.errorResponse;
        return await applyProductUpdate(auth.adminClient, segments[1], JSON.parse(event.body || '{}'), auth.apiKey.name, isAllowedProductImageUrl);
      }
    }
    if (segments[0] === 'categories' && segments.length === 1 && method === 'GET') {
      const auth = await authenticateServiceApiRequest(event, 'categories.list');
      if (auth.errorResponse) return auth.errorResponse;
      return await listCategories(auth.adminClient, query);
    }

    // --- returns ---
    if (segments[0] === 'returns') {
      if (segments.length === 1 && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, 'returns.list');
        if (auth.errorResponse) return auth.errorResponse;
        return await listReturns(auth.adminClient, query);
      }
      if (segments.length === 3 && segments[2] === 'shipments' && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, 'returns.shipments.read');
        if (auth.errorResponse) return auth.errorResponse;
        return await getReturnShipments(auth.adminClient, segments[1]);
      }
      if (segments.length === 2 && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, 'returns.read');
        if (auth.errorResponse) return auth.errorResponse;
        return await getReturn(auth.adminClient, segments[1]);
      }
    }

    // --- finance ---
    if (segments[0] === 'finance') {
      if (segments.length === 2 && segments[1] === 'pnl' && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, 'finance.pnl.read');
        if (auth.errorResponse) return auth.errorResponse;
        return await getMonthlyPnl(auth.adminClient, query);
      }
      if (segments.length === 2 && segments[1] === 'expenses' && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, 'finance.expenses.list');
        if (auth.errorResponse) return auth.errorResponse;
        return await listOperatingExpenses(auth.adminClient, query);
      }
      if (segments.length === 2 && segments[1] === 'vendor-debits' && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, 'finance.vendor_debits.list');
        if (auth.errorResponse) return auth.errorResponse;
        return await listVendorReturnDebits(auth.adminClient, query);
      }
    }

    // --- influencers ---
    if (segments[0] === 'influencers') {
      if (segments.length === 1 && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, 'influencers.list');
        if (auth.errorResponse) return auth.errorResponse;
        return await listInfluencers(auth.adminClient, query);
      }
      if (segments.length === 3 && segments[2] === 'sales' && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, 'influencers.sales.read');
        if (auth.errorResponse) return auth.errorResponse;
        return await getInfluencerSales(auth.adminClient, segments[1], query);
      }
      if (segments.length === 2 && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, 'influencers.read');
        if (auth.errorResponse) return auth.errorResponse;
        return await getInfluencer(auth.adminClient, segments[1]);
      }
    }

    // --- custom orders ---
    if (segments[0] === 'custom-orders') {
      if (segments.length === 1 && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, 'custom_orders.list');
        if (auth.errorResponse) return auth.errorResponse;
        return await listCustomOrders(auth.adminClient, query);
      }
      if (segments.length === 2 && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, 'custom_orders.read');
        if (auth.errorResponse) return auth.errorResponse;
        return await getCustomOrder(auth.adminClient, segments[1]);
      }
    }

    // --- campaigns ---
    if (segments[0] === 'campaigns') {
      if (segments.length === 1 && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, 'campaigns.list');
        if (auth.errorResponse) return auth.errorResponse;
        return await listCampaigns(auth.adminClient, query);
      }
      if (segments.length === 2 && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, 'campaigns.read');
        if (auth.errorResponse) return auth.errorResponse;
        return await getCampaign(auth.adminClient, segments[1]);
      }
      if (segments.length === 2 && segments[1] === 'drafts' && method === 'POST') {
        const auth = await authenticateServiceApiRequest(event, 'campaigns.draft.create');
        if (auth.errorResponse) return auth.errorResponse;
        const draftBody = JSON.parse(event.body || '{}');
        return await withDraftMedia(auth.adminClient, draftBody, () => createCampaignDraft(auth.adminClient, draftBody));
      }
      if (segments.length === 3 && segments[1] === 'drafts' && method === 'PUT') {
        const auth = await authenticateServiceApiRequest(event, 'campaigns.draft.update');
        if (auth.errorResponse) return auth.errorResponse;
        const draftBody = JSON.parse(event.body || '{}');
        return await withDraftMedia(auth.adminClient, draftBody, () => updateCampaignDraft(auth.adminClient, segments[2], draftBody));
      }
      if (segments.length === 1 && method === 'POST') {
        const auth = await authenticateServiceApiRequest(event, 'campaigns.giveaway.submit');
        if (auth.errorResponse) return auth.errorResponse;
        const body = JSON.parse(event.body || '{}');
        return await submitGiveawayCampaign(auth.adminClient, body);
      }
      if (segments.length === 2 && segments[1] !== 'drafts' && method === 'PUT') {
        const auth = await authenticateServiceApiRequest(event, 'campaigns.giveaway.update');
        if (auth.errorResponse) return auth.errorResponse;
        const body = JSON.parse(event.body || '{}');
        return await updateGiveawayCampaign(auth.adminClient, segments[1], body);
      }
    }

    // --- vouchers ---
    if (segments[0] === 'vouchers') {
      if (segments.length === 1 && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, 'vouchers.list');
        if (auth.errorResponse) return auth.errorResponse;
        return await listVouchers(auth.adminClient, query);
      }
      if (segments.length === 2 && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, 'vouchers.read');
        if (auth.errorResponse) return auth.errorResponse;
        return await getVoucher(auth.adminClient, segments[1]);
      }
      if (segments.length === 2 && segments[1] === 'drafts' && method === 'POST') {
        const auth = await authenticateServiceApiRequest(event, 'vouchers.draft.create');
        if (auth.errorResponse) return auth.errorResponse;
        return await createVoucherDraft(auth.adminClient, JSON.parse(event.body || '{}'));
      }
    }

    // --- notifications ---
    if (segments[0] === 'notifications') {
      if (segments.length === 2 && segments[1] === 'email-templates' && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, 'notifications.email_templates.list');
        if (auth.errorResponse) return auth.errorResponse;
        return await listEmailTemplates(auth.adminClient, query);
      }
      if (segments.length === 2 && segments[1] === 'email' && method === 'POST') {
        const auth = await authenticateServiceApiRequest(event, 'notifications.email.send');
        if (auth.errorResponse) return auth.errorResponse;
        const body = JSON.parse(event.body || '{}');
        return await sendEmail(body, auth.apiKey?.name || null);
      }
      if (segments.length === 3 && segments[1] === 'email' && segments[2] === 'bulk' && method === 'POST') {
        const auth = await authenticateServiceApiRequest(event, 'notifications.email.send_bulk');
        if (auth.errorResponse) return auth.errorResponse;
        const body = JSON.parse(event.body || '{}');
        return await sendEmailBulk(body, auth.apiKey?.name || null);
      }
      if (segments.length === 2 && segments[1] === 'push' && method === 'POST') {
        const body = JSON.parse(event.body || '{}');
        const requestedAudience = String(body?.audience || '');
        const isBulk = requestedAudience !== 'single';
        const auth = await authenticateServiceApiRequest(
          event,
          isBulk ? 'notifications.push.broadcast' : ['notifications.push.send', 'notifications.push.broadcast']
        );
        if (auth.errorResponse) return auth.errorResponse;
        const allowedAudiences = auth.apiKey.scopes.includes('notifications.push.broadcast')
          ? new Set(['single', 'all_customers', 'all_vendors', 'all_staff', 'segment'])
          : new Set(['single']);
        return await sendOrSchedulePush(auth.adminClient, body, { allowedAudiences, apiKeyName: auth.apiKey.name });
      }
    }

    // --- meta (ads + organic social) ---
    if (segments[0] === 'meta' && segments[1] === 'ads') {
      if (segments.length === 3 && segments[2] === 'campaigns' && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, 'meta.ads.campaigns.list');
        if (auth.errorResponse) return auth.errorResponse;
        return await callMetaAdsHandler(getMetaCampaigns);
      }
      if (segments.length === 4 && segments[2] === 'campaigns' && segments[3] === 'sync' && method === 'POST') {
        const auth = await authenticateServiceApiRequest(event, 'meta.ads.campaigns.sync');
        if (auth.errorResponse) return auth.errorResponse;
        return await callMetaAdsHandler(syncMetaCampaigns, null);
      }
      if (segments.length === 5 && segments[2] === 'campaigns' && segments[4] === 'status' && method === 'PUT') {
        const auth = await authenticateServiceApiRequest(event, 'meta.ads.campaigns.status.update');
        if (auth.errorResponse) return auth.errorResponse;
        const body = JSON.parse(event.body || '{}');
        return await callMetaAdsHandler(updateMetaCampaignStatus, segments[3], body.status, null);
      }
      if (segments.length === 5 && segments[2] === 'campaigns' && segments[4] === 'budget' && method === 'PUT') {
        const auth = await authenticateServiceApiRequest(event, 'meta.ads.campaigns.budget.update');
        if (auth.errorResponse) return auth.errorResponse;
        const body = JSON.parse(event.body || '{}');
        return await callMetaAdsHandler(updateMetaCampaignBudget, segments[3], body.daily_budget, null);
      }
      if (segments.length === 3 && segments[2] === 'drafts' && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, 'meta.ads.drafts.list');
        if (auth.errorResponse) return auth.errorResponse;
        return await callMetaAdsHandler(getMetaDrafts, query.status);
      }
      if (segments.length === 3 && segments[2] === 'drafts' && method === 'POST') {
        const auth = await authenticateServiceApiRequest(event, 'meta.ads.drafts.create');
        if (auth.errorResponse) return auth.errorResponse;
        const body = JSON.parse(event.body || '{}');
        return await callMetaAdsHandler(createMetaDraft, body, null);
      }
      if (segments.length === 5 && segments[2] === 'drafts' && segments[4] === 'approve' && method === 'PUT') {
        const auth = await authenticateServiceApiRequest(event, 'meta.ads.drafts.approve');
        if (auth.errorResponse) return auth.errorResponse;
        return await callMetaAdsHandler(approveMetaDraft, segments[3], null);
      }
      if (segments.length === 5 && segments[2] === 'drafts' && segments[4] === 'publish' && method === 'POST') {
        const auth = await authenticateServiceApiRequest(event, 'meta.ads.drafts.publish');
        if (auth.errorResponse) return auth.errorResponse;
        const body = JSON.parse(event.body || '{}');
        return await callMetaAdsHandler(publishMetaDraft, segments[3], body, null);
      }
      if (segments.length === 3 && segments[2] === 'account' && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, 'meta.ads.account.read');
        if (auth.errorResponse) return auth.errorResponse;
        return await callMetaAdsHandler(getMetaAccountInfo);
      }
      if (segments.length === 3 && segments[2] === 'recommendations' && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, 'meta.ads.recommendations.list');
        if (auth.errorResponse) return auth.errorResponse;
        return await callMetaAdsHandler(getMetaRecommendations);
      }
      if (segments.length === 3 && segments[2] === 'upload-video' && method === 'POST') {
        const auth = await authenticateServiceApiRequest(event, 'meta.ads.video.upload');
        if (auth.errorResponse) return auth.errorResponse;
        const body = JSON.parse(event.body || '{}');
        return await callMetaAdsHandler(uploadMetaVideo, body);
      }
      if (segments.length === 3 && segments[2] === 'video-thumbnail' && method === 'POST') {
        const auth = await authenticateServiceApiRequest(event, 'meta.ads.video.thumbnail');
        if (auth.errorResponse) return auth.errorResponse;
        const body = JSON.parse(event.body || '{}');
        return await callMetaAdsHandler(setMetaVideoThumbnail, body);
      }
    }
    if (segments[0] === 'meta' && segments[1] === 'social') {
      if (segments.length === 4 && segments[2] === 'facebook' && segments[3] === 'post' && method === 'POST') {
        const auth = await authenticateServiceApiRequest(event, 'meta.social.facebook.post');
        if (auth.errorResponse) return auth.errorResponse;
        const body = JSON.parse(event.body || '{}');
        return await postFacebookPage(body);
      }
      if (segments.length === 4 && segments[2] === 'instagram' && segments[3] === 'post' && method === 'POST') {
        const auth = await authenticateServiceApiRequest(event, 'meta.social.instagram.post');
        if (auth.errorResponse) return auth.errorResponse;
        const body = JSON.parse(event.body || '{}');
        return await postInstagramImage(body);
      }
      if (segments.length === 4 && segments[2] === 'facebook' && segments[3] === 'page' && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, 'meta.social.page.read');
        if (auth.errorResponse) return auth.errorResponse;
        return await callMetaSocialRead(getFacebookPageProfile);
      }
      if (segments.length === 4 && segments[2] === 'facebook' && segments[3] === 'posts' && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, 'meta.social.page.posts.list');
        if (auth.errorResponse) return auth.errorResponse;
        return await callMetaSocialRead(listFacebookPagePosts, { limit: query.limit });
      }
      if (segments.length === 4 && segments[2] === 'facebook' && segments[3] === 'insights' && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, 'meta.social.page.insights.read');
        if (auth.errorResponse) return auth.errorResponse;
        return await callMetaSocialRead(getFacebookPageInsights, insightsQueryArgs(query));
      }
      if (segments.length === 4 && segments[2] === 'instagram' && segments[3] === 'account' && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, 'meta.social.instagram.account.read');
        if (auth.errorResponse) return auth.errorResponse;
        return await callMetaSocialRead(getInstagramProfile);
      }
      if (segments.length === 4 && segments[2] === 'instagram' && segments[3] === 'media' && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, 'meta.social.instagram.media.list');
        if (auth.errorResponse) return auth.errorResponse;
        return await callMetaSocialRead(listInstagramMedia, { limit: query.limit });
      }
      if (segments.length === 4 && segments[2] === 'instagram' && segments[3] === 'insights' && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, 'meta.social.instagram.insights.read');
        if (auth.errorResponse) return auth.errorResponse;
        return await callMetaSocialRead(getInstagramInsights, insightsQueryArgs(query));
      }
    }

    // --- whatsapp.* (internal outreach) ---
    if (segments[0] === 'whatsapp') {
      if (segments.length === 2 && segments[1] === 'threads' && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, 'whatsapp.threads.list');
        if (auth.errorResponse) return auth.errorResponse;
        return await listWhatsAppThreadsRoute(query);
      }
      if (segments.length === 2 && segments[1] === 'thread' && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, 'whatsapp.thread.read');
        if (auth.errorResponse) return auth.errorResponse;
        return await readWhatsAppThreadRoute(query);
      }
      if (segments.length === 2 && segments[1] === 'templates' && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, 'whatsapp.templates.list');
        if (auth.errorResponse) return auth.errorResponse;
        return await listWhatsAppTemplatesRoute();
      }
      if (segments.length === 2 && segments[1] === 'message' && method === 'POST') {
        const auth = await authenticateServiceApiRequest(event, 'whatsapp.message.send');
        if (auth.errorResponse) return auth.errorResponse;
        const body = JSON.parse(event.body || '{}');
        return await sendWhatsAppMessageRoute(body);
      }
      if (segments.length === 2 && segments[1] === 'template' && method === 'POST') {
        const auth = await authenticateServiceApiRequest(event, 'whatsapp.template.send');
        if (auth.errorResponse) return auth.errorResponse;
        const body = JSON.parse(event.body || '{}');
        return await sendWhatsAppTemplateRoute(body);
      }
    }

    if (segments[0] === 'marketing') {
      if (segments.length === 3 && segments[1] === 'leads' && segments[2] === 'count' && method === 'GET') {
        const auth = await authenticateServiceApiRequest(event, 'marketing.leads.preview_count');
        if (auth.errorResponse) return auth.errorResponse;
        return await getMarketingLeadCountRoute(auth.adminClient);
      }
      if (segments.length === 3 && segments[1] === 'leads' && segments[2] === 'whatsapp' && method === 'POST') {
        const auth = await authenticateServiceApiRequest(event, 'marketing.leads.send_whatsapp');
        if (auth.errorResponse) return auth.errorResponse;
        const body = JSON.parse(event.body || '{}');
        return await sendMarketingLeadsWhatsAppRoute(auth.adminClient, body);
      }
      if (segments.length === 3 && segments[1] === 'leads' && segments[2] === 'email' && method === 'POST') {
        const auth = await authenticateServiceApiRequest(event, 'marketing.leads.send_email');
        if (auth.errorResponse) return auth.errorResponse;
        const body = JSON.parse(event.body || '{}');
        return await sendMarketingLeadsEmailRoute(auth.adminClient, body);
      }
    }

    return json(404, { error: `No route for ${method} /api/v1/${path}` });
  } catch (err) {
    if (err instanceof SyntaxError) return json(400, { error: 'Invalid JSON body' });
    console.error('[public-api] unhandled error:', err);
    return json(500, { error: 'Internal server error' });
  }
};
