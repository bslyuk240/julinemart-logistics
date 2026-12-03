/**
 * API client for JLO Netlify functions.
 * All vendor endpoints require a Supabase JWT in the Authorization header.
 */
import { supabase } from './supabase';

const JLO_BASE = (import.meta.env.VITE_JLO_API_URL as string || '').replace(/\/$/, '');

async function getToken(): Promise<string> {
  const { data } = await supabase.auth.getSession();
  return data.session?.access_token || '';
}

type VendorCampaignRow = {
  id: string;
  slug: string;
  public_title: string;
  status: string;
  approval_status: string | null;
  review_notes?: string | null;
  storefront_url?: string;
};

async function request<T>(
  path: string,
  options: RequestInit = {}
): Promise<T> {
  const token = await getToken();
  const url = `${JLO_BASE}/.netlify/functions/${path}`;
  const res = await fetch(url, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      ...(options.headers || {}),
    },
  });
  const json = await res.json();
  if (!res.ok || !json.success) throw new Error(json.error || `HTTP ${res.status}`);
  return json.data as T;
}

async function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => {
      const res = r.result as string;
      resolve(res.includes(',') ? res.split(',')[1]! : res);
    };
    r.onerror = () => reject(new Error('Could not read file'));
    r.readAsDataURL(file);
  });
}

export const api = {
  getProfile:    ()              => request<any>('vendor-profile'),
  updateProfile: (body: object)  => request<any>('vendor-profile', { method: 'PUT', body: JSON.stringify(body) }),

  /** Server-side Storage upload (service role) — avoids client Storage RLS 400 errors */
  uploadBranding: async (kind: 'logo' | 'banner', file: File): Promise<string> => {
    const token = await getToken();
    const file_base64 = await fileToBase64(file);
    const res = await fetch(`${JLO_BASE}/.netlify/functions/vendor-branding-upload`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        kind,
        file_base64,
        content_type: file.type || 'image/jpeg',
      }),
    });
    const json = await res.json();
    if (!res.ok || !json.success) throw new Error(json.error || 'Upload failed');
    return (json.data as { publicUrl: string }).publicUrl;
  },

  getStats:      ()              => request<any>('vendor-stats'),

  getProducts:   (params?: Record<string, string>) => {
    const qs = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`vendor-my-products${qs}`);
  },

  getOrders: (params?: Record<string, string>) => {
    const qs = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`vendor-my-orders${qs}`);
  },
  getOrder: (id: string) => request<any>(`vendor-my-orders?id=${id}`),

  updateReservation: (orderId: string, action: 'ready' | 'collected') =>
    request<{ order_id: string; reservation_status: string }>('vendor-reservation', {
      method: 'POST',
      body: JSON.stringify({ order_id: orderId, action }),
    }),

  getEarnings: (period?: string) => {
    const qs = period ? `?period=${period}` : '';
    return request<any>(`vendor-earnings${qs}`);
  },

  getProductMeta: (type: 'categories' | 'tags') =>
    request<unknown[]>(`vendor-product-meta?type=${type}`),

  /** Next CAT-VEN-### style SKU — same DB-wide sequence as JLO admin (service-backed). */
  suggestNextSku: (body: { prefix: string; extra_skus?: string[] }) =>
    request<{ max_suffix: number; next_suffix: number; next_sku: string }>('product-sku-next', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  upsertProduct: (body: object, id?: string) => {
    const qs = id ? `?id=${id}` : '';
    return request<unknown>(`vendor-product-upsert${qs}`, {
      method: id ? 'PUT' : 'POST',
      body: JSON.stringify(body),
    });
  },

  draftProductWithAi: (body: {
    name: string;
    short_description: string;
    description: string;
    category_names: string[];
    image_urls: string[];
  }) =>
    request<{
      suggested_name: string;
      short_description_html: string;
      full_description_html: string;
      seo_title: string;
      seo_description: string;
      used_image_count: number;
    }>('vendor-ai-product-draft', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  deleteProduct: (id: string) =>
    request<unknown>(`vendor-product-upsert?id=${id}`, { method: 'DELETE' }),

  /** All reviews for this vendor's products (every status). */
  getVendorProductReviews: async (params?: Record<string, string>) => {
    const token = await getToken();
    const qs = params ? '?' + new URLSearchParams(params).toString() : '';
    const url = `${JLO_BASE}/.netlify/functions/vendor-product-reviews${qs}`;
    const res = await fetch(url, {
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    });
    const json = await res.json();
    if (!res.ok || !json.success) {
      throw new Error(json.error || `HTTP ${res.status}`);
    }
    return json as {
      success: boolean;
      data: Array<{
        id: string;
        created_at: string;
        rating: number;
        body: string;
        status: string;
        reviewer_name: string;
        reviewer_email: string;
        woo_product_id: number | null;
        products?: { name: string; slug: string } | null;
      }>;
      meta: { page: number; per_page: number; total: number; total_pages: number };
    };
  },

  getReturns: (params?: Record<string, string>) => {
    const qs = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any[]>(`vendor-returns${qs}`);
  },

  confirmReturnReceipt: (shipmentId: string) =>
    request<{ status: string }>('vendor-returns', {
      method: 'POST',
      body: JSON.stringify({ action: 'confirm-receipt', shipment_id: shipmentId }),
    }),

  inspectReturn: (
    returnRequestId: string,
    decision: 'approve' | 'reject',
    inspectionNotes?: string,
    rejectionReason?: string,
  ) =>
    request<{ status: string }>('vendor-returns', {
      method: 'POST',
      body: JSON.stringify({
        action: 'inspect',
        return_request_id: returnRequestId,
        decision,
        inspection_notes: inspectionNotes || undefined,
        rejection_reason: rejectionReason || undefined,
      }),
    }),

  getWithdrawals:     ()             => request<any[]>('vendor-withdrawals'),
  requestWithdrawal:  (body: object) => request<any>('vendor-withdrawals', { method: 'POST', body: JSON.stringify(body) }),
  updateWithdrawal:   (id: string, body: object) =>
    request<any>(`vendor-withdrawals/${id}`, { method: 'PUT', body: JSON.stringify(body) }),

  getCampaigns: () => request<VendorCampaignRow[]>('vendor-campaigns'),
  createCampaign: (body: object) =>
    request<{ message?: string }>('vendor-campaigns', { method: 'POST', body: JSON.stringify(body) }),
  updateCampaign: (body: object) =>
    request<{ message?: string }>('vendor-campaigns', { method: 'PUT', body: JSON.stringify(body) }),

  getProductCustomisation: (productId: string) =>
    request<unknown | null>(`vendor-product-customisation?product_id=${productId}`),

  saveProductCustomisation: (productId: string, body: object) =>
    request<unknown>(`vendor-product-customisation?product_id=${productId}`, {
      method: 'PUT',
      body: JSON.stringify(body),
    }),

  deleteProductCustomisation: (productId: string) =>
    request<unknown>(`vendor-product-customisation?product_id=${productId}`, { method: 'DELETE' }),

  /** "Send to pool": basic info + photos for a Skola agent to write up as a draft. */
  getPoolSubmissions: (status?: string) =>
    request<{ items: any[]; count: number }>(`vendor-product-submissions${status ? `?status=${encodeURIComponent(status)}` : ''}`),
  getPoolSubmission: (id: string) => request<any>(`vendor-product-submissions?id=${encodeURIComponent(id)}`),
  poolAction: (body: Record<string, unknown>) =>
    request<any>('vendor-product-submissions', { method: 'POST', body: JSON.stringify(body) }),

  getCustomOrders: () => request<any[]>('vendor-custom-orders'),

  updateCustomOrder: (specId: string, body: object) =>
    request<unknown>('vendor-custom-orders', {
      method: 'PATCH',
      body: JSON.stringify({ spec_id: specId, ...body }),
    }),
};
