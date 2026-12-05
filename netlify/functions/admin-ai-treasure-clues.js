// Staff-only AI helper for the Treasure Hunts page. Two modes:
//
// mode "clues" (default): POST { products: [{ product_id, current_clue? }], hunt_title?,
//   community_name?, difficulty?, context? } -> clue options, a category hint and
//   an optional instruction per answer product. Product facts are read here from
//   the catalogue (never trusted from the browser), along with look-alike
//   products from the same categories so each clue can single out one product.
//
// mode "copy": POST { hunt_title?, community_name?, start_date?, end_date?, clue_count?,
//   prize_voucher_id?, prize_valid_days?, current?: {...}, context? } -> public page
//   text (title, rules, banner, prize description). Never sees the answer
//   products: this text is public.

import { requireAdmin, adminClient, jsonResponse, parseJsonBody, headers } from './services/global-sourcing-utils.js';

const ANTHROPIC_API_URL = 'https://api.anthropic.com/v1/messages';
const ANTHROPIC_MODEL = 'claude-sonnet-5-5';
const MAX_PRODUCTS = 10;
const DIFFICULTIES = new Set(['easy', 'medium', 'hard']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const SYSTEM_PROMPT = `You write clues for a JulineMart community treasure hunt. Players browse the JulineMart online store (a Nigerian marketplace) and must find the ONE product each clue describes, then submit it. They get one answer per clue and no feedback.

For each product you are given its catalogue name, category and description, plus "look-alikes": other products in the same category in the same store.

Rules for every clue:
- Never use the product's name, brand, model number, or any word that would let a player search straight for it.
- It must fit the answer product and NOT fit any of the look-alikes. Use what sets it apart (what it does, who it is for, a stand-out feature, how it is used).
- 1-2 short sentences, under 35 words (players read them on a phone), playful riddle style, friendly Nigerian tone. Everyday local references are welcome ("when NEPA takes light"), slang is not required.
- Difficulty: easy = fairly direct, medium = needs a moment's thought, hard = a real riddle but still fair and solvable from the store.
- Only state facts given in the description. Do not invent features.

Also give one short category_hint (2-4 words, e.g. "Home & Kitchen") that narrows the search without giving the answer away, and one optional instruction (under 20 words, e.g. "Check the photos: the answer comes in a set.") that helps a stuck player without naming the product. Return "" for instruction if none is useful.

Return ONLY valid JSON, no markdown: {"suggestions":[{"product_id":"","clues":["","",""],"category_hint":"","instruction":""}]}`;

// The real game rules (th_* functions in the treasure hunt migration). Copy must not contradict them.
export const COPY_SYSTEM_PROMPT = `You write the public page text for a JulineMart community treasure hunt (JulineMart is a Nigerian online marketplace).

How the hunt really works (state these accurately, never contradict them, never add rules):
- Players need a JulineMart account with a verified email, and join on the hunt page.
- Clues come one at a time, in order. Each points to one product in the JulineMart store.
- Players submit one answer per clue. An answer cannot be changed.
- Nobody is told during the hunt whether an answer was right.
- The first player to answer every clue correctly wins, by server time.
- The hunt closes at its end time. The winner is shown on the hunt page as first name and last initial.
- The prize is a single-use voucher tied to the winner's own account, valid for the stated number of days.

Write:
- public_title: max 7 words, inviting, can name the community.
- description: the rules for players, 4-7 short lines starting with "- ", plain words, includes the closing time if given.
- hero_headline: max 8 words, exciting.
- hero_subtitle: one sentence under 18 words.
- prize_description: one short sentence describing the prize from the voucher facts given. Do not invent value or products.
- share_message: a WhatsApp post inviting people to join, 2-4 short lines, at most 2 emoji, naming the prize. No link (one is added automatically).
Friendly, direct Nigerian tone. Do not invent facts (dates, prize value, partners) that are not given.

Return ONLY valid JSON, no markdown: {"public_title":"","description":"","hero_headline":"","hero_subtitle":"","prize_description":"","share_message":""}`;

function stripHtml(s) {
  return String(s || '').replace(/<[^>]*>/g, ' ').replace(/&[a-z#0-9]+;/gi, ' ').replace(/\s+/g, ' ').trim();
}

/** The searchable core of a product name: drop bracketed codes and "with …" tails. */
export function coreName(name) {
  return String(name || '')
    .replace(/\(.*?\)/g, ' ')
    .split(/\s+(?:with|for|-|–|\|)\s+/i)[0]
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** Keep only clues that don't contain the product's name; trim and cap. */
export function sanitizeClues(clues, productName) {
  const full = String(productName || '').toLowerCase().trim();
  const core = coreName(productName);
  return (Array.isArray(clues) ? clues : [])
    .map((c) => String(c || '').replace(/\s+/g, ' ').trim().slice(0, 300))
    .filter((c) => {
      if (!c) return false;
      const lc = c.toLowerCase();
      return !(full && lc.includes(full)) && !(core.length >= 4 && lc.includes(core));
    })
    .slice(0, 3);
}

export function buildCluePrompt({ items, huntTitle, communityName, difficulty, context }) {
  const lines = [
    `Hunt: ${huntTitle || '(untitled)'}${communityName ? ` with ${communityName}` : ''}`,
    `Difficulty: ${difficulty}`,
    context ? `Notes from staff: "${context}"` : '',
    '',
    'Products (write 3 clue options for each):',
  ];
  items.forEach((it, i) => {
    lines.push(
      '',
      `${i + 1}. product_id: ${it.id}`,
      `   name: ${it.name}`,
      `   category: ${it.categories.join(', ') || '(none)'}`,
      `   description: ${it.description || '(none)'}`,
      `   look-alikes: ${it.lookAlikes.length ? it.lookAlikes.join('; ') : '(none)'}`,
      it.currentClue ? `   staff's current draft clue (improve on it): ${it.currentClue}` : ''
    );
  });
  return lines.filter((l) => l !== '').join('\n');
}

function parseAiJson(rawText) {
  try {
    return JSON.parse(rawText);
  } catch {
    const match = rawText.match(/\{[\s\S]*\}/);
    if (!match) return null;
    try {
      return JSON.parse(match[0]);
    } catch {
      return null;
    }
  }
}

export async function callClaude(userPrompt, system = SYSTEM_PROMPT) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY is not configured');
  const response = await fetch(ANTHROPIC_API_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model: ANTHROPIC_MODEL,
      max_tokens: 2000,
      system,
      messages: [{ role: 'user', content: userPrompt }],
    }),
  });
  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Anthropic API ${response.status}: ${text.slice(0, 220)}`);
  }
  const payload = await response.json();
  return String(payload?.content?.[0]?.text || '').trim();
}

function fmtDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? ''
    : d.toLocaleString('en-NG', { timeZone: 'Africa/Lagos', weekday: 'long', day: 'numeric', month: 'long', hour: 'numeric', minute: '2-digit' });
}

/** Plain-language prize facts from the voucher template (and the products it is limited to). */
export async function loadPrizeFacts(voucherId) {
  if (!UUID_RE.test(String(voucherId || ''))) return null;
  const { data: v } = await adminClient
    .from('campaign_vouchers')
    .select('code, campaign_name, description, discount_type, discount_value, shipping_discount_type, shipping_discount_value, product_ids')
    .eq('id', voucherId)
    .maybeSingle();
  if (!v) return null;
  const ids = (v.product_ids || []).filter((id) => UUID_RE.test(String(id)));
  let productNames = [];
  if (ids.length) {
    const { data: ps } = await adminClient.from('products').select('name').in('id', ids.slice(0, 10));
    productNames = (ps || []).map((p) => p.name);
  }
  return { ...v, productNames };
}

export function buildCopyPrompt({ huntTitle, communityName, startDate, endDate, clueCount, prize, prizeValidDays, current, context }) {
  const discount = !prize
    ? '(no prize chosen yet)'
    : prize.discount_type === 'percentage'
      ? `${prize.discount_value}% off`
      : prize.discount_type === 'fixed_amount'
        ? `NGN ${prize.discount_value} off`
        : prize.discount_type === 'free'
          ? 'free (100% off)'
          : `${prize.discount_type} ${prize.discount_value ?? ''}`.trim();
  return [
    `Working title: ${huntTitle || '(none)'}`,
    `Community or organisation: ${communityName || '(none)'}`,
    `Starts: ${fmtDate(startDate) || '(not set)'}`,
    `Closes: ${fmtDate(endDate) || '(not set)'}`,
    `Number of clues: ${clueCount || '(not set)'}`,
    `Prize voucher: ${discount}${prize?.shipping_discount_type ? ', with a delivery discount' : ''}`,
    prize?.productNames?.length ? `Prize voucher only works on: ${prize.productNames.join('; ')}` : '',
    prize?.description ? `Voucher note: ${prize.description}` : '',
    `Prize valid for: ${prizeValidDays || 30} days after the win`,
    context ? `Notes from staff: "${context}"` : '',
    ...Object.entries(current || {})
      .filter(([, v]) => String(v || '').trim())
      .map(([k, v]) => `Staff's current ${k} (improve on it, keep its facts): ${String(v).slice(0, 600)}`),
  ]
    .filter(Boolean)
    .join('\n');
}

const COPY_LIMITS = { public_title: 80, description: 900, hero_headline: 120, hero_subtitle: 200, prize_description: 200, share_message: 600 };

async function handleCopy(body) {
  const current = {};
  for (const k of Object.keys(COPY_LIMITS)) if (typeof body.current?.[k] === 'string') current[k] = body.current[k];
  const prize = await loadPrizeFacts(body.prize_voucher_id);
  const rawText = await callClaude(
    buildCopyPrompt({
      huntTitle: String(body.hunt_title || '').trim().slice(0, 120),
      communityName: String(body.community_name || '').trim().slice(0, 120),
      startDate: body.start_date,
      endDate: body.end_date,
      clueCount: Math.max(0, Math.min(50, Number(body.clue_count) || 0)),
      prize,
      prizeValidDays: Math.max(1, Math.min(365, Number(body.prize_valid_days) || 30)),
      current,
      context: String(body.context || '').trim().slice(0, 500),
    }),
    COPY_SYSTEM_PROMPT
  );
  const parsed = parseAiJson(rawText);
  if (!parsed) throw new Error('AI returned an invalid response. Please try again.');
  const data = {};
  for (const [k, max] of Object.entries(COPY_LIMITS)) data[k] = String(parsed[k] || '').trim().slice(0, max);
  if (!data.public_title && !data.description) throw new Error('AI did not return usable text. Please try again.');
  return jsonResponse(200, { success: true, data });
}

export async function loadItems(requested) {
  const ids = requested.map((r) => r.product_id);
  const { data: rows, error } = await adminClient
    .from('products')
    .select('id, name, short_description, description, product_category_map(category_id, categories(name))')
    .in('id', ids);
  if (error) throw new Error(`Could not load products: ${error.message}`);

  return Promise.all(
    requested
      .map((r) => ({ r, row: (rows || []).find((p) => p.id === r.product_id) }))
      .filter(({ row }) => row)
      .map(async ({ r, row }) => {
        const maps = row.product_category_map || [];
        const categoryIds = maps.map((m) => m.category_id).filter(Boolean);
        let lookAlikes = [];
        if (categoryIds.length) {
          const { data: others } = await adminClient
            .from('product_category_map')
            .select('products!inner(id, name, status)')
            .in('category_id', categoryIds)
            .eq('products.status', 'published')
            .neq('product_id', row.id)
            .limit(20);
          lookAlikes = [...new Set((others || []).map((o) => o.products?.name).filter(Boolean))].slice(0, 20);
        }
        return {
          id: row.id,
          name: row.name,
          categories: maps.map((m) => m.categories?.name).filter(Boolean),
          description: stripHtml(row.short_description || row.description).slice(0, 700),
          lookAlikes,
          currentClue: String(r.current_clue || '').trim().slice(0, 300),
        };
      })
  );
}

export async function handler(event) {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 200, headers, body: '' };
  if (event.httpMethod !== 'POST') return jsonResponse(405, { success: false, error: 'Method not allowed' });

  const auth = await requireAdmin(event, ['admin', 'manager']);
  if (auth.errorResponse) return auth.errorResponse;

  const body = parseJsonBody(event.body);
  if (!body) return jsonResponse(400, { success: false, error: 'Invalid JSON body' });
  if (body.mode === 'copy') {
    try {
      return await handleCopy(body);
    } catch (err) {
      console.error('admin-ai-treasure-clues (copy) error:', err);
      return jsonResponse(500, { success: false, error: err?.message || 'AI generation failed' });
    }
  }

  const requested = Array.isArray(body.products)
    ? body.products.filter((p) => p && UUID_RE.test(String(p.product_id || ''))).slice(0, MAX_PRODUCTS)
    : [];
  if (!requested.length) return jsonResponse(400, { success: false, error: 'Add at least one treasure product first.' });

  const difficulty = DIFFICULTIES.has(body.difficulty) ? body.difficulty : 'medium';

  try {
    const items = await loadItems(requested);
    if (!items.length) return jsonResponse(400, { success: false, error: 'Those products no longer exist.' });

    const rawText = await callClaude(
      buildCluePrompt({
        items,
        huntTitle: String(body.hunt_title || '').trim().slice(0, 120),
        communityName: String(body.community_name || '').trim().slice(0, 120),
        difficulty,
        context: String(body.context || '').trim().slice(0, 500),
      })
    );
    const parsed = parseAiJson(rawText);
    if (!parsed || !Array.isArray(parsed.suggestions)) throw new Error('AI returned an invalid response. Please try again.');

    const suggestions = items.map((it) => {
      const s = parsed.suggestions.find((x) => x?.product_id === it.id) || {};
      return {
        product_id: it.id,
        clues: sanitizeClues(s.clues, it.name),
        category_hint: String(s.category_hint || '').trim().slice(0, 60),
        instruction: sanitizeClues([s.instruction], it.name)[0]?.slice(0, 160) || '',
      };
    });
    if (suggestions.every((s) => !s.clues.length)) throw new Error('AI did not return usable clues. Please try again.');

    return jsonResponse(200, { success: true, data: { suggestions } });
  } catch (err) {
    console.error('admin-ai-treasure-clues error:', err);
    return jsonResponse(500, { success: false, error: err?.message || 'AI generation failed' });
  }
}
