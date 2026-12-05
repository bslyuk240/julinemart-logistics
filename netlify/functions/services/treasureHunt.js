// Shared plumbing for the treasure-hunt-* functions. All game rules (order,
// one answer per clue, correctness, winner lock, closure) live in the th_*
// Postgres RPCs (migration 20261205163744_treasure_hunt_engine.sql); these
// functions only authenticate, validate input shape and map errors.

import { authenticateCustomer } from './customerAuth.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value) {
  return typeof value === 'string' && UUID_RE.test(value);
}

// RPC exception text → HTTP status + customer-safe message.
const RPC_ERRORS = {
  campaign_not_found: [404, 'This treasure hunt does not exist.'],
  campaign_not_open: [409, 'This treasure hunt is not open right now.'],
  campaign_not_ready: [409, 'This treasure hunt is not ready yet.'],
  customer_not_found: [409, 'Your customer profile is still being set up. Please try again in a moment.'],
  not_joined: [409, 'Join the treasure hunt first.'],
  already_completed: [409, 'You have already completed this treasure hunt.'],
  wrong_position: [409, 'That clue has already been answered. Refresh to see your current clue.'],
  invalid_product: [400, 'That product cannot be submitted.'],
};

export function mapRpcError(error) {
  const key = Object.keys(RPC_ERRORS).find((k) => (error?.message || '').includes(k));
  if (!key) return { statusCode: 500, code: 'server_error', message: 'Something went wrong. Please try again.' };
  const [statusCode, message] = RPC_ERRORS[key];
  return { statusCode, code: key, message };
}

export function parseJson(body) {
  try {
    const parsed = body ? JSON.parse(body) : {};
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Customer identity always comes from the JWT, never the request body.
 * Participation needs a verified email (PRD §7).
 */
export async function requireVerifiedCustomer(event) {
  const auth = await authenticateCustomer(event);
  if (auth.error) return { error: { statusCode: 401, code: 'unauthenticated', message: 'Please sign in to take part.' } };
  if (!auth.user.email_confirmed_at) {
    return { error: { statusCode: 403, code: 'email_unverified', message: 'Please verify your email address to take part.' } };
  }
  return { customerId: auth.userId, email: auth.email };
}

export function json(statusCode, headers, body) {
  return { statusCode, headers, body: JSON.stringify(body) };
}

export function errorResponse(headers, err) {
  return json(err.statusCode, headers, { success: false, error: err.code, message: err.message });
}

// ── App-exclusive participation ──────────────────────────────────────────
// The client reports where it runs (PWA platform.ts getAppEnvironment). That
// is a best-effort signal, not proof of installation: display mode and user
// agents can be faked. The policy itself is always read from the database.
const KNOWN_ENVS = new Set([
  'android_native', 'ios_native', 'android_pwa', 'ios_pwa', 'desktop_pwa',
  'android_browser', 'ios_browser', 'desktop_browser', 'in_app_browser',
]);

export function normalizeAppEnv(value) {
  return typeof value === 'string' && KNOWN_ENVS.has(value) ? value : 'unknown';
}

/** Pure policy check: null when allowed, else the error to return. */
export function appEnvironmentError(policy, env) {
  if (!policy || policy.app_participation_mode !== 'require' || policy.treasure_hunt_finalized_at) return null;
  if ((policy.allowed_app_environments || []).includes(env)) return null;
  return {
    statusCode: 403,
    code: 'app_environment_required',
    message: 'This treasure hunt is played in the JulineMart app. Open it in the app to continue.',
  };
}

export async function checkAppEnvironment(client, campaignId, env) {
  const { data, error } = await client
    .from('campaigns')
    .select('app_participation_mode, allowed_app_environments, treasure_hunt_finalized_at')
    .eq('id', campaignId)
    .maybeSingle();
  if (error) {
    console.error('[treasure-hunt] policy lookup', error.message);
    return { statusCode: 500, code: 'server_error', message: 'Something went wrong. Please try again.' };
  }
  return appEnvironmentError(data, env); // missing campaign: the RPC reports campaign_not_found
}
