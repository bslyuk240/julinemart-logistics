// Every 5 minutes: close treasure hunts whose end time has passed, then send
// (or retry) winner emails. th_finalize is idempotent and mints the winner
// voucher at most once, so a retry here can repeat an email but never a
// voucher (PRD §12, §14).

import { supabase, isConfigured } from './helpers/giveawayHelpers.js';
import { sendTransactionalEmail } from './services/emailNotifications.js';

const MAX_EMAIL_ATTEMPTS = 5;
const TEMPLATE_NAME = 'Treasure Hunt Winner';
const PWA_BASE_URL = (process.env.PWA_BASE_URL || 'https://julinemart.com').replace(/\/$/, '');

export async function finalizeDueCampaigns() {
  const { data: due, error } = await supabase
    .from('campaigns')
    .select('id, slug')
    .eq('campaign_kind', 'treasure_hunt')
    .in('status', ['active', 'paused'])
    .is('treasure_hunt_finalized_at', null)
    .lt('end_date', new Date().toISOString());
  if (error) throw new Error(`load due campaigns: ${error.message}`);

  const results = [];
  for (const c of due || []) {
    const { data, error: rpcError } = await supabase.rpc('th_finalize', { p_campaign_id: c.id });
    results.push({ slug: c.slug, ok: !rpcError, result: data, error: rpcError?.message });
    if (rpcError) console.error(`[treasure-hunt-finalize] ${c.slug}:`, rpcError.message);
  }
  return results;
}

export async function sendPendingWinnerEmails() {
  const { data: pending, error } = await supabase
    .from('treasure_hunt_participants')
    .select('id, notification_attempts, customer_id, prize_voucher_id, campaign_id')
    .eq('winner_status', 'confirmed')
    .in('notification_status', ['pending', 'failed'])
    .lt('notification_attempts', MAX_EMAIL_ATTEMPTS);
  if (error) throw new Error(`load pending emails: ${error.message}`);

  const results = [];
  for (const p of pending || []) {
    // Claim by bumping attempts with a compare-and-set, so overlapping runs don't both send.
    const { data: claimed } = await supabase
      .from('treasure_hunt_participants')
      .update({ notification_attempts: p.notification_attempts + 1 })
      .eq('id', p.id)
      .eq('notification_attempts', p.notification_attempts)
      .in('notification_status', ['pending', 'failed'])
      .select('id');
    if (!claimed?.length) continue;

    const [{ data: customer }, { data: voucher }, { data: campaign }] = await Promise.all([
      supabase.from('customers').select('email, first_name').eq('id', p.customer_id).maybeSingle(),
      supabase.from('campaign_vouchers').select('code, valid_until, owner_customer_id').eq('id', p.prize_voucher_id).maybeSingle(),
      supabase.from('campaigns').select('slug, public_title, grand_prize_description').eq('id', p.campaign_id).maybeSingle(),
    ]);

    let outcome;
    if (!customer?.email || !voucher?.code || voucher.owner_customer_id !== p.customer_id || !campaign) {
      outcome = { sent: false, reason: 'missing_customer_voucher_or_campaign' };
    } else {
      outcome = await sendTransactionalEmail({
        templateName: TEMPLATE_NAME,
        to: customer.email, // verified account email — never a client-supplied address
        source: 'treasure_hunt',
        data: {
          winnerName: customer.first_name?.trim() || 'there',
          campaignTitle: campaign.public_title,
          prizeDescription: campaign.grand_prize_description || 'your prize',
          voucherCode: voucher.code,
          validUntil: voucher.valid_until ? new Date(voucher.valid_until).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }) : '',
          resultsUrl: `${PWA_BASE_URL}/campaigns/${campaign.slug}`,
        },
      });
    }

    await supabase
      .from('treasure_hunt_participants')
      .update({
        notification_status: outcome.sent ? 'sent' : 'failed',
        notification_error: outcome.sent ? null : String(outcome.reason || 'unknown').slice(0, 500),
      })
      .eq('id', p.id);
    results.push({ participant: p.id, sent: outcome.sent, reason: outcome.reason });
  }
  return results;
}

export async function handler() {
  if (!isConfigured) return { statusCode: 500, body: 'not configured' };
  try {
    const finalized = await finalizeDueCampaigns();
    const emails = await sendPendingWinnerEmails();
    if (finalized.length || emails.length) console.log('[treasure-hunt-finalize]', JSON.stringify({ finalized, emails }));
    return { statusCode: 200, body: JSON.stringify({ finalized: finalized.length, emails: emails.length }) };
  } catch (err) {
    console.error('[treasure-hunt-finalize] failed:', err.message);
    return { statusCode: 500, body: err.message };
  }
}
