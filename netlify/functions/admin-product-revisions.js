/**
 * Staff side of agent-suggested product changes (dashboard "Suggested Changes").
 * GET  ?status=pending|approved|rejected|conflicted|all [&product_id=]  list
 * GET  ?id=<revision>   one suggestion with the live product and category/tag names
 * POST { action: 'approve', id, fields?: string[] } | { action: 'reject', id, note? }
 */
import { corsHeaders, preflightResponse } from './services/cors.js';
import { GLOBAL_SOURCING_ALLOWED_ROLES, requireAdmin } from './services/global-sourcing-utils.js';
import { staffListRevisions, staffReviewRevision } from './services/productRevisions.js';

export async function handler(event) {
  const origin = event.headers?.origin || event.headers?.Origin;
  if (event.httpMethod === 'OPTIONS') return preflightResponse(origin);
  const headers = corsHeaders(origin);

  const auth = await requireAdmin(event, GLOBAL_SOURCING_ALLOWED_ROLES);
  if (auth.errorResponse) return { ...auth.errorResponse, headers };

  try {
    let result;
    if (event.httpMethod === 'GET') {
      result = await staffListRevisions(auth.adminClient, event.queryStringParameters || {});
    } else if (event.httpMethod === 'POST') {
      const actor = { id: auth.authUser.id, email: auth.profile.email };
      result = await staffReviewRevision(auth.adminClient, actor, JSON.parse(event.body || '{}'));
    } else {
      result = { status: 405, body: { error: 'Method not allowed' } };
    }
    return { statusCode: result.status, headers, body: JSON.stringify(result.body) };
  } catch (err) {
    console.error('[admin-product-revisions]', err);
    return { statusCode: 500, headers, body: JSON.stringify({ error: 'Something went wrong. Try again.' }) };
  }
}
