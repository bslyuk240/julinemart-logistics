// POST { campaign_id } with customer Bearer token. Current clue while the
// hunt runs; after closure the participant's own results, and for the
// winner their account-bound voucher code (so a lost email never blocks
// redemption — PRD §14).

import { checkRateLimit } from './services/rate-limit.js';
import { supabase, buildCorsHeaders, isConfigured } from './helpers/giveawayHelpers.js';
import { isUuid, mapRpcError, parseJson, requireVerifiedCustomer, json, errorResponse, normalizeAppEnv, checkAppEnvironment } from './services/treasureHunt.js';

export async function handler(event) {
  const headers = buildCorsHeaders(event.headers?.origin || event.headers?.Origin || '');
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers, body: '' };
  if (event.httpMethod !== 'POST') return json(405, headers, { success: false, error: 'method_not_allowed' });
  if (!isConfigured) return json(500, headers, { success: false, error: 'not_configured' });

  const { limited, response } = await checkRateLimit(event, { name: 'treasure-hunt-progress', max: 120, window: '5 m', retryAfterSeconds: 60 });
  if (limited) return { ...response, headers: { ...response.headers, ...headers } };

  const body = parseJson(event.body);
  if (!body || !isUuid(body.campaign_id)) return json(400, headers, { success: false, error: 'invalid_request' });

  const who = await requireVerifiedCustomer(event);
  if (who.error) return errorResponse(headers, who.error);

  const appEnv = normalizeAppEnv(body?.app_env);
  const envError = await checkAppEnvironment(supabase, body.campaign_id, appEnv);
  if (envError) return errorResponse(headers, envError);

  const { data, error } = await supabase.rpc('th_get_progress', {
    p_campaign_id: body.campaign_id,
    p_customer_id: who.customerId,
  });
  if (error) {
    const mapped = mapRpcError(error);
    if (mapped.statusCode === 500) console.error('[treasure-hunt-progress]', error.message);
    return errorResponse(headers, mapped);
  }
  return { ...json(200, headers, { success: true, progress: data }), headers: { ...headers, 'Cache-Control': 'no-store' } };
}
