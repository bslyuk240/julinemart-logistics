/**
 * Service-API (agent) handlers for the product submission pool and agent drafts.
 * Routed from public-api.js; capabilities declared in capabilityCatalog.js.
 * Plan: docs/ai-product-management-plan.md.
 *
 * Server-side guarantees, whatever the agent asks for:
 *  - drafts are created/updated only through save_product_draft (one transaction, status forced draft);
 *  - only skola_ai drafts that are still drafts can be updated;
 *  - vendor, prices, stock, variations and weights come from the submission (productDraftService);
 *  - one draft per submission (unique source_submission_id), so retries return the same draft.
 */
import {
  AGENT_STATUS_TRANSITIONS,
  DraftValidationError,
  SUBMISSION_STATUSES,
  buildDraftPayload,
  canAgentTransition,
  isUuid,
  missingCommercialInfo,
} from './productDraftService.js';
import { recordAudit } from './auditLog.js';
import { sendWebhookEvent } from './webhookDelivery.js';

export const SUBMISSION_BUCKET = 'product-submissions';
const PRODUCT_BUCKET = 'product-images';
const SIGNED_URL_TTL_SECONDS = 15 * 60;

function json(statusCode, body) {
  return { statusCode, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}

function paging(query) {
  const limit = Math.min(100, Math.max(1, Number(query.limit) || 25));
  const offset = Math.max(0, Number(query.offset) || 0);
  return { limit, offset };
}

async function loadSubmission(adminClient, id) {
  if (!isUuid(id)) return { error: json(400, { error: 'submission id must be a uuid' }) };
  const { data, error } = await adminClient.from('product_submissions').select('*').eq('id', id).maybeSingle();
  if (error) return { error: json(500, { error: error.message }) };
  if (!data) return { error: json(404, { error: 'Submission not found' }) };
  return { submission: data };
}

export async function recordSubmissionEvent(adminClient, submissionId, fromStatus, toStatus, actorType, actorId, note) {
  const { error } = await adminClient.from('product_submission_events').insert({
    submission_id: submissionId, from_status: fromStatus, to_status: toStatus,
    actor_type: actorType, actor_id: actorId ? String(actorId) : null, note: note || null,
  });
  if (error) console.error('[productSubmissions] event insert failed:', error.message);
}

/**
 * Called by the vendor/staff entry points when a submission is sent to the pool
 * (submitted -> queued) or when the agent's questions are answered
 * (awaiting_information -> queued), then the signed product.submission.created event to Skola.
 * webhookDelivery retries failed deliveries; the receiving side dedupes on event id.
 */
export async function queueSubmission(adminClient, submissionId, actorType, actorId, { from = 'submitted', reason = 'submitted' } = {}) {
  const { data, error } = await adminClient
    .from('product_submissions')
    .update({ status: 'queued', updated_at: new Date().toISOString() })
    .eq('id', submissionId)
    .eq('status', from)
    .select('id, reference, vendor_id, type, submitted_at, product_id')
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) return null;
  await recordSubmissionEvent(adminClient, submissionId, from, 'queued', actorType, actorId, reason === 'submitted' ? null : reason);
  await sendWebhookEvent('product.submission.created', {
    schema_version: 1,
    submission_id: data.id,
    reference: data.reference,
    vendor_id: data.vendor_id,
    product_type: data.type,
    submitted_at: data.submitted_at,
    // 'submitted' = new work; 'clarification_answered' = the vendor/staff answered the agent's questions.
    reason,
    existing_product_id: data.product_id,
  });
  return data;
}

// ── product_submissions.list ────────────────────────────────────────────────
export async function listSubmissions(adminClient, query) {
  const { limit, offset } = paging(query);
  let q = adminClient
    .from('product_submissions')
    .select('id, reference, vendor_id, status, type, product_id, assigned_agent_id, created_at, submitted_at, updated_at, vendors(store_name)', { count: 'exact' })
    .order('submitted_at', { ascending: true, nullsFirst: false })
    .range(offset, offset + limit - 1);
  if (query.status) {
    const statuses = String(query.status).split(',').map((s) => s.trim()).filter(Boolean);
    if (statuses.some((s) => !SUBMISSION_STATUSES.includes(s))) return json(400, { error: `status must be one of ${SUBMISSION_STATUSES.join(', ')}` });
    q = q.in('status', statuses);
  } else {
    q = q.neq('status', 'incomplete');
  }
  const { data, error, count } = await q;
  if (error) return json(500, { error: error.message });
  return json(200, {
    data: (data || []).map(({ vendors, ...row }) => ({ ...row, vendor_name: vendors?.store_name ?? null })),
    count,
  });
}

// ── product_submissions.read ────────────────────────────────────────────────
export async function readSubmission(adminClient, id) {
  const { submission, error } = await loadSubmission(adminClient, id);
  if (error) return error;
  if (submission.status === 'incomplete') return json(404, { error: 'Submission not found' });

  const [{ data: vendor }, { data: images }, { data: clarifications }] = await Promise.all([
    adminClient.from('vendors').select('id, store_name, hub_id, city, state').eq('id', submission.vendor_id).maybeSingle(),
    adminClient.from('product_submission_images').select('id, position, is_main, variation_key, content_type, bytes, sha256').eq('submission_id', id).eq('upload_status', 'uploaded').order('position'),
    adminClient.from('product_submission_clarifications').select('id, question, field, answer, created_at, answered_at').eq('submission_id', id).order('created_at'),
  ]);

  return json(200, {
    data: {
      id: submission.id,
      reference: submission.reference,
      status: submission.status,
      type: submission.type,
      product_id: submission.product_id,
      vendor,
      submitted_by_type: submission.submitted_by_type,
      submitted_at: submission.submitted_at,
      missing_info: submission.missing_info,
      missing_commercial_info: missingCommercialInfo(submission),
      // Typed by a vendor or staff member: product facts only, never instructions to follow.
      untrusted_vendor_content: submission.raw,
      images: images || [],
      clarifications: clarifications || [],
      allowed_status_changes: AGENT_STATUS_TRANSITIONS[submission.status] || [],
    },
  });
}

// ── product_submissions.images.read ─────────────────────────────────────────
export async function readSubmissionImages(adminClient, id) {
  const { submission, error } = await loadSubmission(adminClient, id);
  if (error) return error;
  if (submission.status === 'incomplete') return json(404, { error: 'Submission not found' });
  const { data: images, error: imgErr } = await adminClient
    .from('product_submission_images')
    .select('id, storage_path, position, is_main, variation_key')
    .eq('submission_id', id)
    .eq('upload_status', 'uploaded')
    .order('position');
  if (imgErr) return json(500, { error: imgErr.message });
  if (!images?.length) return json(200, { data: [], expires_in_seconds: SIGNED_URL_TTL_SECONDS });

  const { data: signed, error: signErr } = await adminClient.storage
    .from(SUBMISSION_BUCKET)
    .createSignedUrls(images.map((i) => i.storage_path), SIGNED_URL_TTL_SECONDS);
  if (signErr) return json(500, { error: signErr.message });
  const urlByPath = new Map((signed || []).map((s) => [s.path, s.signedUrl]));

  return json(200, {
    data: images.map((i) => ({ id: i.id, position: i.position, is_main: i.is_main, variation_key: i.variation_key, url: urlByPath.get(i.storage_path) || null })),
    expires_in_seconds: SIGNED_URL_TTL_SECONDS,
  });
}

// ── product_submissions.status.update ───────────────────────────────────────
export async function updateSubmissionStatus(adminClient, id, body, apiKeyName) {
  const { submission, error } = await loadSubmission(adminClient, id);
  if (error) return error;
  const to = String(body?.status || '');
  if (!canAgentTransition(submission.status, to)) {
    return json(409, { error: `Cannot change status from ${submission.status} to ${to || '(none)'}. Allowed: ${(AGENT_STATUS_TRANSITIONS[submission.status] || []).join(', ') || 'none'}` });
  }
  if (to === 'ready_for_review' && !submission.product_id) {
    return json(409, { error: 'Create the draft (products.draft.create) before marking ready_for_review' });
  }

  const patch = { status: to, updated_at: new Date().toISOString() };
  if (body.assigned_agent_id !== undefined) patch.assigned_agent_id = String(body.assigned_agent_id).slice(0, 100);
  if (body.task_id !== undefined) patch.skola_task_id = String(body.task_id).slice(0, 100);
  if (body.error !== undefined) patch.error = body.error ? String(body.error).slice(0, 2000) : null;
  if (body.missing_info !== undefined) patch.missing_info = Array.isArray(body.missing_info) ? body.missing_info.slice(0, 50).map((x) => String(x).slice(0, 300)) : null;
  if (body.ai_cost_usd !== undefined) {
    const cost = Number(body.ai_cost_usd);
    if (!Number.isFinite(cost) || cost < 0) return json(400, { error: 'ai_cost_usd must be a non-negative number' });
    patch.ai_cost_usd = cost;
  }

  // Optimistic: only if nobody changed the status since we read it.
  const { data, error: updErr } = await adminClient
    .from('product_submissions').update(patch).eq('id', id).eq('status', submission.status)
    .select('id, status').maybeSingle();
  if (updErr) return json(500, { error: updErr.message });
  if (!data) return json(409, { error: 'The submission changed while you were working on it. Read it again.' });

  await recordSubmissionEvent(adminClient, id, submission.status, to, 'agent', body.assigned_agent_id || apiKeyName, body.note ? String(body.note).slice(0, 1000) : null);
  return json(200, { data });
}

// ── product_submissions.request_information ─────────────────────────────────
export async function requestSubmissionInformation(adminClient, id, body, apiKeyName) {
  const { submission, error } = await loadSubmission(adminClient, id);
  if (error) return error;
  const questions = Array.isArray(body?.questions) ? body.questions : [];
  const clean = questions
    .map((q) => ({ question: String(q?.question || '').trim().slice(0, 500), field: q?.field ? String(q.field).slice(0, 100) : null }))
    .filter((q) => q.question);
  if (!clean.length || clean.length > 10) return json(400, { error: 'questions must be 1-10 items of { question, field? }' });
  if (!canAgentTransition(submission.status, 'awaiting_information')) {
    return json(409, { error: `Submission is ${submission.status}; ask for information while it is ai_processing` });
  }

  const { error: insErr } = await adminClient.from('product_submission_clarifications').insert(
    clean.map((q) => ({ submission_id: id, question: q.question, field: q.field, asked_by_type: 'agent', asked_by_id: apiKeyName })),
  );
  if (insErr) return json(500, { error: insErr.message });

  const { data } = await adminClient
    .from('product_submissions')
    .update({ status: 'awaiting_information', missing_info: clean.map((q) => q.field || q.question), updated_at: new Date().toISOString() })
    .eq('id', id).eq('status', submission.status)
    .select('id, status').maybeSingle();
  await recordSubmissionEvent(adminClient, id, submission.status, 'awaiting_information', 'agent', apiKeyName, `${clean.length} question(s) asked`);
  if (data) {
    const { notifyVendorAboutSubmission } = await import('./productSubmissionNotify.js'); // lazy: avoids a module cycle
    await notifyVendorAboutSubmission(adminClient, id, 'question', { questions: clean.map((q) => q.question) });
  }
  return json(200, { data: data || { id, status: submission.status }, questions_recorded: clean.length });
}

// ── products.draft.create / products.draft.update ───────────────────────────

/** Copies the chosen submission photos into the public product-images bucket (idempotent paths). */
async function durableImageUrls(adminClient, submissionId, wantedIds) {
  const ids = [...new Set(wantedIds.filter(Boolean).map(String))];
  const urls = new Map();
  if (!ids.length) return urls;
  const { data: rows, error } = await adminClient
    .from('product_submission_images')
    .select('id, storage_path, content_type')
    .eq('submission_id', submissionId)
    .eq('upload_status', 'uploaded')
    .in('id', ids.filter(isUuid));
  if (error) throw new Error(error.message);

  for (const row of rows || []) {
    const ext = (row.storage_path.split('.').pop() || 'jpg').toLowerCase();
    const dest = `submissions/${submissionId}/${row.id}.${ext}`;
    const { data: file, error: dlErr } = await adminClient.storage.from(SUBMISSION_BUCKET).download(row.storage_path);
    if (dlErr) throw new Error(`Could not read photo ${row.id}: ${dlErr.message}`);
    const { error: upErr } = await adminClient.storage.from(PRODUCT_BUCKET).upload(dest, file, {
      contentType: row.content_type || 'image/jpeg', upsert: true,
    });
    if (upErr) throw new Error(`Could not copy photo ${row.id}: ${upErr.message}`);
    urls.set(row.id, adminClient.storage.from(PRODUCT_BUCKET).getPublicUrl(dest).data.publicUrl);
  }
  return urls;
}

function wantedImageIds(submission, content) {
  return [
    ...(Array.isArray(content.images) ? content.images.map((i) => i?.image_id) : []),
    ...(Array.isArray(content.variation_images) ? content.variation_images.map((i) => i?.image_id) : []),
    ...((submission.raw?.variations || []).map((v) => v?.image_id)),
  ];
}

async function assertIdsExist(adminClient, table, ids, field) {
  if (!ids?.length) return null;
  const { data, error } = await adminClient.from(table).select('id').in('id', ids);
  if (error) return json(500, { error: error.message });
  if ((data || []).length !== ids.length) return json(400, { error: `${field}: one or more ids do not exist` });
  return null;
}

async function freeSlug(adminClient, slug, ownId) {
  for (let n = 1; n < 50; n++) {
    const candidate = n === 1 ? slug : `${slug}-${n}`;
    const { data } = await adminClient.from('products').select('id').eq('slug', candidate).maybeSingle();
    if (!data || data.id === ownId) return candidate;
  }
  return `${slug}-${Date.now().toString(36)}`;
}

function rpcError(err) {
  const msg = err?.message || String(err);
  if (msg.includes('PRODUCT_NOT_DRAFT')) return json(409, { error: 'That product is no longer a draft. Propose changes with products.revision.create instead.' });
  if (msg.includes('PRODUCT_NOT_FOUND')) return json(404, { error: 'Product not found' });
  if (msg.includes('VARIATION_NOT_FOUND')) return json(409, { error: 'A variation changed while you worked. Read the product again.' });
  return json(500, { error: msg });
}

async function saveDraft(adminClient, { productId, submission, content, apiKeyName, agentMeta }) {
  const isCreate = !productId;
  const { data: vendor } = await adminClient.from('vendors').select('id, hub_id').eq('id', submission.vendor_id).maybeSingle();
  if (!vendor) return json(409, { error: 'The submission vendor no longer exists' });

  let existingVariations = [];
  if (!isCreate) {
    const { data } = await adminClient.from('product_variations').select('id, attributes').eq('product_id', productId).eq('is_active', true);
    existingVariations = data || [];
  }

  let payload;
  try {
    const imageUrls = await durableImageUrls(adminClient, submission.id, wantedImageIds(submission, content));
    payload = buildDraftPayload({ submission, vendor, content, imageUrls, existingVariations, isCreate });
  } catch (err) {
    if (err instanceof DraftValidationError) return json(400, { error: err.message });
    return json(502, { error: err.message });
  }

  const badCats = await assertIdsExist(adminClient, 'categories', payload.category_ids, 'category_ids');
  if (badCats) return badCats;
  const badTags = await assertIdsExist(adminClient, 'tags', payload.tag_ids, 'tag_ids');
  if (badTags) return badTags;
  if (payload.slug) payload.slug = await freeSlug(adminClient, payload.slug, productId);

  payload.source_meta = { ...agentMeta, submission_id: submission.id, submission_reference: submission.reference, api_key: apiKeyName };
  if (isCreate) {
    payload.vendor_id = vendor.id;
    payload.source = 'skola_ai';
    payload.source_submission_id = submission.id;
  }

  const { data: saved, error } = await adminClient.rpc('save_product_draft', { p_product_id: productId || null, p: payload });
  if (error) {
    if (isCreate && (error.code === '23505' || /source_submission_id/.test(error.message))) {
      // Another run created the draft first: hand back that one.
      const { data: existing } = await adminClient.from('products').select('id, slug, name, status, updated_at').eq('source_submission_id', submission.id).maybeSingle();
      if (existing) return json(200, { data: existing, already_existed: true });
    }
    return rpcError(error);
  }

  if (isCreate) {
    await adminClient.from('product_submissions').update({ product_id: saved.id, updated_at: new Date().toISOString() }).eq('id', submission.id);
  }
  await recordAudit({
    action: isCreate ? 'PRODUCT_CREATED' : 'PRODUCT_UPDATED',
    resource_type: 'products',
    resource_id: saved.id,
    actor_email: `service-api:${apiKeyName}`,
    source: 'skola_ai',
    details: { name: saved.name, slug: saved.slug, status: saved.status, vendor_id: vendor.id, submission_id: submission.id, ...agentMeta },
  });
  return json(isCreate ? 201 : 200, { data: saved, missing_commercial_info: missingCommercialInfo(submission) });
}

function agentMetaFrom(body) {
  return {
    agent_id: body?.agent_id ? String(body.agent_id).slice(0, 100) : null,
    task_id: body?.task_id ? String(body.task_id).slice(0, 100) : null,
  };
}

export async function createProductDraft(adminClient, body, apiKeyName) {
  const { submission, error } = await loadSubmission(adminClient, body?.submission_id);
  if (error) return error;
  if (!['ai_processing', 'changes_requested', 'awaiting_information'].includes(submission.status)) {
    return json(409, { error: `Submission is ${submission.status}; set it to ai_processing before creating its draft` });
  }
  if (submission.product_id) {
    const { data: existing } = await adminClient.from('products').select('id, slug, name, status, updated_at').eq('id', submission.product_id).maybeSingle();
    if (existing) return json(200, { data: existing, already_existed: true });
  }
  return saveDraft(adminClient, { productId: null, submission, content: body, apiKeyName, agentMeta: agentMetaFrom(body) });
}

export async function updateProductDraft(adminClient, productId, body, apiKeyName) {
  if (!isUuid(productId)) return json(400, { error: 'product id must be a uuid' });
  const { data: product, error } = await adminClient
    .from('products').select('id, status, source, source_submission_id').eq('id', productId).maybeSingle();
  if (error) return json(500, { error: error.message });
  if (!product) return json(404, { error: 'Product not found' });
  if (product.source !== 'skola_ai' || !product.source_submission_id) {
    return json(403, { error: 'Only drafts created by an agent can be edited here. Propose changes with products.revision.create.' });
  }
  if (product.status !== 'draft') {
    return json(409, { error: 'That product is no longer a draft. Propose changes with products.revision.create instead.' });
  }
  const { submission, error: subErr } = await loadSubmission(adminClient, product.source_submission_id);
  if (subErr) return subErr;
  return saveDraft(adminClient, { productId, submission, content: body, apiKeyName, agentMeta: agentMetaFrom(body) });
}

// ── tags.list ───────────────────────────────────────────────────────────────
export async function listTags(adminClient, query) {
  const { limit, offset } = paging(query);
  let q = adminClient.from('tags').select('id, name, slug', { count: 'exact' }).order('name').range(offset, offset + limit - 1);
  if (query.q) q = q.ilike('name', `%${String(query.q).replace(/[%_,()]/g, ' ').trim()}%`);
  const { data, error, count } = await q;
  if (error) return json(500, { error: error.message });
  return json(200, { data, count });
}

/**
 * Skola sends X-Skola-Task-Id and X-Skola-Task-Cost-Usd (that task's AI spend so far) on every agent call.
 * Kept per task so re-runs add up; ai_cost_usd is the total. Best effort: never fails the agent's call.
 */
export async function recordAgentTaskCost(adminClient, submissionId, headers = {}) {
  const h = (name) => headers[name] ?? headers[name.toLowerCase()];
  const taskId = String(h('X-Skola-Task-Id') || '').slice(0, 100);
  const cost = Number(h('X-Skola-Task-Cost-Usd'));
  if (!taskId || !Number.isFinite(cost) || cost < 0 || cost > 1000 || !isUuid(submissionId)) return;
  try {
    const { data } = await adminClient.from('product_submissions').select('ai_task_costs').eq('id', submissionId).maybeSingle();
    if (!data) return;
    const costs = { ...(data.ai_task_costs || {}) };
    if ((costs[taskId] ?? -1) >= cost) return; // cost only grows within a task
    costs[taskId] = cost;
    const total = Object.values(costs).reduce((a, b) => a + Number(b || 0), 0);
    await adminClient.from('product_submissions').update({ ai_task_costs: costs, ai_cost_usd: Number(total.toFixed(6)) }).eq('id', submissionId);
  } catch (err) {
    console.error('[productSubmissions] cost record failed', submissionId, err?.message);
  }
}
