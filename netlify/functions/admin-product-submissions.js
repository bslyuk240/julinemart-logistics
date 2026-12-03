/**
 * JLO staff side of the product pool: Quick Submit (staff pick the vendor) and the
 * Submissions page (every vendor's submissions, resend to the agent, reject).
 * Routes: see routeSubmissionRequest in services/productSubmissionsCore.js.
 */
import { corsHeaders, preflightResponse } from './services/cors.js';
import { GLOBAL_SOURCING_ALLOWED_ROLES, requireAdmin } from './services/global-sourcing-utils.js';
import { routeSubmissionRequest } from './services/productSubmissionsCore.js';

export async function handler(event) {
  const origin = event.headers?.origin || event.headers?.Origin;
  if (event.httpMethod === 'OPTIONS') return preflightResponse(origin);
  const headers = corsHeaders(origin);

  const auth = await requireAdmin(event, GLOBAL_SOURCING_ALLOWED_ROLES);
  if (auth.errorResponse) return { ...auth.errorResponse, headers };

  try {
    const actor = { type: 'staff', id: auth.authUser.id, email: auth.profile.email };
    const { status, body } = await routeSubmissionRequest(auth.adminClient, actor, event);
    return { statusCode: status, headers, body: JSON.stringify(body) };
  } catch (err) {
    console.error('[admin-product-submissions]', err);
    return { statusCode: 500, headers, body: JSON.stringify({ success: false, error: 'Something went wrong. Try again.' }) };
  }
}
