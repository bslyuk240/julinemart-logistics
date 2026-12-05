/**
 * POST /api/create-order
 *
 * Public endpoint — no authentication required (customers place orders).
 * Creates an order in Supabase, grouped into sub-orders by vendor.
 * Returns the order ID and a Paystack-compatible payment reference.
 *
 * Body:
 *   customer_name, customer_email, customer_phone   (required)
 *   delivery_address, delivery_city, delivery_state, delivery_zone  (required)
 *   delivery_lga, delivery_landmark  (optional)
 *   items: [{ product_id, variation_id?, quantity }]  (required, min 1)
 *   shipping_fee: number  (required, ₦)
 *   voucher_code?: string
 *   influencer_coupon_code?: string  (active influencer coupon; shipping_discount applied server-side to shipping_fee)
 *   special_instructions?: string
 *   order_notes?: string
 */

import {
  headers,
  jsonResponse,
  adminClient,
  isPlainObject,
  mergeGlobalSourcingMetadata,
  extractGlobalSourcingFromSupabaseMeta,
} from './services/global-sourcing-utils.js';
import { checkRateLimit } from './services/rate-limit.js';
import { authenticateCustomer } from './services/customerAuth.js';
// CJ auto-ordering removed — supplier orders are placed manually via Global Sourcing → Inbound Shipments
// Generic percentage/fixed/free shipping-discount calculator — used for both
// influencer coupons and campaign vouchers (same shipping_discount_type/value shape).
import { computeInfluencerShippingDiscount as computeShippingDiscount } from './services/influencer-order-sale.js';
import {
  computeCustomisationAdjustment,
  validateCustomisation,
} from './services/custom-order-utils.js';
import { loadApprovedLocations, resolveApprovedLocation } from './services/locationResolver.js';
import { computeCatalogVoucherDiscount } from './services/voucher-scope.js';
import { firstDeliveryError, validateDeliveryDetails } from './services/deliveryDetails.js';
function generateRef() {
  const ts = Date.now().toString(36).toUpperCase();
  const rand = Math.random().toString(36).slice(2, 6).toUpperCase();
  return `JLO-${ts}-${rand}`;
}

/** Match sub_orders.tracking_number placeholder style from woocommerce-webhook */
function jloTrackingPlaceholder() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = 'JLO-';
  for (let i = 0; i < 8; i++) s += chars[Math.floor(Math.random() * chars.length)];
  return s;
}

function mergeProductVariationSourcingMeta(product, variation) {
  const base = isPlainObject(product?.sourcing_meta) ? product.sourcing_meta : {};
  const over = isPlainObject(variation?.sourcing_meta) ? variation.sourcing_meta : {};
  return { ...base, ...over };
}

export async function handler(event) {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 200, headers, body: '' };
  if (event.httpMethod !== 'POST') return jsonResponse(405, { error: 'Method not allowed' });
  if (!adminClient) return jsonResponse(503, { error: 'Database not configured' });

  let body;
  try { body = JSON.parse(event.body || '{}'); }
  catch { return jsonResponse(400, { error: 'Invalid JSON body' }); }

  // Quote-only calls (checkout totals preview, no order written) get their own,
  // roomier bucket so toggling points or a voucher doesn't burn order attempts.
  const quoteOnly = body.quote_only === true;
  const { limited, response } = await checkRateLimit(event, {
    name: quoteOnly ? 'create-order-quote' : 'create-order',
    max: quoteOnly ? 40 : 8,
    window: '5 m',
    retryAfterSeconds: 300,
  });
  if (limited) return response;

  // Optional login: when a valid customer JWT is sent, link the order to that
  // verified account (needed for JulinePoints). Guests, a missing token or an
  // invalid/expired one all fall through as a normal guest order — checkout
  // must never fail because of this.
  let authedCustomerId = null;
  if (event.headers?.authorization || event.headers?.Authorization) {
    try {
      const { userId } = await authenticateCustomer(event);
      authedCustomerId = userId || null;
    } catch {
      authedCustomerId = null;
    }
  }

  let {
    customer_name,
    customer_email,
    customer_phone,
    delivery_address,
    delivery_city,
    delivery_state,
    delivery_zone,
    delivery_lga,
    delivery_landmark,
    items = [],
    shipping_fee = 0,
    voucher_code,
    influencer_coupon_code,
    special_instructions,
    order_notes,
    fulfillment_method = 'delivery',
  } = body;

  // JulinePoints: the browser only says HOW MANY points it would like to use
  // (or "as many as allowed"). The server decides what is actually allowed.
  const pointsUseMax = body.points_use_max === true;
  const pointsRequested =
    Number.isInteger(body.points_to_redeem) && body.points_to_redeem > 0 ? body.points_to_redeem : 0;
  const wantsPoints = pointsUseMax || pointsRequested > 0;

  // ── Validate required fields ──────────────────────────────────────────────
  const missing = [];
  if (!customer_name?.trim()) missing.push('customer_name');
  if (!customer_email?.trim()) missing.push('customer_email');
  if (!customer_phone?.trim()) missing.push('customer_phone');
  if (!delivery_address?.trim()) missing.push('delivery_address');
  if (!delivery_city?.trim()) missing.push('delivery_city');
  if (!delivery_state?.trim()) missing.push('delivery_state');
  if (!delivery_zone?.trim()) missing.push('delivery_zone');
  if (!Array.isArray(items) || items.length === 0) missing.push('items');
  const isStorePickup = fulfillment_method === 'store_pickup';
  const isReservation = fulfillment_method === 'reservation';
  const isLocalCollection = isStorePickup || isReservation;
  // A quote-only call previews totals before the customer has filled in
  // delivery details, so it only needs the items.
  const quoteMissingItems = !Array.isArray(items) || items.length === 0;
  if (quoteOnly ? quoteMissingItems : missing.length > 0) {
    return jsonResponse(400, {
      error: `Missing required fields: ${quoteOnly ? 'items' : missing.join(', ')}`,
    });
  }

  if (!quoteOnly) {
    const deliveryCheck = validateDeliveryDetails({
      name: customer_name,
      email: customer_email,
      phone: customer_phone,
      address: delivery_address,
      city: delivery_city,
      state: delivery_state,
      requireAddress: !isLocalCollection,
      nameLabel: 'Customer name',
    });
    if (!deliveryCheck.ok) {
      return jsonResponse(400, { error: firstDeliveryError(deliveryCheck) });
    }
    customer_name = deliveryCheck.normalized.name;
    customer_email = deliveryCheck.normalized.email;
    if (!isLocalCollection) {
      delivery_city = deliveryCheck.normalized.city;
      delivery_state = deliveryCheck.normalized.state;
      delivery_address = deliveryCheck.normalized.address;
    }
  }

  for (const item of items) {
    if (!item.product_id) return jsonResponse(400, { error: 'Each item must have a product_id' });
    if (!Number.isInteger(item.quantity) || item.quantity < 1) {
      return jsonResponse(400, { error: 'Each item must have a quantity >= 1' });
    }
  }

  // Set once the order row exists; the catch below uses it to undo a half-built
  // order (see abandonOrder) so a failure never leaves a pending order behind.
  let abandonPending = null;

  try {
    // ── Resolve products and prices ─────────────────────────────────────────
    const productIds = [...new Set(items.map((i) => i.product_id))];
    const variationIds = [...new Set(items.map((i) => i.variation_id).filter(Boolean))];

    // Separate UUIDs from WooCommerce numeric IDs (items added from listing page
    // via WooCommerce fallback won't have Supabase UUIDs)
    const isUuid = (id) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(id));
    const productUuids = productIds.filter(isUuid);
    const productWooIds = productIds.filter((id) => !isUuid(id) && Number(id) > 0).map(Number);
    const variationUuids = variationIds.filter(isUuid);
    const variationWooIds = variationIds.filter((id) => !isUuid(id) && Number(id) > 0).map(Number);

    const productSelect =
      'id, woo_product_id, name, slug, sku, regular_price, sale_price, cost_price, stock_status, vendor_id, hub_id, type, sourcing_meta, ships_from_abroad, warranty_type, warranty_months';
    const variationSelect =
      'id, woo_variation_id, product_id, sku, regular_price, sale_price, cost_price, stock_status, attributes, vendor_id, hub_id, sourcing_meta';

    const [
      { data: productsByUuid },
      { data: productsByWoo },
      { data: variationsByUuid },
      { data: variationsByWoo },
    ] = await Promise.all([
      productUuids.length > 0
        ? adminClient.from('products').select(productSelect).in('id', productUuids)
        : Promise.resolve({ data: [] }),
      productWooIds.length > 0
        ? adminClient.from('products').select(productSelect).in('woo_product_id', productWooIds)
        : Promise.resolve({ data: [] }),
      variationUuids.length > 0
        ? adminClient.from('product_variations').select(variationSelect).in('id', variationUuids)
        : Promise.resolve({ data: [] }),
      variationWooIds.length > 0
        ? adminClient.from('product_variations').select(variationSelect).in('woo_variation_id', variationWooIds)
        : Promise.resolve({ data: [] }),
    ]);

    // Build lookup maps: keyed by UUID and by WC numeric id
    const productMap = new Map();
    for (const p of [...(productsByUuid || []), ...(productsByWoo || [])]) {
      productMap.set(p.id, p);
      if (p.woo_product_id) productMap.set(String(p.woo_product_id), p);
    }
    const variationMap = new Map();
    for (const v of [...(variationsByUuid || []), ...(variationsByWoo || [])]) {
      variationMap.set(v.id, v);
      if (v.woo_variation_id) variationMap.set(String(v.woo_variation_id), v);
    }

    // ── Custom order schemas (when line carries customisation) ───────────────
    const customProductIds = [
      ...new Set(
        items
          .filter((i) => i.customisation?.schema_id)
          .map((i) => i.product_id)
          .filter((id) => /^[0-9a-f-]{36}$/i.test(String(id)))
      ),
    ];
    const schemaMap = new Map();
    if (customProductIds.length > 0) {
      const { data: schemas } = await adminClient
        .from('product_customisation_schemas')
        .select('*')
        .in('product_id', customProductIds);
      for (const s of schemas || []) schemaMap.set(s.product_id, s);
    }

    // ── Build resolved line items ───────────────────────────────────────────
    const resolvedItems = [];
    for (const item of items) {
      const product = productMap.get(item.product_id) || productMap.get(String(item.product_id));
      if (!product) return jsonResponse(404, { error: `Product not found: ${item.product_id}` });

      const variation = item.variation_id
        ? (variationMap.get(item.variation_id) || variationMap.get(String(item.variation_id)))
        : null;
      if (item.variation_id && !variation) {
        return jsonResponse(404, { error: `Variation not found: ${item.variation_id}` });
      }

      // Use sale_price if set, else regular_price; variation price takes precedence
      let source = variation || product;
      let unitPrice = Number(source.sale_price || source.regular_price || 0);

      // Variable products have null price on the parent; price lives on variations.
      // If no variation resolved (e.g. cart persisted with id=0 before a fix), fall
      // back to the cheapest active variation so the order isn't rejected.
      if (unitPrice <= 0 && product.type === 'variable' && !variation) {
        const { data: fallbackVars } = await adminClient
          .from('product_variations')
          .select('id, regular_price, sale_price, sku, vendor_id, hub_id, sourcing_meta')
          .eq('product_id', product.id)
          .eq('is_active', true)
          .order('regular_price', { ascending: true })
          .limit(1);
        const fallback = fallbackVars?.[0];
        if (fallback) {
          source = fallback;
          unitPrice = Number(fallback.sale_price || fallback.regular_price || 0);
        }
      }

      if (unitPrice <= 0) {
        return jsonResponse(400, { error: `Product "${product.name}" has no price set` });
      }

      let customisationSnapshot = null;
      if (item.customisation?.schema_id) {
        const schema = schemaMap.get(product.id);
        if (!schema || schema.id !== item.customisation.schema_id) {
          return jsonResponse(400, { error: `Invalid customisation for "${product.name}"` });
        }
        if (!Array.isArray(schema.fields) || schema.fields.length === 0) {
          return jsonResponse(400, { error: `"${product.name}" is not a custom order product` });
        }
        const fieldValues = item.customisation.field_values || {};
        const validationError = validateCustomisation(schema, fieldValues);
        if (validationError) {
          return jsonResponse(400, { error: validationError });
        }
        const serverAdjustment = computeCustomisationAdjustment(schema, fieldValues);
        const clientAdjustment = Number(item.customisation.price_adjustment || 0);
        if (Math.abs(serverAdjustment - clientAdjustment) > 0.02) {
          return jsonResponse(400, { error: 'Customisation price mismatch — refresh and try again' });
        }
        unitPrice += serverAdjustment;
        customisationSnapshot = {
          schema_id: schema.id,
          field_values: fieldValues,
          price_adjustment: serverAdjustment,
        };
      }

      // source may be the resolved variation, fallback variation, or product
      const effectiveVariation = variation || (source !== product ? source : null);
      const hubFallback = effectiveVariation?.hub_id || product.hub_id || null;
      const mergedSourcingMeta = mergeProductVariationSourcingMeta(product, effectiveVariation);
      const globalSourcing = extractGlobalSourcingFromSupabaseMeta(mergedSourcingMeta, {
        hubIdFallback: hubFallback,
        shipsFromAbroadColumn: product.ships_from_abroad === true,
      });

      // Snapshot cost_price from product/variation at time of order — never changes later
      const costPrice = Number(effectiveVariation?.cost_price ?? product.cost_price ?? 0) || null;

      resolvedItems.push({
        product_id: product.id,
        product_name: product.name,
        product_sku: effectiveVariation?.sku || product.sku || null,
        variation_id: effectiveVariation?.id || null,
        variation_details: effectiveVariation ? { attributes: effectiveVariation.attributes || [] } : null,
        vendor_id: effectiveVariation?.vendor_id || product.vendor_id || null,
        hub_id: effectiveVariation?.hub_id || product.hub_id || null,
        unit_price: unitPrice,
        cost_price: costPrice,
        quantity: item.quantity,
        subtotal: unitPrice * item.quantity,
        warranty_type:
          product.warranty_type && product.warranty_type !== 'none' ? product.warranty_type : null,
        warranty_months:
          product.warranty_months && Number(product.warranty_months) > 0
            ? Number(product.warranty_months)
            : null,
        globalSourcing,
        // for voucher restriction matching
        _wooProductId: product.woo_product_id || null,
        _parentSku: product.sku || null,
        // for sub_order items JSONB
        _name: product.name,
        _sku: effectiveVariation?.sku || product.sku || null,
        _vendorId: effectiveVariation?.vendor_id || product.vendor_id || null,
        _hubId: effectiveVariation?.hub_id || product.hub_id || null,
        _variationAttributes: effectiveVariation?.attributes || [],
        _customisation: customisationSnapshot,
      });
    }

    const subtotal = resolvedItems.reduce((s, i) => s + i.subtotal, 0);

    if (isLocalCollection) {
      const vendorIds = [...new Set(resolvedItems.map((i) => i.vendor_id).filter(Boolean))];
      if (vendorIds.length !== 1) {
        return jsonResponse(400, {
          error: 'Store pickup and reservation are only available for single-vendor orders',
        });
      }
      const vendorId = vendorIds[0];
      const { data: vendorRow } = await adminClient
        .from('vendors')
        .select('id, approved_location_id')
        .eq('id', vendorId)
        .maybeSingle();
      if (!vendorRow?.approved_location_id) {
        return jsonResponse(400, { error: 'This seller does not support store pickup or reservation' });
      }
      const { data: loc } = await adminClient
        .from('approved_vendor_locations')
        .select('supports_customer_pickup')
        .eq('id', vendorRow.approved_location_id)
        .maybeSingle();
      if (!loc?.supports_customer_pickup) {
        return jsonResponse(400, { error: 'This seller does not support store pickup or reservation' });
      }
      const { data: verification } = await adminClient
        .from('seller_verifications')
        .select('id')
        .eq('vendor_id', vendorId)
        .eq('verification_type', 'physical_store')
        .eq('status', 'approved')
        .maybeSingle();
      if (!verification) {
        return jsonResponse(400, { error: 'This seller is not verified for in-store collection' });
      }
    }

    // ── Voucher check ──────────────────────────────────────────────────────
    let discountAmount = 0;
    let voucherRow = null;
    if (voucher_code?.trim()) {
      const { data: voucher } = await adminClient
        .from('campaign_vouchers')
        .select('id, code, discount_type, discount_value, shipping_discount_type, shipping_discount_value, max_uses, current_uses, max_uses_per_customer, owner_customer_id, valid_from, valid_until, status, campaign_id, product_ids, product_skus, vendor_ids, category_ids, gift_box_skus, gift_occasion_slugs, gift_recipient_slugs')
        .eq('code', voucher_code.trim().toUpperCase())
        .eq('status', 'active')
        .maybeSingle();

      if (!voucher) return jsonResponse(400, { error: 'Invalid or expired voucher code' });
      const now = new Date();
      if (voucher.valid_from && new Date(voucher.valid_from) > now) {
        return jsonResponse(400, { error: 'Voucher is not yet valid' });
      }
      if (voucher.valid_until && new Date(voucher.valid_until) < now) {
        return jsonResponse(400, { error: 'Voucher has expired' });
      }
      if (voucher.max_uses != null && voucher.current_uses >= voucher.max_uses) {
        return jsonResponse(400, { error: 'Voucher has reached its usage limit' });
      }
      // Account-bound voucher: only its owner, signed in, may use it.
      if (voucher.owner_customer_id && voucher.owner_customer_id !== authedCustomerId) {
        return jsonResponse(403, {
          error: authedCustomerId
            ? 'This voucher belongs to a different account.'
            : 'Sign in to the account this voucher was issued to, to use it.',
          code: 'voucher_owner_mismatch',
        });
      }
      // Per-customer limit, by normalised email over this voucher's non-cancelled orders.
      // shortcut: two simultaneous checkouts by the same email can both pass; move into claim_voucher_use if abused.
      const voucherEmail = (customer_email || '').trim().toLowerCase();
      if (voucher.max_uses_per_customer > 0 && voucherEmail) {
        const { count, error: perCustErr } = await adminClient
          .from('orders')
          .select('id', { count: 'exact', head: true })
          .eq('metadata->>voucher_code', voucher.code)
          .eq('customer_email', voucherEmail)
          .neq('overall_status', 'cancelled');
        if (perCustErr) {
          console.error('create-order: per-customer voucher check failed', perCustErr.message);
          return jsonResponse(503, { error: 'Could not apply the voucher. Please try again.' });
        }
        if (count >= voucher.max_uses_per_customer) {
          return jsonResponse(400, { error: 'You have already used this voucher the maximum number of times.' });
        }
      }

      // Product / vendor / category restrictions are enforced here, on the
      // server-resolved lines: the cart preview's check is not authoritative,
      // and the discount must only cover the items the voucher is for.
      const categoriesByProduct = new Map();
      if (voucher.category_ids?.length) {
        const { data: mapRows, error: mapErr } = await adminClient
          .from('product_category_map')
          .select('product_id, category_id')
          .in('product_id', [...new Set(resolvedItems.map((i) => i.product_id))]);
        if (mapErr) {
          console.error('create-order: voucher category lookup failed', mapErr.message);
          return jsonResponse(503, { error: 'Could not apply the voucher. Please try again.' });
        }
        for (const row of mapRows || []) {
          if (!categoriesByProduct.has(row.product_id)) categoriesByProduct.set(row.product_id, []);
          categoriesByProduct.get(row.product_id).push(row.category_id);
        }
      }
      const scoped = computeCatalogVoucherDiscount(
        voucher,
        resolvedItems.map((i) => ({
          productId: i.product_id,
          wooProductId: i._wooProductId,
          sku: i.product_sku,
          parentSku: i._parentSku,
          vendorId: i.vendor_id,
          categoryIds: categoriesByProduct.get(i.product_id) || [],
          subtotal: i.subtotal,
        }))
      );
      if (!scoped.ok) return jsonResponse(400, { error: scoped.error });
      discountAmount = scoped.discount;

      voucherRow = voucher;
    }

    // ── Influencer shipping code (Supabase / PWA — not WooCommerce) ─────────
    const shippingFeeBase = isLocalCollection
      ? 0
      : Math.max(Number(shipping_fee) || 0, 0);
    let influencerMeta = null;
    let influencerShippingDiscount = 0;
    if (influencer_coupon_code?.trim()) {
      const code = influencer_coupon_code.trim().toUpperCase();
      const { data: influencer } = await adminClient
        .from('influencers')
        .select('*')
        .eq('coupon_code', code)
        .eq('status', 'active')
        .maybeSingle();

      if (!influencer) {
        return jsonResponse(400, { error: 'Invalid influencer code' });
      }

      const minOrderValue = parseFloat(influencer.minimum_order_value || '0');
      if (subtotal < minOrderValue) {
        return jsonResponse(400, {
          error: `Minimum order of ₦${minOrderValue.toLocaleString()} required for this influencer code`,
        });
      }

      influencerShippingDiscount = computeShippingDiscount(influencer, shippingFeeBase);
      influencerMeta = {
        influencer_id: influencer.id,
        coupon_code: influencer.coupon_code,
        shipping_discount_amount: influencerShippingDiscount,
        shipping_base_amount: shippingFeeBase,
      };
    }

    // Campaign vouchers can also carry a shipping discount (set on the voucher
    // itself, independent of any influencer coupon) — stacks with the influencer
    // discount above, capped to the shipping fee itself.
    const voucherShippingDiscount = voucherRow ? computeShippingDiscount(voucherRow, shippingFeeBase) : 0;

    // ── Totals ─────────────────────────────────────────────────────────────
    const shippingFee = Math.max(shippingFeeBase - influencerShippingDiscount - voucherShippingDiscount, 0);
    // ── JulinePoints redemption ────────────────────────────────────────────
    // Applied after product/campaign/voucher discounts, to merchandise only
    // (shipping is never reduced by points). The database quote applies the
    // active config (cap %, minimum, per-order max, partial use) and is the
    // only authority on the amount.
    const eligibleMerch = Math.max(subtotal - discountAmount, 0);
    let pointsApplied = 0;
    let pointsNaira = 0;
    let pointsQuote = { enabled: false, reason: authedCustomerId ? 'unavailable' : 'sign_in' };
    if (authedCustomerId && (wantsPoints || quoteOnly)) {
      const requested = pointsUseMax ? null : pointsRequested; // null = maximum, 0 = preview
      const { data: q, error: qErr } = await adminClient.rpc('rewards_quote_redemption', {
        p_user: authedCustomerId,
        p_eligible: eligibleMerch,
        p_requested: requested,
      });
      if (qErr) {
        console.error('create-order: points quote failed', qErr.message);
        if (wantsPoints) {
          return jsonResponse(503, { error: 'JulinePoints is unavailable right now. Remove points and try again.' });
        }
      } else if (q) {
        pointsQuote = q;
      }
    }
    if (wantsPoints) {
      if (!authedCustomerId) {
        return jsonResponse(401, { error: 'Sign in to use your JulinePoints.' });
      }
      if (!pointsQuote.enabled) {
        return jsonResponse(400, { error: 'JulinePoints cannot be used on this order.' });
      }
      if (!pointsUseMax && Number(pointsQuote.applied_points) !== pointsRequested) {
        return jsonResponse(409, {
          error: 'Your available JulinePoints changed. Please review your order and try again.',
          code: 'points_changed',
          points: pointsQuote,
        });
      }
      pointsApplied = Number(pointsQuote.applied_points) || 0;
      pointsNaira = pointsApplied > 0 ? Number(pointsQuote.naira_value) || 0 : 0;
    }

    const totalAmount = Math.round(
      Math.max(subtotal - discountAmount - pointsNaira + shippingFee, 0) * 100
    ) / 100;

    if (quoteOnly) {
      return jsonResponse(200, {
        success: true,
        quote: {
          subtotal,
          discount_amount: discountAmount,
          eligible_merchandise: eligibleMerch,
          shipping_fee: shippingFee,
          points_discount: pointsNaira,
          total_amount: totalAmount,
          points: pointsQuote,
        },
      });
    }
    const paymentReference = generateRef();

    // Giveaway reward vouchers (early-bird / grand prize / consolation) are
    // linked to their campaign from the campaigns side, and the voucher rows
    // themselves often have campaign_id = null — so fall back to whichever
    // giveaway references this voucher, or those orders get no attribution.
    // A failed lookup must never block checkout.
    let attributedCampaignId = voucherRow?.campaign_id || null;
    if (voucherRow && !attributedCampaignId) {
      const { data: giveaway } = await adminClient
        .from('campaigns')
        .select('id')
        .or(`early_bird_voucher_id.eq.${voucherRow.id},grand_prize_voucher_id.eq.${voucherRow.id},consolation_voucher_id.eq.${voucherRow.id}`)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      attributedCampaignId = giveaway?.id || null;
    }

    // ── Insert order ───────────────────────────────────────────────────────
    const { data: order, error: orderErr } = await adminClient
      .from('orders')
      .insert({
        // order_number is auto-assigned by DB trigger
        customer_name: customer_name.trim(),
        customer_email: customer_email.trim().toLowerCase(),
        customer_phone: customer_phone.trim(),
        customer_id: authedCustomerId,
        delivery_address: delivery_address.trim(),
        delivery_city: delivery_city.trim(),
        delivery_state: delivery_state.trim(),
        delivery_zone: delivery_zone.trim(),
        delivery_lga: delivery_lga?.trim() || null,
        delivery_landmark: delivery_landmark?.trim() || null,
        subtotal,
        total_amount: totalAmount,
        shipping_fee_paid: shippingFee,
        discount_amount: discountAmount,
        points_redeemed: pointsApplied,
        points_discount: pointsNaira,
        // Attribution: piggybacks on the redeemed voucher's own campaign link
        // rather than a separate checkout payload field — a campaign-linked
        // voucher IS the evidence the order came from that campaign.
        campaign_id: attributedCampaignId,
        payment_status: 'pending',
        overall_status: 'pending',
        payment_reference: paymentReference,
        special_instructions: special_instructions?.trim() || null,
        order_notes: order_notes?.trim() || null,
        fulfillment_method: isReservation ? 'reservation' : isStorePickup ? 'store_pickup' : 'delivery',
        ...(isReservation
          ? {
              reservation_status: 'reserved',
              reserved_until: new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString(),
            }
          : {}),
        metadata: {
          voucher_code: voucherRow ? voucherRow.code : null,
          voucher_shipping_discount: voucherShippingDiscount,
          source: 'pwa',
          fulfillment_method: isReservation ? 'reservation' : isStorePickup ? 'store_pickup' : 'delivery',
          /** DB webhook skips duplicate confirmation when this is set */
          order_confirmation_handler: 'netlify_create_order',
          ...(influencerMeta ? { influencer: influencerMeta } : {}),
          ...(pointsApplied > 0
            ? {
                rewards: {
                  points: pointsApplied,
                  naira_value: pointsNaira,
                  points_to_ngn: pointsQuote.points_to_ngn,
                  config_version_id: pointsQuote.config_version_id,
                },
              }
            : {}),
        },
      })
      .select('id, order_number')
      .single();

    if (orderErr) return jsonResponse(500, { error: 'Failed to create order', detail: orderErr.message });
    const orderId = order.id;
    const orderNumber = order.order_number;

    // Hold the points for this order (debited only once payment is confirmed).
    // If another checkout took them in the meantime, abandon this order instead
    // of charging the customer the points-reduced price.
    let voucherClaimed = false;
    let subOrdersCreated = false;
    const releaseHold = async (reason) => {
      if (pointsApplied > 0) {
        try {
          await adminClient.rpc('rewards_release_reservation', { p_order_id: orderId, p_reason: reason });
        } catch { /* the expiry sweep will release it */ }
      }
    };
    // All-or-nothing: if anything fails before the sub-orders exist, give back
    // the points hold and the voucher use and delete the order (its items and
    // sub-orders cascade), so the customer never sees a half-created order.
    const abandonOrder = async (reason) => {
      if (subOrdersCreated) return;
      await releaseHold(reason);
      if (voucherClaimed && voucherRow) {
        try {
          await adminClient.rpc('release_voucher_use', { p_code: voucherRow.code });
        } catch { /* best effort */ }
      }
      try {
        await adminClient.from('orders').delete().eq('id', orderId);
      } catch { /* the abandoned-order sweep cancels it */ }
    };
    abandonPending = abandonOrder;
    if (pointsApplied > 0) {
      const { error: holdErr } = await adminClient.rpc('rewards_reserve', {
        p_user: authedCustomerId,
        p_order_id: orderId,
        p_points: pointsApplied,
        p_eligible: eligibleMerch,
      });
      if (holdErr) {
        await adminClient.from('orders').update({ overall_status: 'cancelled' }).eq('id', orderId);
        return jsonResponse(409, {
          error: 'Your available JulinePoints changed. Please review your order and try again.',
          code: 'points_changed',
        });
      }
    }

    // Take the voucher use atomically. The earlier check is only a fast pre-check:
    // two checkouts can both pass it, but only one can win this single update.
    if (voucherRow) {
      const { data: claimed, error: claimErr } = await adminClient.rpc('claim_voucher_use', {
        p_voucher_id: voucherRow.id,
      });
      if (claimErr || claimed !== true) {
        await abandonOrder('voucher_unavailable');
        return jsonResponse(400, {
          error: claimErr ? 'Could not apply the voucher. Please try again.' : 'Voucher has reached its usage limit',
        });
      }
      voucherClaimed = true;
    }

    // Audit: record storefront order placement server-side (service role).
    // Authoritative — captures EVERY order including guest checkouts and
    // Google/NextAuth customers that never hold a Supabase session client-side.
    // Fire-and-forget so it never blocks or fails the order response.
    const orderIp = event.headers?.['x-forwarded-for']?.split(',')[0]?.trim()
      || event.headers?.['client-ip']
      || null;
    const orderUa = event.headers?.['user-agent'] || null;
    adminClient
      .from('activity_logs')
      .insert({
        user_id: null,
        actor_email: customer_email.trim().toLowerCase(),
        action: 'ORDER_PLACED',
        resource_type: 'orders',
        resource_id: orderId,
        ip_address: orderIp,
        user_agent: orderUa,
        details: {
          order_number: orderNumber,
          total_amount: totalAmount,
          item_count: resolvedItems.length,
          items: resolvedItems.map(i => ({ name: i.product_name, qty: i.quantity, price: i.unit_price })),
          delivery_city: delivery_city?.trim() || null,
          delivery_state: delivery_state?.trim() || null,
          voucher_code: voucherRow?.code || null,
          customer_name: customer_name.trim(),
          customer_phone: customer_phone?.trim() || null,
        },
        source: 'storefront',
      })
      .then(({ error }) => {
        if (error) console.error('[create-order] activity log failed:', error.message);
      });

    // ── Insert order items ─────────────────────────────────────────────────
    const { data: insertedItems, error: itemsErr } = await adminClient
      .from('order_items')
      .insert(
        resolvedItems.map((i) => ({
          order_id: orderId,
          product_id: i.product_id,
          product_name: i.product_name,
          product_sku: i.product_sku,
          variation_id: i.variation_id,
          variation_details: i.variation_details,
          vendor_id: i.vendor_id,
          hub_id: i.hub_id,
          unit_price: i.unit_price,
          cost_price: i.cost_price,
          quantity: i.quantity,
          subtotal: i.subtotal,
          warranty_type: i.warranty_type || null,
          warranty_months: i.warranty_months || null,
        }))
      )
      .select('id, product_id, variation_id');
    if (itemsErr) {
      await abandonOrder('order_items_failed');
      return jsonResponse(500, { error: 'Failed to save order items', detail: itemsErr.message });
    }

    const customSpecs = [];
    for (let idx = 0; idx < resolvedItems.length; idx++) {
      const ri = resolvedItems[idx];
      const inserted = insertedItems?.[idx];
      if (ri._customisation && inserted?.id) {
        customSpecs.push({
          order_id: orderId,
          order_item_id: inserted.id,
          schema_id: ri._customisation.schema_id,
          field_values: ri._customisation.field_values,
          price_adjustment: ri._customisation.price_adjustment,
          status: 'submitted',
        });
      }
    }
    if (customSpecs.length > 0) {
      const { error: specErr } = await adminClient.from('custom_order_specs').insert(customSpecs);
      if (specErr) {
        console.error('[create-order] custom_order_specs insert failed:', specErr.message);
      }
    }

    // ── Group into sub-orders by vendor ────────────────────────────────────
    const vendorGroups = new Map();
    for (const item of resolvedItems) {
      const key = item._vendorId || 'unassigned';
      if (!vendorGroups.has(key)) {
        vendorGroups.set(key, {
          vendor_id: item._vendorId,
          hub_id: item._hubId,
          items: [],
          subtotal: 0,
        });
      }
      const group = vendorGroups.get(key);
      group.subtotal += item.subtotal;
      group.items.push({
        productId: item.product_id,
        variationId: item.variation_id,
        name: item._name,
        sku: item._sku,
        price: item.unit_price,
        quantity: item.quantity,
        total: item.subtotal,
        vendorId: item._vendorId,
        hubId: item._hubId,
        variationAttributes: item._variationAttributes,
        ...(item.globalSourcing && { globalSourcing: item.globalSourcing }),
      });
    }

    // ── Resolve courier per hub ────────────────────────────────────────────
    // Prefer a Fez courier (code='fez') so the dispatch UI is available;
    // fall back to the highest-priority primary courier for the hub.
    const hubIds = [...new Set(
      Array.from(vendorGroups.values()).map((g) => g.hub_id).filter(Boolean)
    )];
    const vendorIds = [...new Set(
      Array.from(vendorGroups.values()).map((g) => g.vendor_id).filter(Boolean)
    )];

    const hubCourierMap = {};
    const hubCityMap = {};
    const vendorCityMap = {};

    if (hubIds.length > 0) {
      const [{ data: hcRows }, { data: hubRows }] = await Promise.all([
        adminClient
          .from('hub_couriers')
          .select('hub_id, courier_id, priority, couriers!inner(code)')
          .in('hub_id', hubIds)
          .eq('is_primary', true)
          .order('hub_id')
          .order('priority', { ascending: false }),
        adminClient
          .from('hubs')
          .select('id, city')
          .in('id', hubIds),
      ]);

      for (const row of (hcRows || [])) {
        const hubId = row.hub_id;
        const isFez = row.couriers?.code?.toLowerCase() === 'fez';
        if (!hubCourierMap[hubId]) {
          hubCourierMap[hubId] = { courierId: row.courier_id, hasFez: isFez };
        } else if (isFez && !hubCourierMap[hubId].hasFez) {
          hubCourierMap[hubId] = { courierId: row.courier_id, hasFez: true };
        }
      }

      for (const h of (hubRows || [])) {
        hubCityMap[h.id] = (h.city || '').trim().toLowerCase();
      }
    }

    const vendorLocationMap = {};
    if (vendorIds.length > 0) {
      const { data: vendorRows } = await adminClient
        .from('vendors')
        .select('id, city, approved_location_id')
        .in('id', vendorIds);
      for (const v of (vendorRows || [])) {
        vendorCityMap[v.id] = (v.city || '').trim().toLowerCase();
        vendorLocationMap[v.id] = v.approved_location_id || null;
      }
    }

    const custCity = (delivery_city || '').trim().toLowerCase();

    // Resolve the customer's town through the same admin-curated
    // approved_vendor_locations table vendors are already tied to (their
    // hub_id was set from this table at approval — see vendor-approve.js).
    // That reconciles vendor, hub, and customer through one canonical
    // location mapping instead of three independent city strings, and
    // means an LGA the customer picks (or types where a city was expected,
    // e.g. "Effurun" for Warri) resolves correctly as long as it's listed
    // under that hub's location row on the Vendor Locations admin page.
    const approvedLocations = await loadApprovedLocations(adminClient);
    const custLocation = resolveApprovedLocation(approvedLocations, delivery_city, delivery_lga);
    const custHubId = custLocation?.hub_id || null;
    const custSupportsLocal = Boolean(custLocation?.supports_local_delivery);

    const subOrderRows = Array.from(vendorGroups.values()).map((g) => {
      const sourcedItems = g.items.filter(
        (line) => line.globalSourcing?.fulfillmentMode === 'cj_hub'
      );
      const sourceSeed = sourcedItems[0]?.globalSourcing || null;

      // Local rider requires vendor and customer to resolve to the same
      // town — it does NOT require a JLO hub to exist there. A town with no
      // hub_id at all can still qualify once it has rider coverage
      // (approved_vendor_locations.supports_local_delivery), which is what
      // lets local rider expand into towns outside the hub network.
      //
      // Two structural match strategies, since either side's hub_id can be
      // missing/diverge from the location row (e.g. a product's own hub_id
      // vs the vendor's):
      //  - hubMatch: customer's resolved hub_id equals the item's dispatch hub
      //  - sameLocationMatch: vendor and customer resolve to the exact same
      //    approved_vendor_locations row, hub or no hub
      // Falls back to a plain city-string match for locations not yet
      // curated there so we don't regress eligibility that already worked.
      const hubMatch = custSupportsLocal && custHubId && custHubId === g.hub_id;
      const sameLocationMatch =
        custSupportsLocal &&
        custLocation?.id &&
        vendorLocationMap[g.vendor_id] &&
        custLocation.id === vendorLocationMap[g.vendor_id];
      const hubCity = hubCityMap[g.hub_id] || '';
      const vendorCity = vendorCityMap[g.vendor_id] || '';
      const legacyMatch =
        hubCity && custCity && vendorCity && hubCity === custCity && vendorCity === custCity;
      const isLocalEligible = hubMatch || sameLocationMatch || legacyMatch;
      const eligible_lanes = isLocalEligible ? ['local_rider', 'fez'] : ['fez'];
      const selected_lane = isLocalEligible ? 'local_rider' : 'fez';

      const baseMetadata = {
        source: 'pwa',
        order_confirmation_handler: 'netlify_create_order',
        eligible_lanes,
        selected_lane,
      };

      const metadata = sourceSeed
        ? mergeGlobalSourcingMetadata(baseMetadata, {
            fulfillment_mode: sourceSeed.fulfillmentMode || 'cj_hub',
            global_sourcing: {
              provider: sourceSeed.provider || 'cj',
              cj_order_id: null,
              receiving_hub_id: sourceSeed.receivingHubId || g.hub_id,
              inbound_status: 'awaiting_supplier_fulfillment',
              supplier_order_mode: 'automatic',
              supplier_order_status: 'awaiting_supplier_order',
              inbound_tracking_number: null,
              items: sourcedItems.map((line) => ({
                product_id: line.productId,
                variation_id: line.variationId,
                cj_pid: line.globalSourcing?.cjPid || null,
                cj_vid: line.globalSourcing?.cjVid || null,
                quantity: line.quantity || 1,
                name: line.name || null,
                sku: line.sku || null,
                variation_attributes: Array.isArray(line.variationAttributes)
                  ? line.variationAttributes
                  : null,
              })),
            },
          })
        : baseMetadata;

      return {
        main_order_id: orderId,
        vendor_id: g.vendor_id,
        hub_id: g.hub_id,
        courier_id: hubCourierMap[g.hub_id]?.courierId || null,
        tracking_number: jloTrackingPlaceholder(),
        items: g.items,
        subtotal: g.subtotal,
        allocated_shipping_fee: vendorGroups.size === 1 ? shippingFee : 0,
        status: 'pending',
        metadata,
      };
    });

    const { data: insertedSubOrders, error: subErr } = await adminClient
      .from('sub_orders')
      .insert(subOrderRows)
      .select();
    if (subErr) {
      await abandonOrder('sub_orders_failed');
      return jsonResponse(500, { error: 'Failed to create sub-orders', detail: subErr.message });
    }

    const subOrders = insertedSubOrders || [];
    subOrdersCreated = true;

    if (subOrders.length > 0) {
      const trackingEvents = subOrders.map((subOrder) => ({
        sub_order_id: subOrder.id,
        status: 'pending',
        description: 'Order received from JulineMart',
        location_name: 'Processing Center',
        event_time: new Date().toISOString(),
      }));
      await adminClient.from('tracking_events').insert(trackingEvents);

      // Use the JLO order number as the reference stored on inbound shipment rows
      const wooOrderRef = String(orderNumber);
      const inboundShipments = subOrders
        .map((subOrder) => {
          const sourcing = subOrder.metadata?.global_sourcing;
          if (subOrder.metadata?.fulfillment_mode !== 'cj_hub' || !sourcing) return null;

          const shipItems = Array.isArray(sourcing.items) ? sourcing.items : [];
          const primaryItem = shipItems[0] || {};

          return {
            woo_order_id: wooOrderRef,
            sub_order_id: subOrder.id,
            vendor_id: subOrder.vendor_id || null,
            hub_id: sourcing.receiving_hub_id || subOrder.hub_id || null,
            provider: sourcing.provider || 'cj',
            cj_order_id: sourcing.cj_order_id || null,
            cj_pid: primaryItem.cj_pid || null,
            cj_vid: primaryItem.cj_vid || null,
            inbound_tracking_number: sourcing.inbound_tracking_number || null,
            inbound_status: sourcing.inbound_status || 'awaiting_supplier_fulfillment',
            supplier_order_mode: sourcing.supplier_order_mode || 'automatic',
            supplier_order_status: sourcing.supplier_order_status || 'awaiting_supplier_order',
            metadata: {
              source: 'pwa_create_order',
              item_count: shipItems.length,
              items: shipItems,
            },
          };
        })
        .filter(Boolean);

      if (inboundShipments.length > 0) {
        try {
          await adminClient.from('cj_inbound_shipments').insert(inboundShipments);
        } catch (inboundError) {
          console.warn('Unable to create CJ inbound shipment placeholders (PWA):', inboundError);
        }
      }

      // CJ supplier orders are placed manually via the Global Sourcing → Inbound Shipments page.

      // Customer, staff, and vendor notifications fire after Paystack confirms payment.
    }

    try {
      await adminClient.from('activity_logs').insert({
        user_id: null,
        actor_email: customer_email.trim().toLowerCase(),
        action: 'ORDER_PLACED',
        resource_type: 'orders',
        resource_id: orderId,
        details: {
          order_number: orderNumber,
          customer_name: customer_name.trim(),
          total_amount: totalAmount,
          item_count: resolvedItems.length,
          sub_order_count: subOrders.length,
        },
        source: 'storefront',
      });
    } catch (activityError) {
      console.warn('Unable to write PWA order activity log:', activityError?.message || activityError);
    }

    return jsonResponse(201, {
      success: true,
      data: {
        order_id: orderId,
        order_number: orderNumber,
        payment_reference: paymentReference,
        subtotal,
        discount_amount: discountAmount,
        points_redeemed: pointsApplied,
        points_discount: pointsNaira,
        shipping_fee: shippingFee,
        influencer_shipping_discount: influencerShippingDiscount,
        voucher_shipping_discount: voucherShippingDiscount,
        total_amount: totalAmount,
        item_count: resolvedItems.length,
      },
    });

  } catch (err) {
    if (abandonPending) await abandonPending('exception');
    return jsonResponse(500, { error: 'Order creation failed', message: err?.message || String(err) });
  }
}
