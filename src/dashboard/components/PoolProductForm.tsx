/**
 * The short "Send to pool" form: just what the Skola agent needs to write a full listing.
 * The same component lives in the vendor portal (vendor-portal/src/components/PoolProductForm.tsx)
 * and here for staff Quick Submit — keep the two in step. Only the supabase import differs.
 * shortcut: duplicated across the two Vite apps; extract a shared package if a third copy appears.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Camera, Loader2, Send, Star, Trash2, X, Plus } from 'lucide-react';
import { supabase } from '../contexts/AuthContext';

type Call = (body: Record<string, unknown>) => Promise<any>;
type Attr = { name: string; value: string };
type Variation = {
  attributes: Attr[];
  regular_price: number | null;
  sale_price: number | null;
  cost_price: number | null;
  sku?: string;
  manage_stock: boolean;
  stock_quantity: number | null;
  stock_status?: string;
  image_id: string | null;
};
type Photo = { id: string; url: string | null; is_main: boolean; upload_status: string; position: number };

export const POOL_STATUS: Record<string, { label: string; tone: string }> = {
  incomplete: { label: 'Not sent yet', tone: 'bg-gray-100 text-gray-700' },
  submitted: { label: 'Sent', tone: 'bg-blue-100 text-blue-700' },
  queued: { label: 'Waiting for the team', tone: 'bg-blue-100 text-blue-700' },
  ai_processing: { label: 'Being written up', tone: 'bg-purple-100 text-purple-700' },
  awaiting_information: { label: 'Question for you', tone: 'bg-orange-100 text-orange-700' },
  ready_for_review: { label: 'In review', tone: 'bg-yellow-100 text-yellow-800' },
  changes_requested: { label: 'Being revised', tone: 'bg-purple-100 text-purple-700' },
  processing_failed: { label: 'Needs the team', tone: 'bg-red-100 text-red-700' },
  approved: { label: 'Approved', tone: 'bg-green-100 text-green-700' },
  published: { label: 'Live', tone: 'bg-green-100 text-green-700' },
  rejected: { label: 'Not accepted', tone: 'bg-red-100 text-red-700' },
};

const vKey = (attrs: Attr[]) =>
  attrs.map((a) => `${a.name.trim().toLowerCase()}=${a.value.trim().toLowerCase()}`).sort().join('|');
function combosOf(attrs: { name: string; options: string[] }[]): Attr[][] {
  const lists = attrs.map((a) => ({ name: a.name.trim(), values: [...new Set(a.options.map((o) => o.trim()).filter(Boolean))] })).filter((a) => a.name && a.values.length);
  if (!lists.length) return [];
  return lists.reduce<Attr[][]>((acc, a) => acc.flatMap((c) => a.values.map((v) => [...c, { name: a.name, value: v }])), [[]]);
}
const splitOptions = (s: string) => s.split(',');
const num = (s: string) => (s.trim() === '' ? null : Math.max(0, Number(s)) || 0);
const str = (n: number | null | undefined) => (n == null ? '' : String(n));

/** Phone photos are often 5–10 MB; shrink big ones before upload to save the vendor's data. */
async function shrink(file: File): Promise<Blob> {
  if (file.size < 1_500_000) return file;
  try {
    const bmp = await createImageBitmap(file);
    const scale = Math.min(1, 2000 / Math.max(bmp.width, bmp.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bmp.width * scale);
    canvas.height = Math.round(bmp.height * scale);
    canvas.getContext('2d')!.drawImage(bmp, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/jpeg', 0.85));
    return blob && blob.size < file.size ? blob : file;
  } catch {
    return file; // e.g. HEIC the browser cannot decode: the server will say so
  }
}

export default function PoolProductForm({
  id,
  load,
  call,
  onSent,
  onDeleted,
}: {
  id: string;
  load: (id: string) => Promise<any>;
  call: Call;
  onSent: () => void;
  onDeleted: () => void;
}) {
  const [sub, setSub] = useState<any>(null);
  const [type, setType] = useState<'simple' | 'variable'>('simple');
  const [raw, setRaw] = useState<Record<string, any>>({});
  const [attrs, setAttrs] = useState<{ name: string; options: string }[]>([]);
  const [variations, setVariations] = useState<Variation[]>([]);
  const [photos, setPhotos] = useState<Photo[]>([]);
  const [skipped, setSkipped] = useState<Set<string>>(new Set());
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [uploading, setUploading] = useState(0);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const apply = useCallback((s: any) => {
    setSub(s);
    setType(s.type);
    setRaw(s.raw || {});
    setAttrs((s.raw?.attributes || []).map((a: any) => ({ name: a.name, options: a.options.join(', ') })));
    setVariations(s.raw?.variations || []);
    // Combinations the submitter left out were unticked on purpose.
    const saved = new Set((s.raw?.variations || []).map((v: Variation) => vKey(v.attributes)));
    setSkipped(saved.size ? new Set(combosOf(s.raw?.attributes || []).map(vKey).filter((k) => !saved.has(k))) : new Set());
    setPhotos((s.photos || []).filter((p: Photo) => p.upload_status === 'uploaded'));
  }, []);

  useEffect(() => {
    let live = true;
    load(id).then((s) => live && apply(s)).catch((e) => live && setError(e.message));
    return () => { live = false; };
  }, [id, load, apply]);

  const editable = sub && ['incomplete', 'awaiting_information'].includes(sub.status);
  const set = (k: string, v: unknown) => setRaw((r) => ({ ...r, [k]: v }));

  // Variation rows follow the option lists: new combinations appear, old ones keep their prices.
  const combos = useMemo(() => combosOf(attrs.map((a) => ({ name: a.name, options: splitOptions(a.options) }))), [attrs]);

  const rows = useMemo(() => {
    const byKey = new Map(variations.map((v) => [vKey(v.attributes), v]));
    return combos.slice(0, 100).map(
      (c) => byKey.get(vKey(c)) ?? { attributes: c, regular_price: null, sale_price: null, cost_price: null, manage_stock: true, stock_quantity: null, image_id: null },
    );
  }, [combos, variations]);

  const setRow = (key: string, patch: Partial<Variation>) =>
    setVariations(() => rows.map((r) => (vKey(r.attributes) === key ? { ...r, ...patch } : r)));

  const body = () => ({
    type,
    raw:
      type === 'variable'
        ? {
            ...raw,
            attributes: attrs.map((a) => ({ name: a.name, options: a.options.split(',').map((o) => o.trim()).filter(Boolean) })),
            variations: rows.filter((r) => !skipped.has(vKey(r.attributes))),
          }
        : raw,
    photos: photos.map((p) => ({ id: p.id, is_main: p.is_main })),
  });

  const run = async (label: string, fn: () => Promise<void>) => {
    setBusy(label);
    setError('');
    setNotice('');
    try {
      await fn();
    } catch (e: any) {
      setError(e.message || 'Something went wrong');
    } finally {
      setBusy('');
    }
  };

  const save = () => run('save', async () => {
    apply(await call({ action: 'update', id, ...body() }));
    setNotice('Saved. You can come back and send it later.');
  });

  const send = () => run('send', async () => {
    apply(await call({ action: 'update', id, ...body() }));
    if (sub.status === 'awaiting_information') {
      await call({ action: 'answer', id, answers: Object.entries(answers).map(([cid, answer]) => ({ id: cid, answer })) });
    } else {
      await call({ action: 'submit', id });
    }
    onSent();
  });

  const remove = () => {
    if (!confirm('Delete this unsent product and its photos?')) return;
    run('delete', async () => {
      await call({ action: 'delete', id });
      onDeleted();
    });
  };

  const addPhotos = async (files: FileList | null) => {
    if (!files?.length) return;
    setError('');
    for (const file of Array.from(files)) {
      setUploading((n) => n + 1);
      try {
        const blob = await shrink(file);
        const contentType = blob.type || file.type;
        const start = await call({ action: 'photo_start', id, content_type: contentType });
        let upErr: any = null;
        for (let attempt = 0; attempt < 3; attempt++) {
          ({ error: upErr } = await supabase.storage.from(start.bucket).uploadToSignedUrl(start.path, start.token, blob, { contentType }));
          if (!upErr) break;
          await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
        }
        if (upErr) throw new Error(`Upload failed for ${file.name}. Check your connection and try again.`);
        await call({ action: 'photo_confirm', id, image_id: start.image_id });
      } catch (e: any) {
        setError(e.message);
      } finally {
        setUploading((n) => n - 1);
      }
    }
    const fresh = await load(id).catch(() => null); // refresh photos only, keep unsaved typing
    if (fresh) setPhotos(fresh.photos.filter((p: Photo) => p.upload_status === 'uploaded'));
  };

  const deletePhoto = (pid: string) => run('photo', async () => {
    await call({ action: 'photo_delete', id, image_id: pid });
    setPhotos((ps) => {
      const left = ps.filter((p) => p.id !== pid);
      if (left.length && !left.some((p) => p.is_main)) left[0] = { ...left[0], is_main: true };
      return left;
    });
  });

  if (!sub) {
    return error ? <p className="text-red-600 text-sm">{error}</p> : <Loader2 className="w-6 h-6 animate-spin text-gray-400 mx-auto my-12" />;
  }

  const st = POOL_STATUS[sub.status] || { label: sub.status, tone: 'bg-gray-100 text-gray-700' };
  const field = 'w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-purple-500 disabled:bg-gray-50';
  const label = 'block text-xs font-medium text-gray-600 mb-1';
  const openQuestions = (sub.clarifications || []).filter((c: any) => !c.answered_at);
  const unanswered = openQuestions.some((c: any) => !answers[c.id]?.trim());

  return (
    <div className="space-y-4 pb-28">
      <div className="flex items-center gap-2 flex-wrap">
        <span className="text-xs text-gray-500">{sub.reference}</span>
        <span className={`text-xs font-medium px-2 py-0.5 rounded-full ${st.tone}`}>{st.label}</span>
        {sub.vendor?.store_name && <span className="text-xs text-gray-500">· {sub.vendor.store_name}</span>}
      </div>

      {sub.status === 'rejected' && sub.error && (
        <div className="rounded-xl bg-red-50 border border-red-200 p-3 text-sm text-red-700">{sub.error}</div>
      )}

      {openQuestions.length > 0 && (
        <section className="rounded-xl border border-orange-200 bg-orange-50 p-4 space-y-3">
          <h2 className="font-semibold text-sm text-orange-800">The team needs a little more information</h2>
          {openQuestions.map((c: any) => (
            <div key={c.id}>
              <p className="text-sm text-gray-800 mb-1">{c.question}</p>
              <textarea
                className={field}
                rows={2}
                value={answers[c.id] || ''}
                onChange={(e) => setAnswers((a) => ({ ...a, [c.id]: e.target.value }))}
                placeholder="Your answer"
              />
            </div>
          ))}
          <p className="text-xs text-orange-700">You can also correct the details below before sending your answers.</p>
        </section>
      )}

      <fieldset disabled={!editable || !!busy} className="space-y-4">
        <section className="rounded-xl border border-gray-200 bg-white p-4 space-y-3">
          <h2 className="font-semibold text-sm">Photos</h2>
          <p className="text-xs text-gray-500">Clear photos on a plain background work best. Up to 15. Tap the star to choose the main photo.</p>
          <div className="grid grid-cols-3 sm:grid-cols-5 gap-2">
            {photos.map((p, i) => (
              <div key={p.id} className="relative aspect-square rounded-lg overflow-hidden bg-gray-100">
                {p.url && <img src={p.url} alt={`Photo ${i + 1}`} className="w-full h-full object-cover" />}
                <button
                  type="button"
                  aria-label="Use as main photo"
                  onClick={() => setPhotos((ps) => ps.map((x) => ({ ...x, is_main: x.id === p.id })))}
                  className={`absolute top-1 left-1 rounded-full p-1 ${p.is_main ? 'bg-yellow-400 text-white' : 'bg-white/80 text-gray-500'}`}
                >
                  <Star className="w-3.5 h-3.5" />
                </button>
                <button type="button" aria-label="Remove photo" onClick={() => deletePhoto(p.id)} className="absolute top-1 right-1 rounded-full p-1 bg-white/80 text-red-600">
                  <X className="w-3.5 h-3.5" />
                </button>
                <span className="absolute bottom-1 left-1 text-[10px] bg-black/50 text-white rounded px-1">{i + 1}</span>
              </div>
            ))}
            {photos.length < 15 && editable && (
              <label className="aspect-square rounded-lg border-2 border-dashed border-gray-300 flex flex-col items-center justify-center text-gray-500 text-xs cursor-pointer hover:border-purple-400">
                {uploading ? <Loader2 className="w-6 h-6 animate-spin" /> : <Camera className="w-6 h-6" />}
                <span className="mt-1">{uploading ? `Uploading ${uploading}…` : 'Add photos'}</span>
                <input type="file" accept="image/jpeg,image/png,image/webp" multiple className="hidden" onChange={(e) => { addPhotos(e.target.files); e.target.value = ''; }} />
              </label>
            )}
          </div>
        </section>

        <section className="rounded-xl border border-gray-200 bg-white p-4 space-y-3">
          <h2 className="font-semibold text-sm">About the product</h2>
          <div>
            <label className={label}>Product name *</label>
            <input className={field} value={raw.name || ''} onChange={(e) => set('name', e.target.value)} placeholder="e.g. Men's leather loafers" />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className={label}>Brand</label>
              <input className={field} value={raw.brand || ''} onChange={(e) => set('brand', e.target.value)} />
            </div>
            <div>
              <label className={label}>Condition</label>
              <select className={field} value={raw.condition || ''} onChange={(e) => set('condition', e.target.value)}>
                <option value="">—</option>
                <option value="new">New</option>
                <option value="used">Used</option>
                <option value="refurbished">Refurbished</option>
              </select>
            </div>
          </div>
          <div>
            <label className={label}>Anything the writer should know</label>
            <textarea className={field} rows={3} value={raw.notes || ''} onChange={(e) => set('notes', e.target.value)} placeholder="Size, material, what's in the box, who it's for…" />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className={label}>Weight (kg)</label>
              <input className={field} inputMode="decimal" value={str(raw.weight)} onChange={(e) => set('weight', num(e.target.value))} />
            </div>
            <label className="flex items-end gap-2 text-sm pb-2">
              <input type="checkbox" checked={!!raw.ships_from_abroad} onChange={(e) => set('ships_from_abroad', e.target.checked)} />
              Ships from abroad
            </label>
          </div>
        </section>

        <section className="rounded-xl border border-gray-200 bg-white p-4 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="font-semibold text-sm">Price and stock</h2>
            {sub.status === 'incomplete' && (
              <div className="flex rounded-lg border border-gray-300 overflow-hidden text-xs">
                {(['simple', 'variable'] as const).map((t) => (
                  <button key={t} type="button" onClick={() => setType(t)} className={`px-3 py-1.5 ${type === t ? 'bg-purple-600 text-white' : 'bg-white text-gray-600'}`}>
                    {t === 'simple' ? 'One item' : 'Has options'}
                  </button>
                ))}
              </div>
            )}
          </div>

          {type === 'simple' ? (
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className={label}>Selling price (₦) *</label>
                <input className={field} inputMode="decimal" value={str(raw.regular_price)} onChange={(e) => set('regular_price', num(e.target.value))} />
              </div>
              <div>
                <label className={label}>Sale price (₦)</label>
                <input className={field} inputMode="decimal" value={str(raw.sale_price)} onChange={(e) => set('sale_price', num(e.target.value))} />
              </div>
              <div>
                <label className={label}>Your cost (₦, private)</label>
                <input className={field} inputMode="decimal" value={str(raw.cost_price)} onChange={(e) => set('cost_price', num(e.target.value))} />
              </div>
              <div>
                <label className={label}>Quantity in stock</label>
                <input
                  className={field}
                  inputMode="numeric"
                  value={str(raw.stock_quantity)}
                  onChange={(e) => setRaw((r) => ({ ...r, manage_stock: e.target.value.trim() !== '', stock_quantity: num(e.target.value) }))}
                />
              </div>
            </div>
          ) : (
            <div className="space-y-3">
              {attrs.map((a, i) => (
                <div key={i} className="flex gap-2 items-start">
                  <input className={`${field} w-28`} placeholder="Colour" value={a.name} onChange={(e) => setAttrs((as) => as.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))} />
                  <input className={field} placeholder="Black, Brown, Navy" value={a.options} onChange={(e) => setAttrs((as) => as.map((x, j) => (j === i ? { ...x, options: e.target.value } : x)))} />
                  <button type="button" aria-label="Remove option" onClick={() => setAttrs((as) => as.filter((_, j) => j !== i))} className="p-2 text-gray-400 hover:text-red-600">
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              ))}
              {attrs.length < 5 && (
                <button type="button" onClick={() => setAttrs((as) => [...as, { name: '', options: '' }])} className="text-sm text-purple-700 flex items-center gap-1">
                  <Plus className="w-4 h-4" /> Add an option (colour, size…)
                </button>
              )}
              {rows.length > 0 && <p className="text-xs text-gray-500">Price each one you have. Untick the ones you don't stock.</p>}
              <div className="space-y-2">
                {rows.map((r) => {
                  const k = vKey(r.attributes);
                  const off = skipped.has(k);
                  return (
                    <div key={k} className={`rounded-lg border p-2 ${off ? 'opacity-50' : ''}`}>
                      <label className="flex items-center gap-2 text-sm font-medium mb-2">
                        <input
                          type="checkbox"
                          checked={!off}
                          onChange={() => setSkipped((s) => { const n = new Set(s); if (off) n.delete(k); else n.add(k); return n; })}
                        />
                        {r.attributes.map((x) => x.value).join(' / ')}
                      </label>
                      {!off && (
                        <div className="grid grid-cols-3 gap-2">
                          <input className={field} inputMode="decimal" placeholder="Price ₦ *" value={str(r.regular_price)} onChange={(e) => setRow(k, { regular_price: num(e.target.value) })} />
                          <input className={field} inputMode="decimal" placeholder="Sale ₦" value={str(r.sale_price)} onChange={(e) => setRow(k, { sale_price: num(e.target.value) })} />
                          <input className={field} inputMode="numeric" placeholder="Qty" value={str(r.stock_quantity)} onChange={(e) => setRow(k, { manage_stock: e.target.value.trim() !== '', stock_quantity: num(e.target.value) })} />
                          {photos.length > 0 && (
                            <select className={`${field} col-span-3`} value={r.image_id || ''} onChange={(e) => setRow(k, { image_id: e.target.value || null })}>
                              <option value="">Photo for this option (optional)</option>
                              {photos.map((p, i) => <option key={p.id} value={p.id}>Photo {i + 1}</option>)}
                            </select>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </section>
      </fieldset>

      {sub.product && (
        <p className="text-sm text-gray-600">Draft listing: <span className="font-medium">{sub.product.name}</span> ({sub.product.status})</p>
      )}

      {(sub.events || []).length > 0 && (
        <details className="text-xs text-gray-500">
          <summary className="cursor-pointer">History</summary>
          <ul className="mt-2 space-y-1">
            {sub.events.map((e: any, i: number) => (
              <li key={i}>{new Date(e.created_at).toLocaleString()} · {POOL_STATUS[e.to_status]?.label || e.to_status}{e.note ? ` — ${e.note}` : ''}</li>
            ))}
          </ul>
        </details>
      )}

      {error && <div role="alert" className="rounded-xl bg-red-50 border border-red-200 p-3 text-sm text-red-700">{error}</div>}
      {notice && <div className="rounded-xl bg-green-50 border border-green-200 p-3 text-sm text-green-700">{notice}</div>}

      {editable && (
        <div className="fixed bottom-16 lg:bottom-0 inset-x-0 z-40 bg-white border-t border-gray-200 p-3 flex gap-2 lg:pl-64">
          {sub.status === 'incomplete' && (
            <button type="button" onClick={remove} disabled={!!busy} className="p-2.5 rounded-xl border border-gray-300 text-red-600" aria-label="Delete">
              <Trash2 className="w-5 h-5" />
            </button>
          )}
          <button type="button" onClick={save} disabled={!!busy || uploading > 0} className="flex-1 rounded-xl border border-gray-300 py-2.5 text-sm font-medium">
            {busy === 'save' ? 'Saving…' : 'Save for later'}
          </button>
          <button type="button" onClick={send} disabled={!!busy || uploading > 0 || unanswered} className="flex-[2] rounded-xl bg-purple-600 text-white py-2.5 text-sm font-semibold flex items-center justify-center gap-2">
            {busy === 'send' ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
            {sub.status === 'awaiting_information' ? 'Send answers' : 'Send to pool'}
          </button>
        </div>
      )}
    </div>
  );
}
