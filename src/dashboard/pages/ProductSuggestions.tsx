/**
 * Suggested Changes: content improvements the Skola agent proposed for existing products.
 * Staff compare before/after per field, apply some or all, or reject with a note the agent reads.
 * Nothing changes on the live product until a person approves here.
 */
import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft, Check, Loader2, Sparkles, X } from 'lucide-react';
import { supabase } from '../contexts/AuthContext';

async function revApi(query: string, body?: Record<string, unknown>) {
  const { data } = await supabase.auth.getSession();
  const res = await fetch(`/api/admin-product-revisions${query}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${data.session?.access_token || ''}` },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || json.message || `HTTP ${res.status}`);
  return json.data;
}

const FIELD_LABELS: Record<string, string> = {
  name: 'Product name',
  short_description: 'Short description',
  description: 'Description',
  seo_title: 'SEO title',
  seo_description: 'SEO description',
  category_ids: 'Categories',
  tag_ids: 'Tags',
  image_alts: 'Photo alt text',
};

const STATUS_TONE: Record<string, string> = {
  pending: 'bg-amber-100 text-amber-800',
  approved: 'bg-green-100 text-green-700',
  rejected: 'bg-gray-100 text-gray-600',
  conflicted: 'bg-red-100 text-red-700',
};

const FILTERS: [string, string][] = [['pending', 'Waiting'], ['approved', 'Approved'], ['rejected', 'Rejected'], ['conflicted', 'Out of date'], ['all', 'All']];

// Agent HTML is shown as text only: never rendered.
const asText = (html: string | null | undefined) =>
  (html || '').replace(/<\/(p|li|h[2-4]|tr)>/gi, '\n').replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').replace(/\n{3,}/g, '\n\n').trim();

export function ProductSuggestionsPage() {
  const [status, setStatus] = useState('pending');
  const [items, setItems] = useState<any[] | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let live = true;
    setItems(null);
    revApi(`?status=${status}`)
      .then((d) => live && (setItems(d), setError('')))
      .catch((e) => live && setError(e.message));
    return () => { live = false; };
  }, [status]);

  return (
    <div className="space-y-4 p-4 max-w-5xl">
      <div>
        <h1 className="text-xl font-bold">Suggested Changes</h1>
        <p className="text-sm text-gray-500">Better wording, SEO, categories and photo descriptions the Skola agent proposed for existing products. Nothing changes until you approve.</p>
      </div>

      <div className="flex gap-2 overflow-x-auto pb-1">
        {FILTERS.map(([v, l]) => (
          <button key={v} onClick={() => setStatus(v)} className={`whitespace-nowrap rounded-full px-3 py-1 text-xs font-medium ${status === v ? 'bg-purple-600 text-white' : 'bg-gray-100 text-gray-700'}`}>
            {l}
          </button>
        ))}
      </div>

      {error && <div role="alert" className="rounded-xl bg-red-50 p-3 text-sm text-red-700">{error}</div>}
      {!items && !error && <Loader2 className="mx-auto my-12 h-6 w-6 animate-spin text-gray-400" />}
      {items?.length === 0 && (
        <div className="py-12 text-center text-gray-400">
          <Sparkles className="mx-auto mb-2 h-10 w-10 opacity-40" /> Nothing here
        </div>
      )}
      <div className="space-y-2">
        {items?.map((r) => (
          <Link key={r.id} to={`/admin/product-revisions/${r.id}`} className="flex items-center gap-3 rounded-xl border border-gray-200 bg-white p-3 hover:border-purple-300">
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium text-gray-900">{r.product_name || 'Product'}</p>
              <p className="text-xs text-gray-500">
                {r.vendor_name || 'No vendor'} · {r.fields.map((f: string) => FIELD_LABELS[f] || f).join(', ')} · {new Date(r.created_at).toLocaleString()}
              </p>
              {r.review_note && <p className="truncate text-xs text-gray-500">Note: {r.review_note}</p>}
            </div>
            <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${STATUS_TONE[r.status] || 'bg-gray-100'}`}>{r.status}</span>
          </Link>
        ))}
      </div>
    </div>
  );
}

function Before({ children }: { children: React.ReactNode }) {
  return <div className="rounded-lg bg-gray-50 p-2 text-sm text-gray-600 whitespace-pre-wrap break-words"><p className="mb-1 text-[11px] font-semibold uppercase text-gray-400">Now</p>{children}</div>;
}
function After({ children }: { children: React.ReactNode }) {
  return <div className="rounded-lg bg-green-50 p-2 text-sm text-gray-900 whitespace-pre-wrap break-words"><p className="mb-1 text-[11px] font-semibold uppercase text-green-600">Suggested</p>{children}</div>;
}

export function ProductSuggestionDetailPage() {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const [d, setD] = useState<any>(null);
  const [error, setError] = useState('');
  const [picked, setPicked] = useState<string[]>([]);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    revApi(`?id=${encodeURIComponent(id)}`)
      .then((x) => { if (live) { setD(x); setPicked(Object.keys(x.revision.proposed || {})); } })
      .catch((e) => live && setError(e.message));
    return () => { live = false; };
  }, [id]);

  const act = async (body: Record<string, unknown>) => {
    setBusy(true);
    setError('');
    try {
      await revApi('', body);
      navigate('/admin/product-revisions');
    } catch (e: any) {
      setError(e.message);
      setBusy(false);
    }
  };

  if (error && !d) return <div role="alert" className="m-4 rounded-xl bg-red-50 p-3 text-sm text-red-700">{error}</div>;
  if (!d) return <Loader2 className="mx-auto my-12 h-6 w-6 animate-spin text-gray-400" />;

  const { revision: r, product: p, names, stale } = d;
  const proposed = r.proposed || {};
  const pending = r.status === 'pending';
  const nameList = (ids: string[] = [], map: Record<string, string>) => ids.map((x) => map[x] || 'Unknown').join(', ') || '—';
  const imgById = Object.fromEntries((p?.images || []).map((i: any) => [i.id, i]));

  const renderField = (f: string) => {
    if (f === 'category_ids' || f === 'tag_ids') {
      const map = f === 'category_ids' ? names.categories : names.tags;
      return <><Before>{nameList(p?.[f], map)}</Before><After>{nameList(proposed[f], map)}</After></>;
    }
    if (f === 'image_alts') {
      return (
        <div className="space-y-2 sm:col-span-2">
          {proposed.image_alts.map((a: any) => (
            <div key={a.image_id} className="flex gap-3 items-start">
              {imgById[a.image_id]?.src && <img src={imgById[a.image_id].src} alt="" className="h-16 w-16 rounded-lg object-cover flex-shrink-0" />}
              <div className="grid flex-1 gap-2 sm:grid-cols-2">
                <Before>{imgById[a.image_id]?.alt || '—'}</Before>
                <After>{a.alt}</After>
              </div>
            </div>
          ))}
        </div>
      );
    }
    const html = f === 'description' || f === 'short_description';
    return <><Before>{(html ? asText(p?.[f]) : p?.[f]) || '—'}</Before><After>{(html ? asText(proposed[f]) : proposed[f]) || '—'}</After></>;
  };

  return (
    <div className="space-y-4 p-4 max-w-5xl">
      <Link to="/admin/product-revisions" className="inline-flex items-center gap-1 text-sm text-gray-600"><ArrowLeft className="h-4 w-4" /> Suggested Changes</Link>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold">{p?.name || 'Product'}</h1>
          <p className="text-xs text-gray-500">Suggested {new Date(r.created_at).toLocaleString()}{r.agent_id ? ` by ${r.agent_id}` : ''}</p>
        </div>
        <div className="flex items-center gap-2">
          {p && <Link to={`/admin/products/upload?id=${p.id}`} className="text-sm text-purple-700 underline">Open product</Link>}
          <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${STATUS_TONE[r.status] || 'bg-gray-100'}`}>{r.status}</span>
        </div>
      </div>

      {pending && stale && (
        <div role="alert" className="rounded-xl bg-amber-50 p-3 text-sm text-amber-800">
          Someone edited this product after the suggestion was made. Approving will not change anything; reject it and the agent can suggest again.
        </div>
      )}
      {r.review_note && <p className="text-sm text-gray-600">Note: {r.review_note}</p>}
      {error && <div role="alert" className="rounded-xl bg-red-50 p-3 text-sm text-red-700">{error}</div>}

      <div className="space-y-3">
        {Object.keys(proposed).map((f) => (
          <section key={f} className="rounded-xl border border-gray-200 bg-white p-3 space-y-2">
            <label className="flex items-center gap-2 text-sm font-semibold text-gray-900">
              {pending && (
                <input
                  type="checkbox"
                  checked={picked.includes(f)}
                  onChange={(e) => setPicked(e.target.checked ? [...picked, f] : picked.filter((x) => x !== f))}
                />
              )}
              {FIELD_LABELS[f] || f}
            </label>
            {r.reasons?.[f] && <p className="text-xs text-gray-500">Why: {r.reasons[f]}</p>}
            <div className="grid gap-2 sm:grid-cols-2">{renderField(f)}</div>
          </section>
        ))}
      </div>

      {pending && (
        <div className="space-y-2 rounded-xl border border-gray-200 bg-white p-3">
          <div className="flex flex-wrap gap-2">
            <button
              disabled={busy || !picked.length}
              onClick={() => act({ action: 'approve', id: r.id, fields: picked })}
              className="flex items-center gap-1.5 rounded-xl bg-green-600 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"
            >
              <Check className="h-4 w-4" /> Apply {picked.length === Object.keys(proposed).length ? 'all' : `${picked.length} selected`}
            </button>
            <button
              disabled={busy}
              onClick={() => act({ action: 'reject', id: r.id, note })}
              className="flex items-center gap-1.5 rounded-xl border border-gray-300 px-4 py-2 text-sm font-semibold text-gray-700 disabled:opacity-50"
            >
              <X className="h-4 w-4" /> Reject
            </button>
          </div>
          <label className="block text-xs font-medium text-gray-700">
            Note for the agent (optional, used when rejecting)
            <textarea value={note} onChange={(e) => setNote(e.target.value)} rows={2} className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm" />
          </label>
        </div>
      )}
    </div>
  );
}

/** On the product edit page: tells staff a suggestion is waiting (editing first makes it out of date). */
export function PendingSuggestionNotice({ productId }: { productId: string }) {
  const [rev, setRev] = useState<any>(null);
  useEffect(() => {
    let live = true;
    revApi(`?status=pending&product_id=${encodeURIComponent(productId)}`).then((d) => live && setRev(d?.[0] || null)).catch(() => {});
    return () => { live = false; };
  }, [productId]);
  if (!rev) return null;
  return (
    <div className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
      <span>The Skola agent suggested changes to this product ({rev.fields.map((f: string) => FIELD_LABELS[f] || f).join(', ')}). Review them before editing, or saving here will make them out of date.</span>
      <Link to={`/admin/product-revisions/${rev.id}`} className="font-medium underline">Review suggestion</Link>
    </div>
  );
}
