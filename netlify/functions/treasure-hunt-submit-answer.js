// POST { campaign_id, position, product_id } with customer Bearer token.
// Final answer for the current clue. The response never reveals whether the
// answer was right or whether the player won (PRD §9.4): it is the same
// progress shape for everyone — next clue, or completed.
//
// Bulk guessing is impossible by construction: th_submit_answer accepts one
// answer per clue, strictly in order, so a rate limit here only guards load.

import { checkRateLimit } from './services/rate-limit.js';
import { supabase, buildCorsHeaders, isConfigured } from './helpers/giveawayHelpers.js';
import { isUuid, mapRpcError, parseJson, requireVerifiedCustomer, json, errorResponse, normalizeAppEnv, checkAppEnvironment } from './services/treasureHunt.js';

export function parseSubmitBody(body) {
  if (!body) return null;
  const position = Number(body.position);
  if (!isUuid(body.campaign_id) || !isUuid(body.product_id) || !Number.isInteger(position) || position < 1 || position > 1000) {
    return null;
  }
  return { campaignId: body.campaign_id, productId: body.product_id, position };
}

export async function handler(event) {
  const headers = buildCorsHeaders(event.headers?.origin || event.headers?.Origin || '');
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers, body: '' };
  if (event.httpMethod !== 'POST') return json(405, headers, { success: false, error: 'method_not_allowed' });
  if (!isConfigured) return json(500, headers, { success: false, error: 'not_configured' });

  const { limited, response } = await checkRateLimit(event, { name: 'treasure-hunt-submit', max: 60, window: '5 m', retryAfterSeconds: 120 });
  if (limited) return { ...response, headers: { ...response.headers, ...headers } };

  const rawBody = parseJson(event.body);
  const input = parseSubmitBody(rawBody);
  if (!input) return json(400, headers, { success: false, error: 'invalid_request' });

  const who = await requireVerifiedCustomer(event);
  if (who.error) return errorResponse(headers, who.error);

  const appEnv = normalizeAppEnv(rawBody?.app_env);
  const envError = await checkAppEnvironment(supabase, input.campaignId, appEnv);
  if (envError) return errorResponse(headers, envError);

  const { data, error } = await supabase.rpc('th_submit_answer', {
    p_campaign_id: input.campaignId,
    p_customer_id: who.customerId,
    p_position: input.position,
    p_product_id: input.productId,
  });
  if (error) {
    const mapped = mapRpcError(error);
    if (mapped.statusCode === 500) console.error('[treasure-hunt-submit-answer]', error.message);
    return errorResponse(headers, mapped);
  }
  return json(200, headers, { success: true, progress: data });
}
