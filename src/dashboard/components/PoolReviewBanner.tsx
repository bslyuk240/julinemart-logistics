/**
 * Shown on the product edit page when the draft was written by the Skola agent from a Product Pool
 * submission: what the vendor sent, what the agent flagged, and a link to the submission.
 * The reviewer publishes from here as usual; the submission follows automatically.
 */
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Bot } from 'lucide-react';
import { poolApi } from '../pages/ProductPool';

export function PoolReviewBanner({ submissionId }: { submissionId: string }) {
  const [s, setS] = useState<any>(null);

  useEffect(() => {
    let live = true;
    poolApi(`?id=${encodeURIComponent(submissionId)}`).then((d) => live && setS(d)).catch(() => {});
    return () => { live = false; };
  }, [submissionId]);

  if (!s) return null;
  const agentNotes = (s.events || []).filter((e: any) => e.actor_type === 'agent' && e.note).slice(-2);
  const answered = (s.clarifications || []).filter((c: any) => c.answered_at);
  const raw = s.raw || {};

  return (
    <section className="mb-6 rounded-xl border border-purple-200 bg-purple-50 p-4 text-sm space-y-2">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <p className="flex items-center gap-2 font-semibold text-purple-900">
          <Bot className="w-4 h-4" /> Written by the Skola agent from {s.reference} ({s.vendor?.store_name || 'vendor'})
        </p>
        <Link to={`/admin/product-pool/${s.id}`} className="text-purple-700 underline">Open submission</Link>
      </div>
      <p className="text-purple-900">
        Check the wording against the photos and what the vendor sent. Prices, stock and options were copied from the submission, not written by the agent.
      </p>
      {raw.notes && <p className="text-gray-700"><span className="font-medium">Vendor's notes:</span> {raw.notes}</p>}
      {answered.length > 0 && (
        <ul className="text-gray-700 list-disc pl-5">
          {answered.map((c: any) => <li key={c.id}><span className="font-medium">{c.question}</span> — {c.answer}</li>)}
        </ul>
      )}
      {agentNotes.map((e: any, i: number) => <p key={i} className="text-gray-700"><span className="font-medium">Agent:</span> {e.note}</p>)}
      {s.ai_cost_usd != null && <p className="text-xs text-gray-500">AI cost: ${Number(s.ai_cost_usd).toFixed(3)}</p>}
    </section>
  );
}
