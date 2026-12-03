/**
 * Product Pool: everything vendors and staff sent for a Skola agent to write up.
 * Staff Quick Submit (pick the vendor, add photos and prices), follow each item through the agent,
 * resend a stuck or sent-back one, or reject it with a reason the vendor sees.
 * Publishing still happens in Product Moderation: the agent only ever makes drafts.
 */
import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft, Inbox, Loader2, Plus, RotateCcw, XCircle } from 'lucide-react';
import { supabase } from '../contexts/AuthContext';
import PoolProductForm, { POOL_STATUS } from '../components/PoolProductForm';

export async function poolApi(path: string, body?: Record<string, unknown>) {
  const { data } = await supabase.auth.getSession();
  const res = await fetch(`/api/admin-product-submissions${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${data.session?.access_token || ''}` },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.success) throw new Error(json.error || json.message || `HTTP ${res.status}`);
  return json.data;
}
const call = (body: Record<string, unknown>) => poolApi('', body);
const load = (id: string) => poolApi(`?id=${encodeURIComponent(id)}`);

const FILTERS: [string, string][] = [
  ['', 'All'],
  ['queued,submitted,ai_processing,changes_requested', 'With the agent'],
  ['awaiting_information', 'Waiting on vendor'],
  ['ready_for_review', 'Ready for review'],
  ['processing_failed', 'Failed'],
  ['incomplete', 'Not sent'],
  ['rejected,published', 'Closed'],
];

export function ProductPoolPage() {
  const navigate = useNavigate();
  const [filter, setFilter] = useState('');
  const [items, setItems] = useState<any[] | null>(null);
  const [error, setError] = useState('');
  const [picking, setPicking] = useState(false);
  const [vendors, setVendors] = useState<{ id: string; store_name: string }[]>([]);
  const [vendorId, setVendorId] = useState('');
  const [creating, setCreating] = useState(false);

  useEffect(() => {
    let live = true;
    poolApi(filter ? `?status=${filter}` : '')
      .then((d) => live && (setItems(d.items), setError('')))
      .catch((e) => live && setError(e.message));
    return () => { live = false; };
  }, [filter]);

  const openPicker = () => {
    setPicking(true);
    if (!vendors.length) {
      supabase.from('vendors').select('id, store_name').eq('is_active', true).order('store_name')
        .then(({ data, error: e }) => (e ? setError(e.message) : setVendors(data || [])));
    }
  };

  const quickSubmit = async () => {
    setCreating(true);
    try {
      const s = await call({ action: 'create', vendor_id: vendorId, type: 'simple' });
      navigate(`/admin/product-pool/${s.id}`);
    } catch (e: any) {
      setError(e.message);
      setCreating(false);
    }
  };

  return (
    <div className="space-y-4 p-4 max-w-5xl">
      <div className="flex items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold">Product Pool</h1>
          <p className="text-sm text-gray-500">Basic product info sent for the Skola agent to write up as drafts.</p>
        </div>
        <button onClick={openPicker} className="flex items-center gap-1.5 rounded-xl bg-purple-600 px-4 py-2 text-sm font-semibold text-white">
          <Plus className="h-4 w-4" /> Quick submit
        </button>
      </div>

      {picking && (
        <div className="rounded-xl border border-purple-200 bg-purple-50 p-3 flex flex-wrap items-end gap-2">
          <label className="flex-1 min-w-[200px] text-xs font-medium text-gray-700">
            Which vendor is this product for?
            <select className="mt-1 w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm" value={vendorId} onChange={(e) => setVendorId(e.target.value)}>
              <option value="">Choose a vendor…</option>
              {vendors.map((v) => <option key={v.id} value={v.id}>{v.store_name}</option>)}
            </select>
          </label>
          <button disabled={!vendorId || creating} onClick={quickSubmit} className="rounded-lg bg-purple-600 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">
            {creating ? 'Starting…' : 'Start'}
          </button>
          <button onClick={() => setPicking(false)} className="rounded-lg px-3 py-2 text-sm text-gray-600">Cancel</button>
        </div>
      )}

      <div className="flex gap-2 overflow-x-auto pb-1">
        {FILTERS.map(([v, l]) => (
          <button key={l} onClick={() => setFilter(v)} className={`whitespace-nowrap rounded-full px-3 py-1 text-xs font-medium ${filter === v ? 'bg-purple-600 text-white' : 'bg-gray-100 text-gray-700'}`}>
            {l}
          </button>
        ))}
      </div>

      {error && <div role="alert" className="rounded-xl bg-red-50 p-3 text-sm text-red-700">{error}</div>}
      {!items && !error && <Loader2 className="mx-auto my-12 h-6 w-6 animate-spin text-gray-400" />}
      {items?.length === 0 && (
        <div className="py-12 text-center text-gray-400">
          <Inbox className="mx-auto mb-2 h-10 w-10 opacity-40" /> Nothing here
        </div>
      )}
      <div className="space-y-2">
        {items?.map((s) => {
          const st = POOL_STATUS[s.status] || { label: s.status, tone: 'bg-gray-100 text-gray-700' };
          return (
            <Link key={s.id} to={`/admin/product-pool/${s.id}`} className="flex items-center gap-3 rounded-xl border border-gray-200 bg-white p-3 hover:border-purple-300">
              {s.thumbnail_url
                ? <img src={s.thumbnail_url} alt="" className="h-14 w-14 flex-shrink-0 rounded-lg object-cover" />
                : <div className="h-14 w-14 flex-shrink-0 rounded-lg bg-gray-100" />}
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium text-gray-900">{s.product?.name || s.name || 'Untitled product'}</p>
                <p className="text-xs text-gray-500">
                  {s.reference} · {s.vendor_name || 'Unknown vendor'} · by {s.submitted_by_type} · {new Date(s.updated_at).toLocaleString()}
                </p>
                {s.error && <p className="truncate text-xs text-red-600">{s.error}</p>}
              </div>
              <div className="flex flex-col items-end gap-1">
                <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${st.tone}`}>{st.label}</span>
                {s.ai_cost_usd != null && <span className="text-[10px] text-gray-400">${Number(s.ai_cost_usd).toFixed(3)}</span>}
              </div>
            </Link>
          );
        })}
      </div>
    </div>
  );
}

export function ProductPoolDetailPage() {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const [sub, setSub] = useState<any>(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [formKey, setFormKey] = useState(0);
  const loadOnce = useCallback((sid: string) => load(sid).then((s) => (setSub(s), s)), []);

  const act = async (action: 'requeue' | 'reject') => {
    if (action === 'reject' && !note.trim()) return setError('Write the reason first: the vendor will see it.');
    setBusy(action);
    setError('');
    try {
      await call({ action, id, note, reason: note });
      setNote('');
      setFormKey((k) => k + 1);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy('');
    }
  };

  const canRequeue = sub && ['submitted', 'queued', 'processing_failed', 'ready_for_review'].includes(sub.status);
  const canReject = sub && !['incomplete', 'published', 'rejected'].includes(sub.status);

  return (
    <div className="max-w-3xl space-y-4 p-4">
      <button onClick={() => navigate('/admin/product-pool')} className="flex items-center gap-1 text-sm text-gray-600">
        <ArrowLeft className="h-4 w-4" /> Product Pool
      </button>
      <h1 className="text-xl font-bold">{sub?.product?.name || sub?.raw?.name || 'Pool product'}</h1>

      {sub && (sub.product_id || canRequeue || canReject) && (
        <section className="space-y-2 rounded-xl border border-gray-200 bg-white p-4">
          {sub.product_id && (
            <p className="text-sm">
              Agent's draft: <Link className="font-medium text-purple-700 underline" to={`/admin/products/upload?id=${sub.product_id}`}>{sub.product?.name}</Link>{' '}
              <span className="text-gray-500">({sub.product?.status}) — review and publish it in Product Moderation.</span>
            </p>
          )}
          {sub.error && sub.status !== 'rejected' && <p className="text-sm text-red-600">Last error: {sub.error}</p>}
          {sub.ai_cost_usd != null && <p className="text-xs text-gray-500">AI cost so far: ${Number(sub.ai_cost_usd).toFixed(3)}</p>}
          {(canRequeue || canReject) && (
            <>
              <textarea
                className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm"
                rows={2}
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="Instruction for the agent, or the reason for rejecting (the vendor sees it)"
              />
              <div className="flex gap-2">
                {canRequeue && (
                  <button disabled={!!busy} onClick={() => act('requeue')} className="flex items-center gap-1.5 rounded-lg border border-gray-300 px-3 py-2 text-sm">
                    <RotateCcw className="h-4 w-4" /> {busy === 'requeue' ? 'Sending…' : 'Send back to the agent'}
                  </button>
                )}
                {canReject && (
                  <button disabled={!!busy} onClick={() => act('reject')} className="flex items-center gap-1.5 rounded-lg border border-red-300 px-3 py-2 text-sm text-red-700">
                    <XCircle className="h-4 w-4" /> {busy === 'reject' ? 'Rejecting…' : 'Reject'}
                  </button>
                )}
              </div>
            </>
          )}
          {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
        </section>
      )}

      <PoolProductForm
        key={formKey}
        id={id}
        load={loadOnce}
        call={call}
        onSent={() => navigate('/admin/product-pool')}
        onDeleted={() => navigate('/admin/product-pool')}
      />
    </div>
  );
}
