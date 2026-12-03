/**
 * "Send to pool": for a vendor who has no time for a full listing. They send photos, a name and
 * prices; a Skola agent writes the listing as a draft and JulineMart staff review it.
 */
import { useCallback, useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft, Inbox, Loader2, Plus } from 'lucide-react';
import { api } from '../lib/api';
import PoolProductForm, { POOL_STATUS } from '../components/PoolProductForm';

export function PoolProductEdit() {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const load = useCallback((sid: string) => api.getPoolSubmission(sid), []);
  return (
    <div className="space-y-4 max-w-3xl">
      <button onClick={() => navigate('/products/pool')} className="flex items-center gap-1 text-sm text-gray-600">
        <ArrowLeft className="w-4 h-4" /> Pool products
      </button>
      <h1 className="text-xl font-bold text-gray-900">Send to pool</h1>
      <p className="text-sm text-gray-500">
        Give us the basics and the JulineMart team writes the full listing for you. You'll see it here once it's ready, and we may ask you a question first.
      </p>
      <PoolProductForm
        id={id}
        load={load}
        call={api.poolAction}
        onSent={() => navigate('/products/pool', { state: { sent: true } })}
        onDeleted={() => navigate('/products/pool')}
      />
    </div>
  );
}

export default function PoolProducts() {
  const navigate = useNavigate();
  const [items, setItems] = useState<any[] | null>(null);
  const [error, setError] = useState('');
  const [creating, setCreating] = useState(false);

  useEffect(() => {
    api.getPoolSubmissions().then((d) => setItems(d.items)).catch((e) => setError(e.message));
  }, []);

  const start = async () => {
    setCreating(true);
    try {
      const s = await api.poolAction({ action: 'create', type: 'simple' });
      navigate(`/products/pool/${s.id}`);
    } catch (e: any) {
      setError(e.message);
      setCreating(false);
    }
  };

  return (
    <div className="space-y-4">
      <button onClick={() => navigate('/products')} className="flex items-center gap-1 text-sm text-gray-600">
        <ArrowLeft className="w-4 h-4" /> My products
      </button>
      <div className="flex items-center justify-between gap-3">
        <h1 className="text-xl font-bold text-gray-900">Pool products</h1>
        <button onClick={start} disabled={creating} className="flex items-center gap-1.5 bg-primary-600 hover:bg-primary-700 text-white text-sm font-semibold px-4 py-2 rounded-xl">
          {creating ? <Loader2 className="w-4 h-4 animate-spin" /> : <Plus className="w-4 h-4" />} Send a product
        </button>
      </div>
      <p className="text-sm text-gray-500">No time for a full listing? Send photos and prices, and the team writes it up for you.</p>

      {error && <div className="card text-red-600 text-sm">{error}</div>}
      {!items && !error && <Loader2 className="w-6 h-6 animate-spin text-gray-400 mx-auto my-12" />}
      {items?.length === 0 && (
        <div className="card text-center py-12 text-gray-400">
          <Inbox className="w-10 h-10 mx-auto mb-2 opacity-40" />
          <p className="font-medium">Nothing sent yet</p>
        </div>
      )}
      <div className="space-y-2">
        {items?.map((s) => {
          const st = POOL_STATUS[s.status] || { label: s.status, tone: 'bg-gray-100 text-gray-700' };
          return (
            <button key={s.id} onClick={() => navigate(`/products/pool/${s.id}`)} className="card w-full flex items-center gap-3 text-left p-3">
              {s.thumbnail_url
                ? <img src={s.thumbnail_url} alt="" className="w-14 h-14 rounded-lg object-cover flex-shrink-0" />
                : <div className="w-14 h-14 rounded-lg bg-gray-100 flex-shrink-0" />}
              <div className="flex-1 min-w-0">
                <p className="font-medium text-sm text-gray-900 truncate">{s.product?.name || s.name || 'Untitled product'}</p>
                <p className="text-xs text-gray-500">{s.reference} · {new Date(s.updated_at).toLocaleDateString()}</p>
              </div>
              <span className={`text-[11px] font-medium px-2 py-0.5 rounded-full flex-shrink-0 ${st.tone}`}>
                {s.open_questions ? 'Question for you' : st.label}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
