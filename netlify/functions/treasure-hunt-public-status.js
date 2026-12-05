// GET ?slug=... — no login. Counts, prize-secured flag and (after closure)
// the public result. th_public_status returns only public-safe fields.

import { supabase, buildCorsHeaders, isConfigured } from './helpers/giveawayHelpers.js';
import { json } from './services/treasureHunt.js';

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,119}$/;

export async function handler(event) {
  const headers = {
    ...buildCorsHeaders(event.headers?.origin || event.headers?.Origin || ''),
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
  };
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers, body: '' };
  if (event.httpMethod !== 'GET') return json(405, headers, { success: false, error: 'method_not_allowed' });
  if (!isConfigured) return json(500, headers, { success: false, error: 'not_configured' });

  const slug = (event.queryStringParameters?.slug || '').trim().toLowerCase();
  if (!SLUG_RE.test(slug)) return json(400, headers, { success: false, error: 'invalid_request' });

  const { data, error } = await supabase.rpc('th_public_status', { p_slug: slug });
  if (error) {
    console.error('[treasure-hunt-public-status]', error.message);
    return json(500, headers, { success: false, error: 'server_error' });
  }
  if (!data) return json(404, headers, { success: false, error: 'campaign_not_found' });

  return {
    statusCode: 200,
    headers: { ...headers, 'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=30' },
    body: JSON.stringify({ success: true, status: data }),
  };
}
