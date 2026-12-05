// POST { products: [{ product_id, current_clue? }], hunt_title?, community_name?, difficulty?, context? }
// Staff-only AI helper for the Treasure Hunts page: suggests clue options and
// a category hint for each answer product. Product facts are read here from
// the catalogue (never trusted from the browser), along with look-alike
// products from the same categories so each clue can single out one product.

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

Also give one short category_hint (2-4 words, e.g. "Home & Kitchen") that narrows the search without giving the answer away.

Return ONLY valid JSON, no markdown: {"suggestions":[{"product_id":"","clues":["","",""],"category_hint":""}]}`;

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

export async function callClaude(userPrompt) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY is not configured');
  const response = await fetch(ANTHROPIC_API_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model: ANTHROPIC_MODEL,
      max_tokens: 2000,
      system: SYSTEM_PROMPT,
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
  const requested = Array.isArray(body?.products)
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
      };
    });
    if (suggestions.every((s) => !s.clues.length)) throw new Error('AI did not return usable clues. Please try again.');

    return jsonResponse(200, { success: true, data: { suggestions } });
  } catch (err) {
    console.error('admin-ai-treasure-clues error:', err);
    return jsonResponse(500, { success: false, error: err?.message || 'AI generation failed' });
  }
}
