// Live-DB concurrency check for the treasure hunt winner lock (PRD §11.2).
// Creates clearly-marked test rows (th-concurrency-*), has N customers finish
// with all-correct answers at the same moment, asserts exactly one
// provisional winner, then deletes everything it created.
//
// Run: node --env-file=.env tests/integration/treasureHunt.concurrency.mjs
import { createClient } from '@supabase/supabase-js';
import assert from 'node:assert/strict';

const N = Number(process.env.TH_CONCURRENCY || 20);
const url = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) throw new Error('SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY missing');
// Each simulated player gets its own client, i.e. its own HTTP request / DB transaction.
const client = () => createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
const db = client();
const tag = `th-concurrency-${Date.now()}`;
const userIds = [];
let campaignId;

async function cleanup() {
  if (campaignId) await db.from('campaigns').delete().eq('id', campaignId); // cascades treasures/participants/submissions
  for (const id of userIds) await db.auth.admin.deleteUser(id); // cascades customers + prefs
  await db.from('activity_logs').delete().like('actor_email', `${tag}%`);
}

try {
  const { data: products, error: pErr } = await db.from('products').select('id').eq('status', 'published').limit(2);
  if (pErr || products.length < 2) throw new Error(`need 2 published products: ${pErr?.message}`);

  for (let i = 0; i < N; i++) {
    const email = `${tag}-${i}@example.test`;
    const { data, error } = await db.auth.admin.createUser({ email, email_confirm: true, password: crypto.randomUUID() });
    if (error) throw new Error(`createUser: ${error.message}`);
    userIds.push(data.user.id);
    await db.from('customers').upsert({ id: data.user.id, email, first_name: 'Test' }, { onConflict: 'id' });
  }

  const start = new Date(Date.now() + 60_000).toISOString();
  const { data: camp, error: cErr } = await db.from('campaigns').insert({
    slug: tag, internal_name: `TEST ${tag}`, public_title: 'TEST concurrency hunt', status: 'draft',
    start_date: start, end_date: new Date(Date.now() + 3_600_000).toISOString(),
    target_type: 'general', campaign_kind: 'treasure_hunt',
  }).select('id').single();
  if (cErr) throw new Error(`campaign: ${cErr.message}`);
  campaignId = camp.id;

  const { error: tErr } = await db.from('campaign_treasures').insert([
    { campaign_id: campaignId, product_id: products[0].id, clue_text: 'one', sequence_position: 1 },
    { campaign_id: campaignId, product_id: products[1].id, clue_text: 'two', sequence_position: 2 },
  ]);
  if (tErr) throw new Error(`treasures: ${tErr.message}`);
  await db.from('campaigns').update({ status: 'active', start_date: new Date(Date.now() - 1000).toISOString() }).eq('id', campaignId);

  // Everyone joins and answers clue 1, then all submit the final clue simultaneously.
  for (const uid of userIds) {
    const j = await db.rpc('th_join', { p_campaign_id: campaignId, p_customer_id: uid, p_source: 'test', p_marketing_opt_in: false });
    if (j.error) throw new Error(`join: ${j.error.message}`);
    const s = await db.rpc('th_submit_answer', { p_campaign_id: campaignId, p_customer_id: uid, p_position: 1, p_product_id: products[0].id });
    if (s.error) throw new Error(`clue1: ${s.error.message}`);
  }
  const finals = await Promise.all(userIds.map((uid) =>
    client().rpc('th_submit_answer', { p_campaign_id: campaignId, p_customer_id: uid, p_position: 2, p_product_id: products[1].id })));
  finals.forEach((r) => assert.equal(r.error, null, r.error?.message));

  // Replays of the final answer, in parallel, must all be rejected.
  const replays = await Promise.all(userIds.slice(0, 5).map((uid) =>
    client().rpc('th_submit_answer', { p_campaign_id: campaignId, p_customer_id: uid, p_position: 2, p_product_id: products[1].id })));
  replays.forEach((r) => assert.match(r.error?.message || '', /already_completed/));

  const { data: rows } = await db.from('treasure_hunt_participants')
    .select('customer_id, status, correct_count, winner_status, completion_seq').eq('campaign_id', campaignId);
  const winners = rows.filter((r) => r.winner_status !== 'none');
  assert.equal(rows.length, N);
  assert.ok(rows.every((r) => r.status === 'completed' && r.correct_count === 2), 'all completed all-correct');
  assert.equal(winners.length, 1, `expected exactly 1 winner, got ${winners.length}`);
  // The winner is the earliest finisher by server order.
  const earliest = rows.reduce((a, b) => (Number(a.completion_seq) < Number(b.completion_seq) ? a : b));
  assert.equal(winners[0].customer_id, earliest.customer_id, 'winner is the first server-ordered finisher');

  // Identical responses for winner and non-winners (no leak).
  const shapes = new Set(finals.map((r) => JSON.stringify(Object.keys(r.data).sort())));
  assert.equal(shapes.size, 1, 'all final responses share one shape');
  assert.ok(finals.every((r) => !('is_winner' in r.data) && !('voucher_code' in r.data)));

  console.log(`PASS: ${N} simultaneous all-correct finishers -> exactly 1 winner (the earliest, seq ${earliest.completion_seq}); 5 parallel replays rejected; responses identical.`);
} catch (err) {
  console.error('FAIL:', err.message);
  process.exitCode = 1;
} finally {
  await cleanup();
  const { count } = await db.from('campaigns').select('id', { count: 'exact', head: true }).like('slug', 'th-concurrency-%');
  console.log(`cleanup: ${count ?? '?'} test campaigns left`);
}
