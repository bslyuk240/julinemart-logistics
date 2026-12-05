import { beforeEach, describe, expect, it, vi } from 'vitest';

const rpc = vi.fn();
const auth = vi.fn();
// Campaign row the participation-policy lookup sees; participant update is a no-op.
let policyRow: Record<string, unknown> | null = { app_participation_mode: 'off', allowed_app_environments: [], treasure_hunt_finalized_at: null };
const chain = (): any => new Proxy({}, {
  get: (_t, k) => (k === 'maybeSingle' ? async () => ({ data: policyRow, error: null }) : k === 'then' ? (r: (v: unknown) => void) => r({ error: null }) : () => chain()),
});

vi.mock('../../netlify/functions/helpers/giveawayHelpers.js', () => ({
  supabase: { rpc: (...args: unknown[]) => rpc(...args), from: () => chain() },
  isConfigured: true,
  buildCorsHeaders: () => ({ 'Content-Type': 'application/json' }),
}));
vi.mock('../../netlify/functions/services/customerAuth.js', () => ({
  authenticateCustomer: (...args: unknown[]) => auth(...args),
}));
vi.mock('../../netlify/functions/services/rate-limit.js', () => ({
  checkRateLimit: async () => ({ limited: false }),
}));

const { mapRpcError, appEnvironmentError, normalizeAppEnv } = await import('../../netlify/functions/services/treasureHunt.js');
const submit = await import('../../netlify/functions/treasure-hunt-submit-answer.js');
const join = await import('../../netlify/functions/treasure-hunt-join.js');
const publicStatus = await import('../../netlify/functions/treasure-hunt-public-status.js');

const CAMPAIGN = '11111111-1111-4111-8111-111111111111';
const PRODUCT = '22222222-2222-4222-8222-222222222222';
const TOKEN_USER = '33333333-3333-4333-8333-333333333333';
const OTHER_USER = '44444444-4444-4444-8444-444444444444';

const post = (body: unknown) => ({ httpMethod: 'POST', headers: { authorization: 'Bearer t' }, body: JSON.stringify(body) });

beforeEach(() => {
  rpc.mockReset();
  auth.mockReset();
  policyRow = { app_participation_mode: 'off', allowed_app_environments: [], treasure_hunt_finalized_at: null };
  auth.mockResolvedValue({ user: { email_confirmed_at: '2026-01-01' }, userId: TOKEN_USER, email: 'a@b.c' });
});

describe('treasure-hunt-submit-answer', () => {
  it('rejects malformed input before touching auth or the DB', async () => {
    for (const body of [{}, { campaign_id: 'x', product_id: PRODUCT, position: 1 }, { campaign_id: CAMPAIGN, product_id: PRODUCT, position: 0 }, { campaign_id: CAMPAIGN, product_id: PRODUCT, position: 1.5 }]) {
      const res = await submit.handler(post(body));
      expect(res.statusCode).toBe(400);
    }
    expect(rpc).not.toHaveBeenCalled();
  });

  it('requires a signed-in, email-verified customer', async () => {
    auth.mockResolvedValueOnce({ error: 'Sign in required' });
    expect((await submit.handler(post({ campaign_id: CAMPAIGN, product_id: PRODUCT, position: 1 }))).statusCode).toBe(401);
    auth.mockResolvedValueOnce({ user: { email_confirmed_at: null }, userId: TOKEN_USER });
    expect((await submit.handler(post({ campaign_id: CAMPAIGN, product_id: PRODUCT, position: 1 }))).statusCode).toBe(403);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('takes the customer from the token, ignoring any id in the body', async () => {
    rpc.mockResolvedValue({ data: { status: 'in_progress' }, error: null });
    await submit.handler(post({ campaign_id: CAMPAIGN, product_id: PRODUCT, position: 1, customer_id: OTHER_USER, p_customer_id: OTHER_USER }));
    expect(rpc).toHaveBeenCalledWith('th_submit_answer', { p_campaign_id: CAMPAIGN, p_customer_id: TOKEN_USER, p_position: 1, p_product_id: PRODUCT });
  });

  it('passes the RPC progress through untouched (no correctness added)', async () => {
    const progress = { status: 'completed', submitted_count: 2, total_clues: 2 };
    rpc.mockResolvedValue({ data: progress, error: null });
    const res = await submit.handler(post({ campaign_id: CAMPAIGN, product_id: PRODUCT, position: 2 }));
    expect(JSON.parse(res.body)).toEqual({ success: true, progress });
  });

  it('maps game-rule errors to customer-safe responses', async () => {
    rpc.mockResolvedValue({ data: null, error: { message: 'wrong_position' } });
    const res = await submit.handler(post({ campaign_id: CAMPAIGN, product_id: PRODUCT, position: 1 }));
    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body).error).toBe('wrong_position');
  });
});

describe('treasure-hunt-join', () => {
  it('only treats an explicit true as marketing opt-in', async () => {
    rpc.mockResolvedValue({ data: {}, error: null });
    await join.handler(post({ campaign_id: CAMPAIGN, marketing_opt_in: 'yes' }));
    expect(rpc.mock.calls[0][1].p_marketing_opt_in).toBe(false);
    await join.handler(post({ campaign_id: CAMPAIGN, marketing_opt_in: true }));
    expect(rpc.mock.calls[1][1].p_marketing_opt_in).toBe(true);
  });
});

describe('treasure-hunt-public-status', () => {
  it('rejects odd slugs and 404s unknown campaigns', async () => {
    expect((await publicStatus.handler({ httpMethod: 'GET', headers: {}, queryStringParameters: { slug: "x'; drop" } })).statusCode).toBe(400);
    rpc.mockResolvedValue({ data: null, error: null });
    expect((await publicStatus.handler({ httpMethod: 'GET', headers: {}, queryStringParameters: { slug: 'xmas-hunt' } })).statusCode).toBe(404);
  });
});

describe('mapRpcError', () => {
  it('hides unknown DB errors behind a generic 500', () => {
    expect(mapRpcError({ message: 'relation "x" does not exist' })).toMatchObject({ statusCode: 500, code: 'server_error' });
    expect(mapRpcError({ message: 'P0001: campaign_not_open' })).toMatchObject({ statusCode: 409, code: 'campaign_not_open' });
  });
});

describe('app-exclusive participation', () => {
  const require = { app_participation_mode: 'require', allowed_app_environments: ['android_native', 'ios_pwa'], treasure_hunt_finalized_at: null };

  it('only blocks require-mode hunts from environments outside the list', () => {
    expect(appEnvironmentError(require, 'android_native')).toBeNull();
    expect(appEnvironmentError(require, 'android_browser')).toMatchObject({ statusCode: 403, code: 'app_environment_required' });
    expect(appEnvironmentError({ ...require, app_participation_mode: 'recommend' }, 'android_browser')).toBeNull();
    expect(appEnvironmentError({ ...require, treasure_hunt_finalized_at: '2026-12-25' }, 'desktop_browser')).toBeNull();
    expect(appEnvironmentError(null, 'desktop_browser')).toBeNull();
  });

  it('treats unknown or forged environment names as unknown', () => {
    expect(normalizeAppEnv('ios_pwa')).toBe('ios_pwa');
    expect(normalizeAppEnv('android_native; drop')).toBe('unknown');
    expect(normalizeAppEnv(undefined)).toBe('unknown');
    expect(appEnvironmentError(require, normalizeAppEnv({}))).not.toBeNull();
  });

  it('enforces the stored policy in join, progress and submit before the game RPCs', async () => {
    policyRow = require;
    const progress = await import('../../netlify/functions/treasure-hunt-progress.js');
    for (const res of [
      await join.handler(post({ campaign_id: CAMPAIGN, app_env: 'android_browser' })),
      await progress.handler(post({ campaign_id: CAMPAIGN, app_env: 'desktop_browser' })),
      await submit.handler(post({ campaign_id: CAMPAIGN, product_id: PRODUCT, position: 1 })),
    ]) {
      expect(res.statusCode).toBe(403);
      expect(JSON.parse(res.body).error).toBe('app_environment_required');
    }
    expect(rpc).not.toHaveBeenCalled();
    rpc.mockResolvedValue({ data: {}, error: null });
    expect((await join.handler(post({ campaign_id: CAMPAIGN, app_env: 'ios_pwa' }))).statusCode).toBe(200);
  });
});
