// POST { campaign_id, source?, marketing_opt_in? } with customer Bearer token.
// Joins (or resumes) the hunt and returns progress incl. the current clue.

import { checkRateLimit } from './services/rate-limit.js';
import { supabase, buildCorsHeaders, isConfigured } from './helpers/giveawayHelpers.js';
import { isUuid, mapRpcError, parseJson, requireVerifiedCustomer, json, errorResponse, normalizeAppEnv, checkAppEnvironment } from './services/treasureHunt.js';

export async function handler(event) {
  const headers = buildCorsHeaders(event.headers?.origin || event.headers?.Origin || '');
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers, body: '' };
  if (event.httpMethod !== 'POST') return json(405, headers, { success: false, error: 'method_not_allowed' });
  if (!isConfigured) return json(500, headers, { success: false, error: 'not_configured' });

  // Per-IP and generous: mobile carriers share IPs (PRD §19 — shared IPs must not block real players).
  const { limited, response } = await checkRateLimit(event, { name: 'treasure-hunt-join', max: 30, window: '5 m', retryAfterSeconds: 300 });
  if (limited) return { ...response, headers: { ...response.headers, ...headers } };

  const body = parseJson(event.body);
  if (!body || !isUuid(body.campaign_id)) return json(400, headers, { success: false, error: 'invalid_request' });

  const who = await requireVerifiedCustomer(event);
  if (who.error) return errorResponse(headers, who.error);

  const appEnv = normalizeAppEnv(body?.app_env);
  const envError = await checkAppEnvironment(supabase, body.campaign_id, appEnv);
  if (envError) return errorResponse(headers, envError);

  const source = typeof body.source === 'string' ? body.source.trim().slice(0, 100) || null : null;
  const { data, error } = await supabase.rpc('th_join', {
    p_campaign_id: body.campaign_id,
    p_customer_id: who.customerId,
    p_source: source,
    p_marketing_opt_in: body.marketing_opt_in === true,
  });
  if (error) {
    const mapped = mapRpcError(error);
    if (mapped.statusCode === 500) console.error('[treasure-hunt-join]', error.message);
    return errorResponse(headers, mapped);
  }
  // Reporting only; a failure here must not undo the join.
  const { error: envErr } = await supabase
    .from('treasure_hunt_participants')
    .update({ app_environment: appEnv })
    .eq('campaign_id', body.campaign_id)
    .eq('customer_id', who.customerId)
    .is('app_environment', null);
  if (envErr) console.error('[treasure-hunt-join] app_environment', envErr.message);
  return json(200, headers, { success: true, progress: data });
}
