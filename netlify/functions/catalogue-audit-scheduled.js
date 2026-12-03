/**
 * Weekly catalogue audit (Phase 5 of docs/ai-product-management-plan.md).
 * Picks the live products most in need of better content and sends one signed
 * catalogue.audit.due event; Skola routes it to the catalogue agent, which reads each
 * product and suggests changes for a person to approve (products.revision.create).
 * Sends ids only: the agent fetches everything through its JLO tools.
 */
import { createClient } from '@supabase/supabase-js';
import { sendWebhookEvent } from './services/webhookDelivery.js';

const SUPABASE_URL = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '';
const SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.VITE_SUPABASE_SERVICE_ROLE_KEY || '';
const BATCH = Number(process.env.CATALOGUE_AUDIT_BATCH) || 10;

export const handler = async () => {
  if (!SUPABASE_URL || !SERVICE_ROLE_KEY) {
    console.error('[catalogue-audit-scheduled] Missing Supabase credentials');
    return { statusCode: 500 };
  }
  const adminClient = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);
  const { data, error } = await adminClient.rpc('catalogue_quality_report', { p_vendor_id: null, p_limit: BATCH, p_offset: 0 });
  if (error) {
    console.error('[catalogue-audit-scheduled]', error.message);
    return { statusCode: 500 };
  }
  if (!data?.length) {
    console.log('[catalogue-audit-scheduled] nothing to audit');
    return { statusCode: 200 };
  }
  await sendWebhookEvent('catalogue.audit.due', {
    schema_version: 1,
    products: data.map((p) => ({ product_id: p.id, score: p.score, issues: p.issues })),
    remaining: Math.max(0, Number(data[0].total) - data.length),
  });
  console.log(`[catalogue-audit-scheduled] sent ${data.length} products`);
  return { statusCode: 200 };
};
