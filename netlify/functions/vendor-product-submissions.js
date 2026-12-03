/**
 * Vendor portal "Send to pool": a vendor short on time sends basic product info and photos,
 * and a Skola agent writes the listing as a draft for JulineMart staff to review.
 * Routes: see routeSubmissionRequest in services/productSubmissionsCore.js.
 */
import { corsHeaders, preflightResponse } from './services/cors.js';
import { authenticateVendor } from './services/vendorAuth.js';
import { routeSubmissionRequest } from './services/productSubmissionsCore.js';

export async function handler(event) {
  const origin = event.headers?.origin || event.headers?.Origin;
  if (event.httpMethod === 'OPTIONS') return preflightResponse(origin);
  const headers = corsHeaders(origin);

  const { vendor, userId, adminClient, error } = await authenticateVendor(event);
  if (error) return { statusCode: 401, headers, body: JSON.stringify({ success: false, error }) };

  try {
    const { status, body } = await routeSubmissionRequest(adminClient, { type: 'vendor', id: userId, vendorId: vendor.id }, event);
    return { statusCode: status, headers, body: JSON.stringify(body) };
  } catch (err) {
    console.error('[vendor-product-submissions]', err);
    return { statusCode: 500, headers, body: JSON.stringify({ success: false, error: 'Something went wrong. Try again.' }) };
  }
}
