import { useEffect, useMemo, useState } from 'react';
import {
  Map as MapIcon, Plus, Edit, Loader2, Users, X, ArrowUp, ArrowDown, Trash2, Search,
  Lock, CheckCircle, AlertTriangle, Trophy, RefreshCw, Rocket, Sparkles,
  Smartphone,
  Share2,
} from 'lucide-react';
import { supabase, useAuth } from '../contexts/AuthContext';
import { useNotification } from '../contexts/NotificationContext';
import { logActivity } from '../lib/logActivity';
import { huntShareText, loadHuntShareImage, shareHunt } from '../lib/shareHunt';
import { checkHuntReadiness, type ReadinessProduct, type ReadinessResult } from '../lib/treasureHuntReadiness';

// Community Treasure Hunt admin (Campaign Engine kind #3). Same conventions as
// Giveaways.tsx: writes straight to Supabase from the browser, gated by RLS.
// Game rules (order, one answer per clue, winner lock, closure, voucher)
// live in the th_* database functions; this page only configures and watches.
// Plan: docs/treasure-hunt-implementation-plan.md.

type CampaignStatus = 'draft' | 'scheduled' | 'active' | 'paused' | 'expired' | 'archived';

interface HuntRow {
  id: string;
  slug: string;
  internal_name: string;
  public_title: string;
  campaign_objective: string | null;
  status: CampaignStatus;
  start_date: string | null;
  end_date: string | null;
  community_name: string | null;
  grand_prize_voucher_id: string | null;
  grand_prize_description: string | null;
  treasure_hunt_prize_valid_days: number;
  treasure_hunt_finalized_at: string | null;
  treasure_hunt_result: { winner_display_name?: string | null; reward_status?: string } | null;
  hero_config: Record<string, unknown> | null;
  created_at: string;
  app_participation_mode: AppMode;
  allowed_app_environments: string[];
  reference_code: string | null;
  prize_product_id: string | null;
  share_message: string | null;
}

const STOREFRONT = (import.meta.env.VITE_STOREFRONT_URL || 'https://julinemart.com').replace(/\/$/, '');

type AppMode = 'off' | 'recommend' | 'require';

// Values match campaigns.allowed_app_environments and the PWA's getAppEnvironment().
const APP_ENVS: { id: string; label: string }[] = [
  { id: 'android_native', label: 'Android app (Google Play)' },
  { id: 'android_pwa', label: 'Android installed web app' },
  { id: 'ios_pwa', label: 'iPhone / iPad installed web app' },
  { id: 'desktop_pwa', label: 'Desktop installed web app' },
];
const DEFAULT_APP_ENVS = ['android_native', 'android_pwa', 'ios_pwa'];

interface TreasureDraft {
  productId: string;
  productName: string;
  clueText: string;
  categoryHint: string;
  instructions: string;
}

interface ClueSuggestion {
  clues: string[];
  category_hint: string;
  instruction: string;
}

// Public page fields the AI can draft (mode "copy" of admin-ai-treasure-clues).
const COPY_FIELDS = ['public_title', 'description', 'hero_headline', 'hero_subtitle', 'grand_prize_description', 'share_message'] as const;
type CopyField = (typeof COPY_FIELDS)[number];
// The function names the prize field prize_description.
const copyKey = (f: CopyField) => (f === 'grand_prize_description' ? 'prize_description' : f);

/** One AI draft under a form field, with a button to use it. */
function AiPick({ value, current, onUse }: { value?: string; current: string; onUse: () => void }) {
  if (!value || value === current) return null;
  return (
    <div className="mt-1.5 flex items-start gap-2 rounded-md border border-purple-200 bg-purple-50/60 px-2.5 py-1.5 text-sm">
      <Sparkles className="w-3.5 h-3.5 mt-0.5 shrink-0 text-purple-500" />
      <span className="flex-1 whitespace-pre-line text-gray-800">{value}</span>
      <button onClick={onUse} className="shrink-0 text-xs font-medium text-purple-700 hover:underline">Use</button>
    </div>
  );
}

interface VoucherOption {
  id: string;
  code: string;
  campaign_name: string;
  status: string | null;
  valid_until: string | null;
  product_ids: string[] | null;
}

interface ParticipantRow {
  id: string;
  customer_id: string;
  source: string | null;
  app_environment: string | null;
  marketing_opt_in: boolean;
  started_at: string;
  completed_at: string | null;
  correct_count: number | null;
  status: 'in_progress' | 'completed' | 'disqualified';
  winner_status: 'none' | 'provisional' | 'confirmed';
  disqualified_reason: string | null;
  prize_voucher_id: string | null;
  notification_status: string;
  notification_error: string | null;
  customers: { email: string; first_name: string | null; last_name: string | null; phone: string | null; created_at: string } | null;
}

interface Stats {
  clues: number;
  participants: number;
  completed: number;
  allCorrect: number;
}

interface FormState {
  internal_name: string;
  public_title: string;
  slug: string;
  community_name: string;
  description: string;
  hero_headline: string;
  hero_subtitle: string;
  hero_image: string;
  start_date: string;
  end_date: string;
  grand_prize_voucher_id: string;
  grand_prize_description: string;
  prize_valid_days: number;
  app_mode: AppMode;
  app_envs: string[];
  prize_product_id: string;
  prize_product_name: string;
  share_message: string;
  contact_name: string;
  contact_phone: string;
  contact_email: string;
  notes: string;
}

const emptyForm: FormState = {
  internal_name: '', public_title: '', slug: '', community_name: '', description: '',
  hero_headline: '', hero_subtitle: '', hero_image: '', start_date: '', end_date: '',
  grand_prize_voucher_id: '', grand_prize_description: '', prize_valid_days: 30,
  app_mode: 'off', app_envs: DEFAULT_APP_ENVS,
  prize_product_id: '', prize_product_name: '', share_message: '',
  contact_name: '', contact_phone: '', contact_email: '', notes: '',
};

const statusStyles: Record<CampaignStatus, string> = {
  draft: 'bg-gray-100 text-gray-700',
  scheduled: 'bg-blue-100 text-blue-800',
  active: 'bg-green-100 text-green-800',
  paused: 'bg-yellow-100 text-yellow-800',
  expired: 'bg-red-100 text-red-800',
  archived: 'bg-gray-100 text-gray-500',
};

const inputCls = 'w-full mt-1 px-3 py-2 border border-gray-300 rounded-lg text-sm disabled:bg-gray-50 disabled:text-gray-500';
const labelCls = 'text-xs font-medium text-gray-600';

function slugify(input: string): string {
  return input.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

// Same UTC → datetime-local conversion as Giveaways.tsx (see the note there).
function toDatetimeLocalValue(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

function fmt(iso: string | null): string {
  return iso ? new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—';
}

/** Clues lock once the hunt is published or has started (mirrors the DB trigger th_lock_treasures). */
function isLocked(h: Pick<HuntRow, 'status' | 'start_date'> | null): boolean {
  if (!h) return false;
  return !['draft', 'scheduled'].includes(h.status) || (!!h.start_date && new Date(h.start_date) <= new Date());
}

function fullName(c: ParticipantRow['customers']): string {
  return [c?.first_name, c?.last_name].filter(Boolean).join(' ') || '—';
}

export function TreasureHuntsPage() {
  const { user, session } = useAuth();
  const notification = useNotification();

  const [hunts, setHunts] = useState<HuntRow[]>([]);
  const [stats, setStats] = useState<Record<string, Stats>>({});
  const [vouchers, setVouchers] = useState<VoucherOption[]>([]);
  const [loading, setLoading] = useState(true);

  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<HuntRow | null>(null);
  const [form, setForm] = useState<FormState>(emptyForm);
  const [slugTouched, setSlugTouched] = useState(false);
  const [treasures, setTreasures] = useState<TreasureDraft[]>([]);
  const [originalHero, setOriginalHero] = useState<Record<string, unknown>>({});
  const [saving, setSaving] = useState(false);
  const [readiness, setReadiness] = useState<ReadinessResult | null>(null);

  const [search, setSearch] = useState('');
  const [searchResults, setSearchResults] = useState<{ id: string; name: string; sku: string | null }[]>([]);
  const [searching, setSearching] = useState(false);
  const [rewardSearch, setRewardSearch] = useState('');
  const [rewardResults, setRewardResults] = useState<{ id: string; name: string; sku: string | null }[]>([]);
  const [shareImage, setShareImage] = useState<File | null>(null);

  const [monitorHunt, setMonitorHunt] = useState<HuntRow | null>(null);

  // AI clue assistant (admin-ai-treasure-clues): suggestions keyed by product id.
  const [aiDifficulty, setAiDifficulty] = useState<'easy' | 'medium' | 'hard'>('medium');
  const [aiNotes, setAiNotes] = useState('');
  const [aiBusy, setAiBusy] = useState<string | null>(null); // 'all' or a product id
  const [aiSuggestions, setAiSuggestions] = useState<Record<string, ClueSuggestion>>({});
  const [copyDraft, setCopyDraft] = useState<Partial<Record<CopyField, string>>>({});

  const locked = isLocked(editing);
  const set = (patch: Partial<FormState>) => setForm((prev) => ({ ...prev, ...patch }));

  useEffect(() => {
    loadHunts();
    supabase
      .from('campaign_vouchers')
      .select('id, code, campaign_name, status, valid_until, product_ids')
      .eq('status', 'active')
      .is('owner_customer_id', null) // templates only, not minted winner vouchers
      .order('created_at', { ascending: false })
      .then(({ data }) => setVouchers((data || []) as VoucherOption[]));
  }, []);

  async function loadHunts() {
    setLoading(true);
    const { data, error } = await supabase
      .from('campaigns')
      .select('id, slug, internal_name, public_title, campaign_objective, status, start_date, end_date, community_name, grand_prize_voucher_id, grand_prize_description, treasure_hunt_prize_valid_days, treasure_hunt_finalized_at, treasure_hunt_result, hero_config, created_at, app_participation_mode, allowed_app_environments, reference_code, prize_product_id, share_message')
      .eq('campaign_kind', 'treasure_hunt')
      .order('created_at', { ascending: false });
    if (error) {
      notification.error('Failed to load treasure hunts', error.message);
      setLoading(false);
      return;
    }
    const rows = (data || []) as HuntRow[];
    setHunts(rows);

    if (rows.length) {
      const ids = rows.map((r) => r.id);
      const [{ data: t }, { data: p }] = await Promise.all([
        supabase.from('campaign_treasures').select('campaign_id').in('campaign_id', ids),
        supabase.from('treasure_hunt_participants').select('campaign_id, status, correct_count').in('campaign_id', ids),
      ]);
      const next: Record<string, Stats> = {};
      for (const id of ids) {
        const clues = (t || []).filter((r) => r.campaign_id === id).length;
        const ps = (p || []).filter((r) => r.campaign_id === id && r.status !== 'disqualified');
        next[id] = {
          clues,
          participants: ps.length,
          completed: ps.filter((r) => r.status === 'completed').length,
          allCorrect: ps.filter((r) => r.status === 'completed' && r.correct_count === clues).length,
        };
      }
      setStats(next);
    }
    setLoading(false);
  }

  function openCreate() {
    setAiSuggestions({});
    setCopyDraft({});
    setEditing(null);
    setForm(emptyForm);
    setTreasures([]);
    setOriginalHero({});
    setSlugTouched(false);
    setReadiness(null);
    setSearch('');
    setSearchResults([]);
    setFormOpen(true);
  }

  async function openEdit(h: HuntRow) {
    setAiSuggestions({});
    setCopyDraft({});
    setEditing(h);
    setSlugTouched(true);
    setReadiness(null);
    setSearch('');
    setSearchResults([]);
    const hero = (h.hero_config || {}) as Record<string, string | undefined>;
    setOriginalHero(h.hero_config || {});
    const [{ data: t }, { data: priv }] = await Promise.all([
      supabase.from('campaign_treasures')
        .select('product_id, clue_text, category_hint, instructions, sequence_position, products(name)')
        .eq('campaign_id', h.id).order('sequence_position'),
      supabase.from('campaign_private_details').select('*').eq('campaign_id', h.id).maybeSingle(),
    ]);
    setTreasures((t || []).map((r: any) => ({
      productId: r.product_id,
      productName: r.products?.name || r.product_id,
      clueText: r.clue_text,
      categoryHint: r.category_hint || '',
      instructions: r.instructions || '',
    })));
    const { data: prizeProduct } = h.prize_product_id
      ? await supabase.from('products').select('name').eq('id', h.prize_product_id).maybeSingle()
      : { data: null };
    setShareImage(null);
    if (h.prize_product_id) loadHuntShareImage(`${STOREFRONT}/api/campaigns/${h.slug}/share-image`).then(setShareImage);
    setForm({
      internal_name: h.internal_name,
      public_title: h.public_title,
      slug: h.slug,
      community_name: h.community_name || '',
      description: h.campaign_objective || '',
      hero_headline: hero.headline || '',
      hero_subtitle: hero.subtitle || '',
      hero_image: hero.heroImageDesktop || hero.heroImageMobile || '',
      start_date: toDatetimeLocalValue(h.start_date),
      end_date: toDatetimeLocalValue(h.end_date),
      grand_prize_voucher_id: h.grand_prize_voucher_id || '',
      grand_prize_description: h.grand_prize_description || '',
      prize_valid_days: h.treasure_hunt_prize_valid_days ?? 30,
      app_mode: h.app_participation_mode || 'off',
      app_envs: h.allowed_app_environments?.length ? h.allowed_app_environments : DEFAULT_APP_ENVS,
      prize_product_id: h.prize_product_id || '',
      prize_product_name: prizeProduct?.name || '',
      share_message: h.share_message || '',
      contact_name: priv?.community_contact_name || '',
      contact_phone: priv?.community_contact_phone || '',
      contact_email: priv?.community_contact_email || '',
      notes: priv?.notes || '',
    });
    setFormOpen(true);
  }

  async function runSearch() {
    const q = search.trim();
    if (q.length < 2) return;
    setSearching(true);
    const { data, error } = await supabase
      .from('products')
      .select('id, name, sku')
      .eq('status', 'published')
      .or(`name.ilike.%${q.replace(/[%,()]/g, ' ')}%,sku.ilike.%${q.replace(/[%,()]/g, ' ')}%`)
      .order('name')
      .limit(12);
    setSearching(false);
    if (error) notification.error('Product search failed', error.message);
    else setSearchResults(data || []);
  }

  async function searchReward() {
    const q = rewardSearch.trim().replace(/[%,()]/g, ' ');
    if (q.length < 2) return;
    const { data, error } = await supabase
      .from('products')
      .select('id, name, sku')
      .eq('status', 'published')
      .or(`name.ilike.%${q}%,sku.ilike.%${q}%`)
      .order('name')
      .limit(8);
    if (error) notification.error('Product search failed', error.message);
    else setRewardResults(data || []);
  }

  async function shareSavedHunt() {
    if (!editing) return;
    const r = await shareHunt(huntShareText(editing.share_message, `${STOREFRONT}/campaigns/${editing.slug}?src=staff_share`), shareImage);
    if (r === 'copied') notification.success('Copied', 'Message and join link copied. Paste it into WhatsApp.');
  }

  function addTreasure(p: { id: string; name: string }) {
    if (treasures.some((t) => t.productId === p.id)) {
      notification.error('Already used', `"${p.name}" is already a treasure in this hunt.`);
      return;
    }
    setTreasures((prev) => [...prev, { productId: p.id, productName: p.name, clueText: '', categoryHint: '', instructions: '' }]);
    setSearchResults([]);
    setSearch('');
  }

  function moveTreasure(i: number, dir: -1 | 1) {
    setTreasures((prev) => {
      const next = [...prev];
      const j = i + dir;
      if (j < 0 || j >= next.length) return prev;
      [next[i], next[j]] = [next[j], next[i]];
      return next;
    });
  }

  /** POST to admin-ai-treasure-clues; returns `data` or throws with the server's message. */
  async function callAi(body: Record<string, unknown>) {
    if (!session?.access_token) throw new Error('Please sign in again.');
    const functionsBase = import.meta.env.VITE_NETLIFY_FUNCTIONS_BASE || '/.netlify/functions';
    const res = await fetch(`${functionsBase}/admin-ai-treasure-clues`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` },
      body: JSON.stringify(body),
    });
    const json = await res.json().catch(() => ({}));
    if (!json.success) throw new Error(json.error || json.message || 'AI request failed');
    return json.data;
  }

  async function suggestClues(only?: string) {
    const targets = treasures.filter((t) => !only || t.productId === only);
    if (!targets.length) return;
    setAiBusy(only ?? 'all');
    try {
      const data = await callAi({
        products: targets.map((t) => ({ product_id: t.productId, current_clue: t.clueText })),
        hunt_title: form.public_title,
        community_name: form.community_name,
        difficulty: aiDifficulty,
        context: aiNotes,
      });
      const next: Record<string, ClueSuggestion> = {};
      for (const sug of data.suggestions as ({ product_id: string } & ClueSuggestion)[]) {
        next[sug.product_id] = { clues: sug.clues, category_hint: sug.category_hint, instruction: sug.instruction };
      }
      setAiSuggestions((prev) => ({ ...prev, ...next }));
    } catch (err: any) {
      notification.error('AI clue assistant', err?.message || 'Failed to suggest clues');
    } finally {
      setAiBusy(null);
    }
  }

  async function draftCopy() {
    setAiBusy('copy');
    try {
      const data = await callAi({
        mode: 'copy',
        hunt_title: form.public_title,
        community_name: form.community_name,
        start_date: form.start_date ? new Date(form.start_date).toISOString() : null,
        end_date: form.end_date ? new Date(form.end_date).toISOString() : null,
        clue_count: treasures.length,
        prize_voucher_id: form.grand_prize_voucher_id || null,
        prize_valid_days: form.prize_valid_days,
        current: Object.fromEntries(COPY_FIELDS.map((f) => [copyKey(f), form[f]])),
        context: aiNotes,
      });
      setCopyDraft(Object.fromEntries(COPY_FIELDS.map((f) => [f, data[copyKey(f)] || ''])));
    } catch (err: any) {
      notification.error('AI page text', err?.message || 'Failed to draft the page text');
    } finally {
      setAiBusy(null);
    }
  }

  function applyCopy(fields: CopyField[]) {
    const patch: Partial<FormState> = {};
    for (const f of fields) if (copyDraft[f]) patch[f] = copyDraft[f];
    if (patch.public_title) {
      if (!slugTouched) patch.slug = slugify(patch.public_title);
      if (!form.internal_name.trim()) patch.internal_name = patch.public_title;
    }
    set(patch);
  }

  function updateTreasure(i: number, patch: Partial<TreasureDraft>) {
    setTreasures((prev) => prev.map((t, k) => (k === i ? { ...t, ...patch } : t)));
  }

  /** Saves settings (+ clues while unlocked). Returns the campaign id. */
  async function save(): Promise<string | null> {
    if (!form.internal_name.trim() || !form.public_title.trim() || !form.slug.trim()) {
      notification.error('Missing fields', 'Internal name, public title and slug are required.');
      return null;
    }
    if (form.app_mode === 'require' && form.app_envs.length === 0) {
      notification.error('Pick an app environment', 'Choose at least one place players can play from, or turn the app requirement off.');
      return null;
    }
    setSaving(true);
    try {
      const payload = {
        internal_name: form.internal_name.trim(),
        public_title: form.public_title.trim(),
        slug: form.slug.trim(),
        campaign_objective: form.description.trim() || null,
        community_name: form.community_name.trim() || null,
        start_date: form.start_date ? new Date(form.start_date).toISOString() : null,
        end_date: form.end_date ? new Date(form.end_date).toISOString() : null,
        grand_prize_voucher_id: form.grand_prize_voucher_id || null,
        grand_prize_description: form.grand_prize_description.trim() || null,
        treasure_hunt_prize_valid_days: Math.max(1, Number(form.prize_valid_days) || 30),
        app_participation_mode: form.app_mode,
        allowed_app_environments: form.app_envs,
        prize_product_id: form.prize_product_id || null,
        share_message: form.share_message.trim() || null,
        hero_config: {
          ...originalHero,
          headline: form.hero_headline.trim() || form.public_title.trim(),
          subtitle: form.hero_subtitle.trim(),
          ctaLabel: 'Start the Treasure Hunt',
          heroImageDesktop: form.hero_image.trim() || undefined,
          heroImageMobile: form.hero_image.trim() || undefined,
        },
      };

      let id = editing?.id || null;
      if (id) {
        // Once live, dates and prize stay editable for admins but the clue set does not (DB-enforced).
        const { error } = await supabase.from('campaigns').update(payload).eq('id', id);
        if (error) throw error;
      } else {
        const { data, error } = await supabase
          .from('campaigns')
          .insert({ ...payload, status: 'draft', campaign_kind: 'treasure_hunt', target_type: 'general', product_selection_rules: {}, review_rules: {} })
          .select('id')
          .single();
        if (error) throw error;
        id = data.id;
        const { error: secErr } = await supabase.from('campaign_sections').insert([
          { campaign_id: id, section_type: 'hero', order_index: 0, is_visible: true, config: {} },
          { campaign_id: id, section_type: 'treasure_hunt', order_index: 1, is_visible: true, config: {} },
          { campaign_id: id, section_type: 'cta_footer', order_index: 2, is_visible: true, config: {} },
        ]);
        if (secErr) throw secErr;
      }

      const { error: privErr } = await supabase.from('campaign_private_details').upsert({
        campaign_id: id,
        community_contact_name: form.contact_name.trim() || null,
        community_contact_phone: form.contact_phone.trim() || null,
        community_contact_email: form.contact_email.trim() || null,
        notes: form.notes.trim() || null,
        updated_at: new Date().toISOString(),
      });
      if (privErr) throw privErr;

      if (!isLocked(editing)) {
        // Replace the whole clue set: positions 1..n in the order shown. Safe only
        // before launch (no submissions yet), which is exactly when it's allowed.
        const { error: delErr } = await supabase.from('campaign_treasures').delete().eq('campaign_id', id);
        if (delErr) throw delErr;
        if (treasures.length) {
          const { error: insErr } = await supabase.from('campaign_treasures').insert(
            treasures.map((t, i) => ({
              campaign_id: id,
              product_id: t.productId,
              clue_text: t.clueText.trim(),
              category_hint: t.categoryHint.trim() || null,
              instructions: t.instructions.trim() || null,
              sequence_position: i + 1,
            }))
          );
          if (insErr) throw insErr;
        }
      }

      await logActivity({
        action: editing ? 'TREASURE_HUNT_UPDATE' : 'TREASURE_HUNT_CREATE',
        resource_type: 'campaign',
        resource_id: id!,
        details: { slug: payload.slug, clues: treasures.length, by: user?.email },
      });
      notification.success(editing ? 'Treasure hunt saved' : 'Treasure hunt created', payload.public_title);
      return id;
    } catch (err: any) {
      notification.error('Failed to save treasure hunt', err?.message || 'Unknown error');
      return null;
    } finally {
      setSaving(false);
    }
  }

  async function handleSave() {
    const id = await save();
    if (!id) return;
    setFormOpen(false);
    await loadHunts();
  }

  async function computeReadiness(): Promise<ReadinessResult> {
    const ids = treasures.map((t) => t.productId);
    const voucher = vouchers.find((v) => v.id === form.grand_prize_voucher_id) || null;
    const prizeIds = voucher?.product_ids || [];
    const cols = 'id, name, status, manage_stock, stock_quantity, stock_status';
    const [{ data: tp }, { data: pp }] = await Promise.all([
      ids.length ? supabase.from('products').select(cols).in('id', ids) : Promise.resolve({ data: [] as ReadinessProduct[] }),
      prizeIds.length ? supabase.from('products').select(cols).in('id', prizeIds) : Promise.resolve({ data: [] as ReadinessProduct[] }),
    ]);
    const result = checkHuntReadiness({
      startDate: form.start_date ? new Date(form.start_date).toISOString() : null,
      endDate: form.end_date ? new Date(form.end_date).toISOString() : null,
      treasures: treasures.map((t) => ({ productId: t.productId, clueText: t.clueText })),
      products: new Map(((tp || []) as ReadinessProduct[]).map((p) => [p.id, p])),
      prizeVoucher: voucher,
      prizeProducts: (pp || []) as ReadinessProduct[],
    });
    if (form.prize_product_id && prizeIds.length && !prizeIds.includes(form.prize_product_id)) {
      result.warnings.push('The reward product is not one of the products the prize voucher works on. The winner could not use it on that item.');
    }
    if (!form.prize_product_id) result.warnings.push('No reward product picked: shared posts will go out without a photo.');
    return result;
  }

  async function handleCheck() {
    setReadiness(await computeReadiness());
  }

  async function handlePublish() {
    const result = await computeReadiness();
    setReadiness(result);
    if (result.errors.length) {
      notification.error('Not ready to publish', `${result.errors.length} issue(s) to fix first.`);
      return;
    }
    const startsLater = form.start_date && new Date(form.start_date) > new Date();
    const ok = window.confirm(
      `Publish "${form.public_title}"?\n\n` +
      `The clues lock now and can't be edited afterwards.` +
      (startsLater ? `\nThe hunt opens at ${new Date(form.start_date).toLocaleString()}.` : '\nThe hunt opens immediately.') +
      (result.warnings.length ? `\n\nWarnings:\n- ${result.warnings.join('\n- ')}` : '')
    );
    if (!ok) return;
    const id = await save();
    if (!id) return;
    // 'active' + future start_date = published but not yet open (same as the public campaign policy).
    const { error } = await supabase.from('campaigns').update({ status: 'active' }).eq('id', id);
    if (error) {
      notification.error('Publish failed', error.message);
      return;
    }
    await logActivity({ action: 'TREASURE_HUNT_PUBLISH', resource_type: 'campaign', resource_id: id, details: { slug: form.slug } });
    notification.success('Treasure hunt published', form.public_title);
    setFormOpen(false);
    await loadHunts();
  }

  async function setStatus(h: HuntRow, status: CampaignStatus) {
    const { error } = await supabase.from('campaigns').update({ status }).eq('id', h.id);
    if (error) notification.error('Update failed', error.message);
    else {
      await logActivity({ action: 'TREASURE_HUNT_STATUS', resource_type: 'campaign', resource_id: h.id, details: { status } });
      loadHunts();
    }
  }

  const selectedVoucher = useMemo(() => vouchers.find((v) => v.id === form.grand_prize_voucher_id), [vouchers, form.grand_prize_voucher_id]);

  return (
    <div className="p-6 space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold text-gray-900 flex items-center gap-2"><MapIcon className="w-6 h-6" /> Treasure Hunts</h1>
          <p className="text-sm text-gray-500 mt-1">Community product-discovery challenges. The first participant to find every treasure wins.</p>
        </div>
        <button onClick={openCreate} className="flex items-center gap-2 px-4 py-2 bg-purple-600 text-white rounded-lg text-sm font-medium hover:bg-purple-700">
          <Plus className="w-4 h-4" /> New treasure hunt
        </button>
      </div>

      {loading ? (
        <div className="flex justify-center py-12"><Loader2 className="w-6 h-6 animate-spin text-gray-400" /></div>
      ) : hunts.length === 0 ? (
        <div className="bg-white rounded-xl border border-gray-200 p-10 text-center text-sm text-gray-500">No treasure hunts yet.</div>
      ) : (
        <div className="bg-white rounded-xl border border-gray-200 overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-gray-50 text-left text-xs text-gray-500 uppercase">
              <tr>
                <th className="px-4 py-3">Hunt</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3">Runs</th>
                <th className="px-4 py-3">Clues</th>
                <th className="px-4 py-3">Players</th>
                <th className="px-4 py-3">Result</th>
                <th className="px-4 py-3" />
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {hunts.map((h) => {
                const s = stats[h.id];
                return (
                  <tr key={h.id}>
                    <td className="px-4 py-3">
                      <div className="font-medium text-gray-900">{h.public_title}</div>
                      <div className="text-xs text-gray-500">{h.community_name || 'No community'} · /campaigns/{h.slug}</div>
                    </td>
                    <td className="px-4 py-3">
                      <span className={`px-2 py-0.5 rounded-full text-xs font-medium ${statusStyles[h.status]}`}>{h.treasure_hunt_finalized_at ? 'completed' : h.status}</span>
                    </td>
                    <td className="px-4 py-3 text-xs text-gray-600">{fmt(h.start_date)}<br />→ {fmt(h.end_date)}</td>
                    <td className="px-4 py-3">{s?.clues ?? 0}</td>
                    <td className="px-4 py-3 text-xs text-gray-600">{s?.participants ?? 0} joined · {s?.completed ?? 0} done · {s?.allCorrect ?? 0} all correct</td>
                    <td className="px-4 py-3 text-xs">
                      {h.treasure_hunt_finalized_at
                        ? (h.treasure_hunt_result?.winner_display_name ? `Winner: ${h.treasure_hunt_result.winner_display_name}` : 'No winner')
                        : '—'}
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-2 justify-end">
                        <button onClick={() => setMonitorHunt(h)} className="flex items-center gap-1 px-2 py-1 text-xs border border-gray-300 rounded-lg hover:bg-gray-50"><Users className="w-3.5 h-3.5" /> Monitor</button>
                        <button onClick={() => openEdit(h)} className="flex items-center gap-1 px-2 py-1 text-xs border border-gray-300 rounded-lg hover:bg-gray-50"><Edit className="w-3.5 h-3.5" /> Edit</button>
                        {!h.treasure_hunt_finalized_at && h.status === 'active' && (
                          <button onClick={() => setStatus(h, 'paused')} className="px-2 py-1 text-xs border border-gray-300 rounded-lg hover:bg-gray-50">Pause</button>
                        )}
                        {!h.treasure_hunt_finalized_at && h.status === 'paused' && (
                          <button onClick={() => setStatus(h, 'active')} className="px-2 py-1 text-xs border border-gray-300 rounded-lg hover:bg-gray-50">Resume</button>
                        )}
                        {(h.treasure_hunt_finalized_at || h.status === 'draft') && h.status !== 'archived' && (
                          <button onClick={() => setStatus(h, 'archived')} className="px-2 py-1 text-xs border border-gray-300 rounded-lg hover:bg-gray-50">Archive</button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {formOpen && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-xl w-full max-w-4xl max-h-[92vh] overflow-y-auto">
            <div className="flex items-center justify-between px-6 py-4 border-b border-gray-200 sticky top-0 bg-white z-10">
              <h2 className="text-lg font-semibold">{editing ? `Edit: ${editing.public_title}` : 'New treasure hunt'}</h2>
              <button onClick={() => setFormOpen(false)} aria-label="Close"><X className="w-5 h-5 text-gray-500" /></button>
            </div>

            <div className="p-6 space-y-8">
              <section className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <h3 className="md:col-span-2 text-sm font-semibold text-gray-900">Campaign</h3>
                <div className="md:col-span-2 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-purple-200 bg-purple-50/60 px-3 py-2">
                  <button onClick={draftCopy} disabled={aiBusy !== null}
                    className="flex items-center gap-1.5 px-3 py-1.5 bg-purple-600 text-white rounded-lg text-sm hover:bg-purple-700 disabled:opacity-60">
                    {aiBusy === 'copy' ? <Loader2 className="w-4 h-4 animate-spin" /> : <Sparkles className="w-4 h-4" />}
                    Draft page text with AI
                  </button>
                  {COPY_FIELDS.some((f) => copyDraft[f] && copyDraft[f] !== form[f]) && (
                    <button onClick={() => applyCopy([...COPY_FIELDS])} className="text-sm font-medium text-purple-700 hover:underline">Use all</button>
                  )}
                  <span className="flex-1 min-w-[14rem] text-xs text-purple-900/80">
                    Drafts the title, rules, banner and prize text from the community, dates, clue count and prize set here.
                    It never sees the answer products. Set those first for the best result.
                  </span>
                </div>
                <div>
                  <label className={labelCls}>Public title</label>
                  <input className={inputCls} value={form.public_title} placeholder="Christmas Alumni Treasure Hunt"
                    onChange={(e) => set({ public_title: e.target.value, ...(slugTouched ? {} : { slug: slugify(e.target.value) }) })} />
                  <AiPick value={copyDraft.public_title} current={form.public_title} onUse={() => applyCopy(['public_title'])} />
                </div>
                <div>
                  <label className={labelCls}>Internal name</label>
                  <input className={inputCls} value={form.internal_name} onChange={(e) => set({ internal_name: e.target.value })} />
                </div>
                <div>
                  <label className={labelCls}>Link (julinemart.com/campaigns/…)</label>
                  <input className={inputCls} value={form.slug} disabled={!!editing && editing.status !== 'draft'}
                    onChange={(e) => { setSlugTouched(true); set({ slug: slugify(e.target.value) }); }} />
                </div>
                <div>
                  <label className={labelCls}>Community or organisation (shown publicly)</label>
                  <input className={inputCls} value={form.community_name} placeholder="Class of 2010 Alumni" onChange={(e) => set({ community_name: e.target.value })} />
                </div>
                <div>
                  <label className={labelCls}>Starts</label>
                  <input type="datetime-local" className={inputCls} value={form.start_date} onChange={(e) => set({ start_date: e.target.value })} />
                </div>
                <div>
                  <label className={labelCls}>Ends (results announced after this)</label>
                  <input type="datetime-local" className={inputCls} value={form.end_date} onChange={(e) => set({ end_date: e.target.value })} />
                </div>
                <div className="md:col-span-2">
                  <label className={labelCls}>Description and rules (shown on the campaign page)</label>
                  <textarea rows={3} className={inputCls} value={form.description} onChange={(e) => set({ description: e.target.value })} />
                  <AiPick value={copyDraft.description} current={form.description} onUse={() => applyCopy(['description'])} />
                </div>
                <div>
                  <label className={labelCls}>Banner headline</label>
                  <input className={inputCls} value={form.hero_headline} onChange={(e) => set({ hero_headline: e.target.value })} />
                  <AiPick value={copyDraft.hero_headline} current={form.hero_headline} onUse={() => applyCopy(['hero_headline'])} />
                </div>
                <div>
                  <label className={labelCls}>Banner subtitle</label>
                  <input className={inputCls} value={form.hero_subtitle} onChange={(e) => set({ hero_subtitle: e.target.value })} />
                  <AiPick value={copyDraft.hero_subtitle} current={form.hero_subtitle} onUse={() => applyCopy(['hero_subtitle'])} />
                </div>
                <div className="md:col-span-2">
                  <label className={labelCls}>Banner image URL</label>
                  <input className={inputCls} value={form.hero_image} onChange={(e) => set({ hero_image: e.target.value })} />
                </div>
              </section>

              <section className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <h3 className="md:col-span-2 text-sm font-semibold text-gray-900 flex items-center gap-2"><Trophy className="w-4 h-4" /> Prize</h3>
                <div>
                  <label className={labelCls}>Prize voucher template</label>
                  <select className={inputCls} value={form.grand_prize_voucher_id} onChange={(e) => set({ grand_prize_voucher_id: e.target.value })}>
                    <option value="">— choose —</option>
                    {vouchers.map((v) => <option key={v.id} value={v.id}>{v.code} · {v.campaign_name}</option>)}
                  </select>
                  <p className="text-xs text-gray-500 mt-1">
                    The winner gets their own single-use copy, locked to their account. Create the template in Vouchers
                    (scope it to the prize product; add free delivery there if covered).
                    {selectedVoucher && !selectedVoucher.product_ids?.length && ' This template is not limited to a product.'}
                  </p>
                </div>
                <div>
                  <label className={labelCls}>Prize description (shown publicly)</label>
                  <input className={inputCls} value={form.grand_prize_description} placeholder="Rechargeable standing fan" onChange={(e) => set({ grand_prize_description: e.target.value })} />
                  <AiPick value={copyDraft.grand_prize_description} current={form.grand_prize_description} onUse={() => applyCopy(['grand_prize_description'])} />
                </div>
                <div>
                  <label className={labelCls}>Winner voucher valid for (days)</label>
                  <input type="number" min={1} className={inputCls} value={form.prize_valid_days} onChange={(e) => set({ prize_valid_days: Number(e.target.value) })} />
                </div>
                <div className="md:col-span-2">
                  <label className={labelCls}>Reward product (its photo is used when the hunt is shared)</label>
                  {form.prize_product_id ? (
                    <div className="flex items-center gap-2 text-sm">
                      <span className="flex-1 rounded-lg border border-gray-200 px-3 py-2">{form.prize_product_name || form.prize_product_id}</span>
                      <button onClick={() => set({ prize_product_id: '', prize_product_name: '' })} className="text-xs text-gray-600 hover:underline">Change</button>
                    </div>
                  ) : (
                    <div className="space-y-1">
                      <div className="flex gap-2">
                        <input
                          className={inputCls}
                          value={rewardSearch}
                          placeholder="Search by name or SKU"
                          onChange={(e) => setRewardSearch(e.target.value)}
                          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); searchReward(); } }}
                        />
                        <button onClick={searchReward} className="px-3 py-2 border border-gray-300 rounded-lg text-sm hover:bg-gray-50">Search</button>
                      </div>
                      {rewardResults.map((p) => (
                        <button
                          key={p.id}
                          onClick={() => {
                            set({ prize_product_id: p.id, prize_product_name: p.name, ...(form.grand_prize_description.trim() ? {} : { grand_prize_description: p.name }) });
                            setRewardResults([]);
                            setRewardSearch('');
                          }}
                          className="block w-full text-left text-sm px-3 py-1.5 rounded hover:bg-purple-50"
                        >
                          {p.name}{p.sku ? <span className="text-gray-400"> · {p.sku}</span> : null}
                        </button>
                      ))}
                    </div>
                  )}
                  <p className="text-xs text-gray-500 mt-1">Pick the same item the prize voucher is limited to. Its page link is never shared; only the winner's voucher works on it.</p>
                </div>
                <div className="md:col-span-2">
                  <label className={labelCls}>Share message (posted under the reward photo, then a "Join the hunt" link)</label>
                  <textarea
                    rows={4}
                    maxLength={1000}
                    className={inputCls}
                    value={form.share_message}
                    placeholder={'Christmas Treasure Hunt with Class of 2010!\nSolve 5 clues on JulineMart and win a solar standing fan.'}
                    onChange={(e) => set({ share_message: e.target.value })}
                  />
                  <AiPick value={copyDraft.share_message} current={form.share_message} onUse={() => applyCopy(['share_message'])} />
                  {editing ? (
                    <div className="mt-2 flex flex-wrap items-center gap-3">
                      <button onClick={shareSavedHunt} className="flex items-center gap-1.5 px-3 py-1.5 bg-purple-600 text-white rounded-lg text-sm hover:bg-purple-700">
                        <Share2 className="w-4 h-4" /> Share hunt
                      </button>
                      <button
                        onClick={() => navigator.clipboard.writeText(huntShareText(editing.share_message, `${STOREFRONT}/campaigns/${editing.slug}?src=staff_share`)).then(() => notification.success('Copied', 'Message and join link copied.'))}
                        className="text-sm text-purple-700 hover:underline"
                      >
                        Copy message
                      </button>
                      {editing.prize_product_id && (
                        <a href={`${STOREFRONT}/api/campaigns/${editing.slug}/share-image`} target="_blank" rel="noreferrer" className="text-sm text-purple-700 hover:underline">
                          Open photo
                        </a>
                      )}
                      <span className="text-xs text-gray-500">Shares the saved version: save first after changes.{shareImage ? '' : ' No photo yet, so only text is shared.'}</span>
                    </div>
                  ) : (
                    <p className="text-xs text-gray-500 mt-1">Save the hunt to share it.</p>
                  )}
                </div>
              </section>

              <section className="space-y-3">
                <h3 className="text-sm font-semibold text-gray-900 flex items-center gap-2">
                  <Smartphone className="w-4 h-4" /> Participation environment
                  {locked && <span className="flex items-center gap-1 text-xs font-normal text-amber-700"><Lock className="w-3.5 h-3.5" /> Published: the requirement can only be turned off</span>}
                </h3>
                <div className="space-y-2 text-sm">
                  {([
                    ['off', 'Anyone can play, in the browser or the app', 'How hunts work today.'],
                    ['recommend', 'Recommend the app', 'Browser visitors see the install guide, but can still play in the browser.'],
                    ['require', 'Require the installed JulineMart app', 'Browser visitors can read the page and see results, but must open the hunt in the app to play.'],
                  ] as [AppMode, string, string][]).map(([mode, label, help]) => (
                    <label key={mode} className={`flex items-start gap-2 ${locked && mode === 'require' && editing?.app_participation_mode !== 'require' ? 'opacity-50' : ''}`}>
                      <input
                        type="radio"
                        name="app_mode"
                        className="mt-1"
                        checked={form.app_mode === mode}
                        disabled={locked && mode === 'require' && editing?.app_participation_mode !== 'require'}
                        onChange={() => set({ app_mode: mode })}
                      />
                      <span><span className="font-medium text-gray-900">{label}</span><span className="block text-xs text-gray-500">{help}</span></span>
                    </label>
                  ))}
                </div>
                {form.app_mode !== 'off' && (
                  <div className="rounded-lg border border-gray-200 p-3 space-y-2">
                    <div className="text-xs font-medium text-gray-700">Counts as "in the app"</div>
                    {APP_ENVS.map((env) => (
                      <label key={env.id} className="flex items-center gap-2 text-sm">
                        <input
                          type="checkbox"
                          checked={form.app_envs.includes(env.id)}
                          disabled={locked}
                          onChange={(e) => set({ app_envs: e.target.checked ? [...form.app_envs, env.id] : form.app_envs.filter((x) => x !== env.id) })}
                        />
                        {env.label}
                      </label>
                    ))}
                    {form.app_mode === 'require' && (
                      <p className="text-xs text-amber-700">
                        Check Google Play's policy on install incentives before requiring the app for a prize. "Recommend" is the safe choice if unsure.
                        The app check is best-effort: it stops normal browser play, not a determined cheater.
                      </p>
                    )}
                  </div>
                )}
                {editing?.reference_code && (
                  <p className="text-xs text-gray-600">
                    Hunt code: <span className="font-mono font-semibold">{editing.reference_code}</span>. Players type it into "Find your treasure hunt" in the app.
                  </p>
                )}
              </section>

              <section className="space-y-3">
                <h3 className="text-sm font-semibold text-gray-900 flex items-center gap-2">
                  Treasures ({treasures.length})
                  {locked && <span className="flex items-center gap-1 text-xs font-normal text-amber-700"><Lock className="w-3.5 h-3.5" /> Locked: the hunt is published</span>}
                </h3>
                <p className="text-xs text-gray-500">
                  Each clue must point to exactly one product. Don't use the product's name in the clue. Recommended: 1 to 5 clues.
                  Players answer them in this order.
                </p>

                {!locked && treasures.length > 0 && (
                  <div className="rounded-lg border border-purple-200 bg-purple-50/60 p-3 space-y-2">
                    <div className="flex items-center gap-2 text-sm font-medium text-purple-900">
                      <Sparkles className="w-4 h-4 text-purple-500" /> AI clue assistant
                    </div>
                    <p className="text-xs text-purple-900/80">
                      Suggests clues from each product's catalogue details and checks them against similar products, so a clue points to one product.
                      Always read them before using: you're responsible for the final wording.
                    </p>
                    <div className="grid grid-cols-1 md:grid-cols-[10rem_1fr_auto] gap-2 items-end">
                      <div>
                        <label className={labelCls}>Difficulty</label>
                        <select className={inputCls} value={aiDifficulty} onChange={(e) => setAiDifficulty(e.target.value as 'easy' | 'medium' | 'hard')}>
                          <option value="easy">Easy</option>
                          <option value="medium">Medium</option>
                          <option value="hard">Hard</option>
                        </select>
                      </div>
                      <div>
                        <label className={labelCls}>Notes for the AI (optional)</label>
                        <input className={inputCls} placeholder="e.g. Christmas theme, players are students" value={aiNotes} onChange={(e) => setAiNotes(e.target.value)} />
                      </div>
                      <button onClick={() => suggestClues()} disabled={aiBusy !== null}
                        className="flex items-center justify-center gap-1.5 px-3 py-2 bg-purple-600 text-white rounded-lg text-sm hover:bg-purple-700 disabled:opacity-60">
                        {aiBusy === 'all' ? <Loader2 className="w-4 h-4 animate-spin" /> : <Sparkles className="w-4 h-4" />}
                        Suggest clues for all
                      </button>
                    </div>
                  </div>
                )}

                {treasures.map((t, i) => (
                  <div key={t.productId} className="border border-gray-200 rounded-lg p-3 space-y-2">
                    <div className="flex items-center justify-between">
                      <div className="text-sm font-medium">Clue {i + 1} → <span className="text-gray-600">{t.productName}</span></div>
                      {!locked && (
                        <div className="flex items-center gap-1">
                          <button onClick={() => moveTreasure(i, -1)} disabled={i === 0} aria-label="Move up" className="p-1 rounded hover:bg-gray-100 disabled:opacity-30"><ArrowUp className="w-4 h-4" /></button>
                          <button onClick={() => moveTreasure(i, 1)} disabled={i === treasures.length - 1} aria-label="Move down" className="p-1 rounded hover:bg-gray-100 disabled:opacity-30"><ArrowDown className="w-4 h-4" /></button>
                          <button onClick={() => setTreasures((prev) => prev.filter((_, k) => k !== i))} aria-label="Remove" className="p-1 rounded hover:bg-red-50 text-red-600"><Trash2 className="w-4 h-4" /></button>
                        </div>
                      )}
                    </div>
                    <textarea rows={2} disabled={locked} className={inputCls} placeholder="I keep you cool even when the power goes off…"
                      value={t.clueText} onChange={(e) => updateTreasure(i, { clueText: e.target.value })} />
                    {!locked && (
                      <div className="space-y-1.5">
                        <button onClick={() => suggestClues(t.productId)} disabled={aiBusy !== null}
                          className="flex items-center gap-1 text-xs font-medium text-purple-700 hover:text-purple-900 disabled:opacity-50">
                          {aiBusy === t.productId ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5" />}
                          {aiSuggestions[t.productId] ? 'More suggestions' : t.clueText.trim() ? 'Improve with AI' : 'Suggest with AI'}
                        </button>
                        {aiSuggestions[t.productId] && (
                          <div className="space-y-1">
                            {aiSuggestions[t.productId].clues.map((c) => (
                              <button key={c} onClick={() => updateTreasure(i, { clueText: c })}
                                className={`block w-full text-left text-sm px-2.5 py-1.5 rounded-md border ${t.clueText === c ? 'border-purple-400 bg-purple-50' : 'border-gray-200 hover:border-purple-300 hover:bg-purple-50/50'}`}>
                                {c}
                              </button>
                            ))}
                            {aiSuggestions[t.productId].category_hint && aiSuggestions[t.productId].category_hint !== t.categoryHint && (
                              <button onClick={() => updateTreasure(i, { categoryHint: aiSuggestions[t.productId].category_hint })}
                                className="text-xs text-purple-700 hover:underline">
                                Use hint: "{aiSuggestions[t.productId].category_hint}"
                              </button>
                            )}
                            {aiSuggestions[t.productId].instruction && aiSuggestions[t.productId].instruction !== t.instructions && (
                              <button onClick={() => updateTreasure(i, { instructions: aiSuggestions[t.productId].instruction })}
                                className="block text-xs text-purple-700 hover:underline">
                                Use instruction: "{aiSuggestions[t.productId].instruction}"
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    )}
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                      <input disabled={locked} className={inputCls} placeholder="Category hint (optional)" value={t.categoryHint} onChange={(e) => updateTreasure(i, { categoryHint: e.target.value })} />
                      <input disabled={locked} className={inputCls} placeholder="Extra instructions (optional)" value={t.instructions} onChange={(e) => updateTreasure(i, { instructions: e.target.value })} />
                    </div>
                  </div>
                ))}

                {!locked && (
                  <div className="border border-dashed border-gray-300 rounded-lg p-3">
                    <label className={labelCls}>Add treasure / clue: find the answer product</label>
                    <div className="flex gap-2 mt-1">
                      <input className="flex-1 px-3 py-2 border border-gray-300 rounded-lg text-sm" placeholder="Search published products by name or SKU"
                        value={search} onChange={(e) => setSearch(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && runSearch()} />
                      <button onClick={runSearch} className="flex items-center gap-1 px-3 py-2 border border-gray-300 rounded-lg text-sm hover:bg-gray-50">
                        {searching ? <Loader2 className="w-4 h-4 animate-spin" /> : <Search className="w-4 h-4" />} Search
                      </button>
                    </div>
                    {searchResults.length > 0 && (
                      <ul className="mt-2 divide-y divide-gray-100 border border-gray-200 rounded-lg max-h-56 overflow-y-auto">
                        {searchResults.map((p) => (
                          <li key={p.id}>
                            <button onClick={() => addTreasure(p)} className="w-full text-left px-3 py-2 text-sm hover:bg-gray-50">
                              {p.name} {p.sku && <span className="text-xs text-gray-400">· {p.sku}</span>}
                            </button>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}
              </section>

              <section className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <h3 className="md:col-span-2 text-sm font-semibold text-gray-900">Community contact (staff only, never shown publicly)</h3>
                <div>
                  <label className={labelCls}>Contact name</label>
                  <input className={inputCls} value={form.contact_name} onChange={(e) => set({ contact_name: e.target.value })} />
                </div>
                <div>
                  <label className={labelCls}>Contact phone</label>
                  <input className={inputCls} value={form.contact_phone} onChange={(e) => set({ contact_phone: e.target.value })} />
                </div>
                <div>
                  <label className={labelCls}>Contact email</label>
                  <input className={inputCls} value={form.contact_email} onChange={(e) => set({ contact_email: e.target.value })} />
                </div>
                <div>
                  <label className={labelCls}>Notes</label>
                  <input className={inputCls} value={form.notes} onChange={(e) => set({ notes: e.target.value })} />
                </div>
              </section>

              {readiness && (
                <section className="space-y-2">
                  {readiness.errors.length === 0 && (
                    <div className="flex items-center gap-2 text-sm text-green-700"><CheckCircle className="w-4 h-4" /> Ready to publish.</div>
                  )}
                  {readiness.errors.map((e) => (
                    <div key={e} className="flex items-start gap-2 text-sm text-red-700"><X className="w-4 h-4 mt-0.5 shrink-0" /> {e}</div>
                  ))}
                  {readiness.warnings.map((w) => (
                    <div key={w} className="flex items-start gap-2 text-sm text-amber-700"><AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" /> {w}</div>
                  ))}
                </section>
              )}
            </div>

            <div className="flex items-center justify-end gap-2 px-6 py-4 border-t border-gray-200 sticky bottom-0 bg-white">
              {!locked && <button onClick={handleCheck} className="px-4 py-2 border border-gray-300 rounded-lg text-sm hover:bg-gray-50">Check readiness</button>}
              <button onClick={handleSave} disabled={saving} className="px-4 py-2 border border-gray-300 rounded-lg text-sm hover:bg-gray-50 disabled:opacity-50">
                {saving ? 'Saving…' : 'Save'}
              </button>
              {!locked && (
                <button onClick={handlePublish} disabled={saving} className="flex items-center gap-1 px-4 py-2 bg-purple-600 text-white rounded-lg text-sm font-medium hover:bg-purple-700 disabled:opacity-50">
                  <Rocket className="w-4 h-4" /> Publish
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {monitorHunt && <MonitorPanel hunt={monitorHunt} clues={stats[monitorHunt.id]?.clues ?? 0} onClose={() => setMonitorHunt(null)} onChanged={loadHunts} />}
    </div>
  );
}

function MonitorPanel({ hunt, clues, onClose, onChanged }: { hunt: HuntRow; clues: number; onClose: () => void; onChanged: () => void }) {
  const notification = useNotification();
  const [loading, setLoading] = useState(true);
  const [participants, setParticipants] = useState<ParticipantRow[]>([]);
  const [voucher, setVoucher] = useState<{ code: string; current_uses: number | null; valid_until: string | null } | null>(null);
  const [orders, setOrders] = useState<{ count: number; revenue: number; discount: number }>({ count: 0, revenue: 0, discount: 0 });
  const [visits, setVisits] = useState(0);
  const [funnel, setFunnel] = useState<Record<string, number>>({});

  async function load() {
    setLoading(true);
    const [{ data: ps, error }, { data: os }, { count: visitCount }, { data: evs }] = await Promise.all([
      supabase.from('treasure_hunt_participants')
        .select('id, customer_id, source, app_environment, marketing_opt_in, started_at, completed_at, correct_count, status, winner_status, disqualified_reason, prize_voucher_id, notification_status, notification_error, customers(email, first_name, last_name, phone, created_at)')
        .eq('campaign_id', hunt.id)
        .order('completed_at', { ascending: true, nullsFirst: false }),
      supabase.from('orders').select('total_amount, discount_amount').eq('campaign_id', hunt.id).eq('payment_status', 'paid'),
      supabase.from('campaign_analytics_events').select('id', { count: 'exact', head: true }).eq('campaign_id', hunt.id).eq('event_type', 'page_visit'),
      // Gateway funnel, logged by the PWA into pwa_install_events (one row per visitor per event per session).
      supabase.from('pwa_install_events').select('event_name, anonymous_id').eq('metadata->>campaign_id', hunt.id).like('event_name', 'hunt_%').limit(10000),
    ]);
    const seen: Record<string, Set<string>> = {};
    for (const e of evs || []) (seen[e.event_name] ||= new Set()).add(e.anonymous_id || '');
    setFunnel(Object.fromEntries(Object.entries(seen).map(([k, v]) => [k, v.size])));
    if (error) notification.error('Failed to load participants', error.message);
    const rows = (ps || []) as unknown as ParticipantRow[];
    setParticipants(rows);
    setOrders({
      count: os?.length || 0,
      revenue: (os || []).reduce((sum, o) => sum + Number(o.total_amount || 0), 0),
      discount: (os || []).reduce((sum, o) => sum + Number(o.discount_amount || 0), 0),
    });
    setVisits(visitCount || 0);
    const winnerVoucherId = rows.find((r) => r.prize_voucher_id)?.prize_voucher_id;
    if (winnerVoucherId) {
      const { data: v } = await supabase.from('campaign_vouchers').select('code, current_uses, valid_until').eq('id', winnerVoucherId).maybeSingle();
      setVoucher(v);
    } else setVoucher(null);
    setLoading(false);
  }

  useEffect(() => { load(); }, [hunt.id]);

  async function disqualify(p: ParticipantRow) {
    const reason = window.prompt(`Disqualify ${fullName(p.customers)}?\n\nGive the reason under the published rules (saved to the audit log):`);
    if (reason === null) return;
    if (!reason.trim()) {
      notification.error('Reason required', 'A disqualification needs a reason.');
      return;
    }
    const { data, error } = await supabase.rpc('th_disqualify', { p_participant_id: p.id, p_reason: reason.trim() });
    if (error) {
      notification.error('Disqualify failed', error.message);
      return;
    }
    notification.success('Participant disqualified', data?.promoted ? 'The prize passed to the next correct finisher.' : '');
    await load();
    onChanged();
  }

  const active = participants.filter((p) => p.status !== 'disqualified');
  const completed = active.filter((p) => p.status === 'completed');
  const allCorrect = completed.filter((p) => p.correct_count === clues);
  const winner = participants.find((p) => p.winner_status !== 'none');
  const durations = completed.filter((p) => p.completed_at).map((p) => new Date(p.completed_at!).getTime() - new Date(p.started_at).getTime());
  const avgMinutes = durations.length ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length / 60000) : null;
  const newCustomers = hunt.start_date ? active.filter((p) => p.customers && new Date(p.customers.created_at) >= new Date(hunt.start_date!)).length : 0;
  const optIns = active.filter((p) => p.marketing_opt_in).length;
  const naira = (n: number) => `₦${Math.round(n).toLocaleString()}`;

  const tiles: [string, string | number][] = [
    ['Page visits', visits],
    ['Joined', active.length],
    ['New customers', newCustomers],
    ['Existing customers', active.length - newCustomers],
    ['Completed', completed.length],
    ['All correct', allCorrect.length],
    ['Avg time to finish', avgMinutes === null ? '—' : `${avgMinutes} min`],
    ['Opted in to offers', optIns],
    ['Paid orders', orders.count],
    ['Revenue', naira(orders.revenue)],
    ['Discounts given', naira(orders.discount)],
    ['Cost per joined player', active.length ? naira(orders.discount / active.length) : '—'],
  ];
  if (hunt.app_participation_mode !== 'off') {
    const byEnv = (env: string) => active.filter((p) => p.app_environment === env).length;
    const gateway = funnel.hunt_gateway_shown || 0;
    tiles.push(
      ['App guide views', gateway],
      ['Google Play clicks (intent)', funnel.hunt_play_store_click || 0],
      ['Web app installs confirmed', funnel.hunt_pwa_install_accepted || 0],
      ['iPhone guide views', funnel.hunt_ios_guide_shown || 0],
      ['Hunt code copies', funnel.hunt_code_copied || 0],
      ['Found by hunt code', funnel.hunt_code_recovered || 0],
      ['Opened in app (unique)', funnel.hunt_opened_in_app || 0],
      ['Joined: Android app', byEnv('android_native')],
      ['Joined: Android web app', byEnv('android_pwa')],
      ['Joined: iPhone web app', byEnv('ios_pwa')],
      ['Joined: browser / other', active.length - byEnv('android_native') - byEnv('android_pwa') - byEnv('ios_pwa')],
      ['Joined per guide view', gateway ? `${Math.round((active.length / gateway) * 100)}%` : '—'],
    );
  }

  return (
    <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4">
      <div className="bg-white rounded-xl w-full max-w-5xl max-h-[92vh] overflow-y-auto">
        <div className="flex items-center justify-between px-6 py-4 border-b border-gray-200 sticky top-0 bg-white z-10">
          <div>
            <h2 className="text-lg font-semibold">{hunt.public_title}</h2>
            <p className="text-xs text-gray-500">{hunt.community_name || 'No community'} · {clues} clue(s) · ends {fmt(hunt.end_date)}{hunt.reference_code ? ` · code ${hunt.reference_code}` : ''}</p>
          </div>
          <div className="flex items-center gap-2">
            <button onClick={load} aria-label="Refresh" className="p-2 rounded-lg hover:bg-gray-100"><RefreshCw className="w-4 h-4" /></button>
            <button onClick={onClose} aria-label="Close"><X className="w-5 h-5 text-gray-500" /></button>
          </div>
        </div>

        {loading ? (
          <div className="flex justify-center py-12"><Loader2 className="w-6 h-6 animate-spin text-gray-400" /></div>
        ) : (
          <div className="p-6 space-y-6">
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
              {tiles.map(([label, value]) => (
                <div key={label} className="border border-gray-200 rounded-lg p-3">
                  <div className="text-xs text-gray-500">{label}</div>
                  <div className="text-lg font-semibold text-gray-900">{value}</div>
                </div>
              ))}
            </div>

            <div className="border border-gray-200 rounded-lg p-4 text-sm space-y-1">
              <div className="font-semibold flex items-center gap-2"><Trophy className="w-4 h-4" /> Winner</div>
              {winner ? (
                <>
                  <div>{fullName(winner.customers)} · {winner.customers?.email} · {winner.customers?.phone || 'no phone'}</div>
                  <div className="text-gray-600">
                    {winner.winner_status === 'provisional' ? 'Provisional: confirmed automatically when the hunt ends.' : 'Confirmed.'}
                    {' '}Finished {fmt(winner.completed_at)}.
                  </div>
                  {voucher && (
                    <div className="text-gray-600">
                      Voucher {voucher.code} · {(voucher.current_uses || 0) > 0 ? 'redeemed' : 'not yet redeemed'} · valid until {fmt(voucher.valid_until)}
                      {' '}· email {winner.notification_status}{winner.notification_error ? ` (${winner.notification_error})` : ''}
                    </div>
                  )}
                </>
              ) : (
                <div className="text-gray-600">{hunt.treasure_hunt_finalized_at ? 'No one found every treasure.' : 'No one has found every treasure yet.'}</div>
              )}
            </div>

            <div className="overflow-x-auto border border-gray-200 rounded-lg">
              <table className="w-full text-sm">
                <thead className="bg-gray-50 text-left text-xs text-gray-500 uppercase">
                  <tr>
                    <th className="px-3 py-2">Participant</th>
                    <th className="px-3 py-2">Contact</th>
                    <th className="px-3 py-2">Joined</th>
                    <th className="px-3 py-2">Progress</th>
                    <th className="px-3 py-2">Correct</th>
                    <th className="px-3 py-2">Finished</th>
                    <th className="px-3 py-2">Offers</th>
                    <th className="px-3 py-2" />
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {participants.map((p) => (
                    <tr key={p.id} className={p.status === 'disqualified' ? 'opacity-50' : ''}>
                      <td className="px-3 py-2">
                        {fullName(p.customers)}
                        {p.winner_status !== 'none' && <span className="ml-1 text-xs text-amber-700">({p.winner_status} winner)</span>}
                        {p.status === 'disqualified' && <div className="text-xs text-red-600">Disqualified: {p.disqualified_reason}</div>}
                      </td>
                      <td className="px-3 py-2 text-xs text-gray-600">{p.customers?.email}<br />{p.customers?.phone}</td>
                      <td className="px-3 py-2 text-xs">{fmt(p.started_at)}{p.source && <div className="text-gray-400">via {p.source}</div>}</td>
                      <td className="px-3 py-2 text-xs">{p.status.replace('_', ' ')}</td>
                      <td className="px-3 py-2 text-xs">{p.correct_count === null ? '—' : `${p.correct_count}/${clues}`}</td>
                      <td className="px-3 py-2 text-xs">{fmt(p.completed_at)}</td>
                      <td className="px-3 py-2 text-xs">{p.marketing_opt_in ? 'Yes' : 'No'}</td>
                      <td className="px-3 py-2 text-right">
                        {!hunt.treasure_hunt_finalized_at && p.status !== 'disqualified' && (
                          <button onClick={() => disqualify(p)} className="px-2 py-1 text-xs border border-red-200 text-red-700 rounded-lg hover:bg-red-50">Disqualify</button>
                        )}
                      </td>
                    </tr>
                  ))}
                  {participants.length === 0 && (
                    <tr><td colSpan={8} className="px-3 py-6 text-center text-gray-500">No participants yet.</td></tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
