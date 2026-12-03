/**
 * Submission pool actions shared by the two logged-in entry points:
 *   vendor-product-submissions.js  (vendor portal "Send to pool"; vendor from their login)
 *   admin-product-submissions.js   (JLO staff Quick Submit + Submissions page; staff pick the vendor)
 *
 * Every function takes an `actor`:
 *   { type: 'vendor', id: <auth user id>, vendorId: <their vendor id> }  — scoped to that vendor
 *   { type: 'staff',  id: <auth user id>, email }                          — any vendor
 * and returns { status, body } where body is { success, data?, error? }.
 *
 * Photos go straight from the browser to the private product-submissions bucket with a
 * one-time signed upload URL (no big bodies through Netlify, retry-friendly), then the server
 * confirms each file by reading its real bytes (type, size, sha256) before it counts.
 */
import crypto from 'crypto';
import {
  MAX_SUBMISSION_PHOTOS,
  isUuid,
  normalizeSubmissionRaw,
  sniffImageType,
  submissionProblems,
} from './productDraftService.js';
import { SUBMISSION_BUCKET, queueSubmission, recordSubmissionEvent } from './productSubmissionsApi.js';
import { notifyVendorAboutSubmission } from './productSubmissionNotify.js';

const MAX_VENDOR_SUBMISSIONS_PER_DAY = 50;
const EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
// Statuses in which the submitter may still edit the form.
const EDITABLE = ['incomplete', 'awaiting_information'];

const ok = (data, status = 200) => ({ status, body: { success: true, data } });
const fail = (status, error, extra) => ({ status, body: { success: false, error, ...extra } });

async function loadOwned(client, actor, id) {
  if (!isUuid(id)) return { error: fail(400, 'Invalid submission id') };
  let q = client.from('product_submissions').select('*').eq('id', id);
  if (actor.type === 'vendor') q = q.eq('vendor_id', actor.vendorId);
  const { data, error } = await q.maybeSingle();
  if (error) return { error: fail(500, error.message) };
  if (!data) return { error: fail(404, 'Submission not found') };
  return { submission: data };
}

async function photosOf(client, submissionId, withUrls) {
  const { data } = await client
    .from('product_submission_images')
    .select('id, storage_path, position, is_main, variation_key, upload_status, bytes')
    .eq('submission_id', submissionId)
    .order('position');
  const rows = data || [];
  if (!withUrls) return rows;
  const uploaded = rows.filter((r) => r.upload_status === 'uploaded');
  const signed = uploaded.length
    ? (await client.storage.from(SUBMISSION_BUCKET).createSignedUrls(uploaded.map((r) => r.storage_path), 3600)).data || []
    : [];
  const byPath = new Map(signed.map((s) => [s.path, s.signedUrl]));
  return rows.map(({ storage_path, ...r }) => ({ ...r, url: byPath.get(storage_path) || null }));
}

// ── list / read ──────────────────────────────────────────────────────────────
export async function listSubmissionsFor(client, actor, query = {}) {
  const limit = Math.min(100, Math.max(1, Number(query.limit) || 50));
  const offset = Math.max(0, Number(query.offset) || 0);
  let q = client
    .from('product_submissions')
    .select('id, reference, vendor_id, status, type, raw, product_id, submitted_by_type, missing_info, error, ai_cost_usd, created_at, submitted_at, updated_at, vendors(store_name), products(name, status, slug)', { count: 'exact' })
    .order('updated_at', { ascending: false })
    .range(offset, offset + limit - 1);
  if (actor.type === 'vendor') q = q.eq('vendor_id', actor.vendorId);
  else if (isUuid(query.vendor_id)) q = q.eq('vendor_id', query.vendor_id);
  if (query.status) q = q.in('status', String(query.status).split(',').map((s) => s.trim()).filter(Boolean));
  const { data, error, count } = await q;
  if (error) return fail(500, error.message);

  const ids = (data || []).map((r) => r.id);
  const [{ data: thumbs }, { data: open }] = await Promise.all([
    ids.length
      ? client.from('product_submission_images').select('submission_id, storage_path, is_main, position').in('submission_id', ids).eq('upload_status', 'uploaded').order('position')
      : { data: [] },
    ids.length
      ? client.from('product_submission_clarifications').select('submission_id').in('submission_id', ids).is('answered_at', null)
      : { data: [] },
  ]);
  const mainBySub = new Map();
  for (const t of thumbs || []) if (!mainBySub.has(t.submission_id) || t.is_main) mainBySub.set(t.submission_id, t.storage_path);
  const paths = [...new Set(mainBySub.values())];
  const signed = paths.length ? (await client.storage.from(SUBMISSION_BUCKET).createSignedUrls(paths, 3600)).data || [] : [];
  const urlByPath = new Map(signed.map((s) => [s.path, s.signedUrl]));
  const openCount = new Map();
  for (const c of open || []) openCount.set(c.submission_id, (openCount.get(c.submission_id) || 0) + 1);

  return ok({
    items: (data || []).map(({ raw, vendors, products, ...r }) => ({
      ...r,
      name: raw?.name || '',
      vendor_name: vendors?.store_name ?? null,
      product: products || null,
      thumbnail_url: urlByPath.get(mainBySub.get(r.id)) || null,
      open_questions: openCount.get(r.id) || 0,
    })),
    count,
  });
}

export async function getSubmissionFor(client, actor, id) {
  const { submission, error } = await loadOwned(client, actor, id);
  if (error) return error;
  const [photos, { data: clarifications }, { data: events }, { data: vendor }, { data: product }] = await Promise.all([
    photosOf(client, id, true),
    client.from('product_submission_clarifications').select('id, question, field, answer, created_at, answered_at').eq('submission_id', id).order('created_at'),
    client.from('product_submission_events').select('from_status, to_status, actor_type, note, created_at').eq('submission_id', id).order('created_at'),
    client.from('vendors').select('id, store_name').eq('id', submission.vendor_id).maybeSingle(),
    submission.product_id ? client.from('products').select('id, name, slug, status').eq('id', submission.product_id).maybeSingle() : { data: null },
  ]);
  const visible = actor.type === 'staff' ? submission : { ...submission, ai_cost_usd: undefined, assigned_agent_id: undefined, skola_task_id: undefined };
  return ok({
    ...visible,
    vendor,
    product,
    photos,
    clarifications: clarifications || [],
    events: events || [],
    problems: submissionProblems(submission.raw || {}, submission.type, photos.filter((p) => p.upload_status === 'uploaded').length),
  });
}

// ── create / edit / delete ──────────────────────────────────────────────────
export async function createSubmissionFor(client, actor, body) {
  const type = body?.type === 'variable' ? 'variable' : 'simple';
  let vendorId = actor.vendorId;
  if (actor.type === 'staff') {
    if (!isUuid(body?.vendor_id)) return fail(400, 'Choose the vendor this product belongs to');
    const { data: v } = await client.from('vendors').select('id, is_active').eq('id', body.vendor_id).maybeSingle();
    if (!v) return fail(400, 'Vendor not found');
    if (v.is_active === false) return fail(400, 'That vendor is inactive');
    vendorId = v.id;
  }
  if (actor.type === 'vendor') {
    const since = new Date(Date.now() - 24 * 3600_000).toISOString();
    const { count } = await client.from('product_submissions').select('id', { count: 'exact', head: true }).eq('vendor_id', vendorId).gte('created_at', since);
    if ((count || 0) >= MAX_VENDOR_SUBMISSIONS_PER_DAY) return fail(429, `You can start up to ${MAX_VENDOR_SUBMISSIONS_PER_DAY} pool products a day. Try again tomorrow.`);
  }

  const { data, error } = await client
    .from('product_submissions')
    .insert({
      vendor_id: vendorId,
      submitted_by_type: actor.type,
      submitted_by_id: actor.id,
      type,
      raw: normalizeSubmissionRaw(body?.raw, type),
      status: 'incomplete',
    })
    .select('id, reference, status, type')
    .single();
  if (error) return fail(500, error.message);
  await recordSubmissionEvent(client, data.id, null, 'incomplete', actor.type, actor.id, 'started');
  return ok(data, 201);
}

/**
 * Saves the form (and photo order / main photo / variation photo) while it is still editable.
 * body: { type?, raw?, photos?: [{ id, position, is_main, variation_key }] }
 */
export async function updateSubmissionFor(client, actor, id, body) {
  const { submission, error } = await loadOwned(client, actor, id);
  if (error) return error;
  if (!EDITABLE.includes(submission.status)) return fail(409, 'This product is already with the team and can no longer be edited here.');
  // Once submitted, the type is fixed (the agent may already have started on it).
  const type = submission.status === 'incomplete' && body?.type ? (body.type === 'variable' ? 'variable' : 'simple') : submission.type;

  const patch = { updated_at: new Date().toISOString(), type };
  if (body?.raw !== undefined) patch.raw = normalizeSubmissionRaw(body.raw, type);
  const { error: updErr } = await client.from('product_submissions').update(patch).eq('id', id).in('status', EDITABLE);
  if (updErr) return fail(500, updErr.message);

  if (Array.isArray(body?.photos)) {
    const known = new Set((await photosOf(client, id, false)).map((p) => p.id));
    const mainId = body.photos.find((p) => p?.is_main)?.id;
    for (const [i, p] of body.photos.entries()) {
      if (!known.has(p?.id)) continue;
      await client
        .from('product_submission_images')
        .update({ position: i, is_main: p.id === mainId, variation_key: p.variation_key ? String(p.variation_key).slice(0, 200) : null })
        .eq('id', p.id)
        .eq('submission_id', id);
    }
  }
  return getSubmissionFor(client, actor, id);
}

export async function deleteSubmissionFor(client, actor, id) {
  const { submission, error } = await loadOwned(client, actor, id);
  if (error) return error;
  if (submission.status !== 'incomplete') return fail(409, 'Only unsent products can be deleted.');
  const photos = await photosOf(client, id, false);
  if (photos.length) await client.storage.from(SUBMISSION_BUCKET).remove(photos.map((p) => p.storage_path));
  const { error: delErr } = await client.from('product_submissions').delete().eq('id', id).eq('status', 'incomplete');
  if (delErr) return fail(500, delErr.message);
  return ok({ id });
}

// ── photos ───────────────────────────────────────────────────────────────────
/** body: { content_type } → { image_id, path, token } for supabase.storage.uploadToSignedUrl */
export async function startPhotoUpload(client, actor, id, body) {
  const { submission, error } = await loadOwned(client, actor, id);
  if (error) return error;
  if (!EDITABLE.includes(submission.status)) return fail(409, 'Photos can no longer be changed for this product.');
  const ext = EXT[body?.content_type];
  if (!ext) return fail(400, 'Photos must be JPEG, PNG or WebP.');
  const existing = await photosOf(client, id, false);
  if (existing.filter((p) => p.upload_status !== 'failed').length >= MAX_SUBMISSION_PHOTOS) {
    return fail(400, `Up to ${MAX_SUBMISSION_PHOTOS} photos per product.`);
  }

  const imageId = crypto.randomUUID();
  const path = `${submission.vendor_id}/${id}/${imageId}.${ext}`;
  const { error: insErr } = await client.from('product_submission_images').insert({
    id: imageId,
    submission_id: id,
    storage_path: path,
    content_type: body.content_type,
    position: existing.length,
    is_main: existing.length === 0,
    upload_status: 'pending',
  });
  if (insErr) return fail(500, insErr.message);
  const { data, error: signErr } = await client.storage.from(SUBMISSION_BUCKET).createSignedUploadUrl(path);
  if (signErr) return fail(500, signErr.message);
  return ok({ image_id: imageId, path: data.path, token: data.token, bucket: SUBMISSION_BUCKET }, 201);
}

/** Checks the uploaded file's real bytes; only then does the photo count. */
export async function confirmPhotoUpload(client, actor, id, imageId) {
  const { submission, error } = await loadOwned(client, actor, id);
  if (error) return error;
  if (!isUuid(imageId)) return fail(400, 'Invalid photo id');
  const { data: row } = await client.from('product_submission_images').select('*').eq('id', imageId).eq('submission_id', submission.id).maybeSingle();
  if (!row) return fail(404, 'Photo not found');
  if (row.upload_status === 'uploaded') return ok({ id: row.id, upload_status: 'uploaded' });

  const { data: file, error: dlErr } = await client.storage.from(SUBMISSION_BUCKET).download(row.storage_path);
  if (dlErr || !file) return fail(409, 'The photo has not finished uploading. Try again.');
  const bytes = new Uint8Array(await file.arrayBuffer());
  const realType = sniffImageType(bytes);
  if (!realType || realType !== row.content_type) {
    await client.storage.from(SUBMISSION_BUCKET).remove([row.storage_path]);
    await client.from('product_submission_images').update({ upload_status: 'failed' }).eq('id', row.id);
    return fail(400, 'That file is not a JPEG, PNG or WebP photo.');
  }
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  const { error: updErr } = await client
    .from('product_submission_images')
    .update({ upload_status: 'uploaded', bytes: bytes.length, sha256 })
    .eq('id', row.id);
  if (updErr) return fail(500, updErr.message);
  return ok({ id: row.id, upload_status: 'uploaded', bytes: bytes.length });
}

export async function deletePhoto(client, actor, id, imageId) {
  const { submission, error } = await loadOwned(client, actor, id);
  if (error) return error;
  if (!EDITABLE.includes(submission.status)) return fail(409, 'Photos can no longer be changed for this product.');
  const { data: row } = await client.from('product_submission_images').select('id, storage_path, is_main').eq('id', imageId).eq('submission_id', id).maybeSingle();
  if (!row) return fail(404, 'Photo not found');
  await client.storage.from(SUBMISSION_BUCKET).remove([row.storage_path]);
  await client.from('product_submission_images').delete().eq('id', row.id);
  if (row.is_main) {
    const [next] = (await photosOf(client, id, false)).filter((p) => p.upload_status === 'uploaded');
    if (next) await client.from('product_submission_images').update({ is_main: true }).eq('id', next.id);
  }
  return ok({ id: row.id });
}

// ── submit / answer ─────────────────────────────────────────────────────────
export async function submitSubmission(client, actor, id) {
  const { submission, error } = await loadOwned(client, actor, id);
  if (error) return error;
  if (submission.status !== 'incomplete') return ok({ id, status: submission.status, already_submitted: true });
  const photos = await photosOf(client, id, false);
  const problems = submissionProblems(submission.raw || {}, submission.type, photos.filter((p) => p.upload_status === 'uploaded').length);
  if (problems.length) return fail(400, problems[0], { problems });

  const now = new Date().toISOString();
  const { data, error: updErr } = await client
    .from('product_submissions')
    .update({ status: 'submitted', submitted_at: now, updated_at: now })
    .eq('id', id)
    .eq('status', 'incomplete')
    .select('id')
    .maybeSingle();
  if (updErr) return fail(500, updErr.message);
  if (!data) return ok({ id, already_submitted: true });
  await recordSubmissionEvent(client, id, 'incomplete', 'submitted', actor.type, actor.id);
  // Dropped pending photos would only confuse the agent.
  await client.from('product_submission_images').delete().eq('submission_id', id).neq('upload_status', 'uploaded');
  try {
    await queueSubmission(client, id, actor.type, actor.id);
  } catch (err) {
    // The submission is safely 'submitted'; staff can resend it from the Submissions page.
    console.error('[productSubmissions] queue failed', id, err?.message);
  }
  return ok({ id, status: 'queued' });
}

/**
 * body: { answers: [{ id, answer }], raw? } — the submitter answers the agent's questions
 * (and may correct the form). When nothing is left unanswered, the product goes back to the agent.
 */
export async function answerClarifications(client, actor, id, body) {
  const { submission, error } = await loadOwned(client, actor, id);
  if (error) return error;
  if (submission.status !== 'awaiting_information') return fail(409, 'There are no open questions on this product.');
  const answers = Array.isArray(body?.answers) ? body.answers : [];
  const now = new Date().toISOString();
  for (const a of answers) {
    const answer = String(a?.answer || '').trim().slice(0, 2000);
    if (!isUuid(a?.id) || !answer) continue;
    await client
      .from('product_submission_clarifications')
      .update({ answer, answered_by_type: actor.type, answered_by_id: actor.id, answered_at: now })
      .eq('id', a.id)
      .eq('submission_id', id)
      .is('answered_at', null);
  }
  if (body?.raw !== undefined) {
    await client.from('product_submissions').update({ raw: normalizeSubmissionRaw(body.raw, submission.type), updated_at: now }).eq('id', id);
  }
  const { count } = await client.from('product_submission_clarifications').select('id', { count: 'exact', head: true }).eq('submission_id', id).is('answered_at', null);
  if ((count || 0) > 0) return ok({ id, status: 'awaiting_information', open_questions: count });

  try {
    await queueSubmission(client, id, actor.type, actor.id, { from: 'awaiting_information', reason: 'clarification_answered' });
  } catch (err) {
    console.error('[productSubmissions] re-queue failed', id, err?.message);
  }
  return ok({ id, status: 'queued', open_questions: 0 });
}

// ── staff only ──────────────────────────────────────────────────────────────
/** Resend to the agent: a submission stuck in submitted/processing_failed, or sent back by a reviewer. */
export async function staffRequeue(client, actor, id, body) {
  const { submission, error } = await loadOwned(client, actor, id);
  if (error) return error;
  const from = submission.status;
  if (!['submitted', 'processing_failed', 'ready_for_review', 'queued'].includes(from)) {
    return fail(409, `A ${from.replace(/_/g, ' ')} submission cannot be sent back to the agent.`);
  }
  const note = body?.note ? String(body.note).trim().slice(0, 1000) : null;
  if (from === 'ready_for_review' || from === 'processing_failed') {
    // changes_requested is a status the agent may pick back up; the note is the reviewer's instruction.
    if (note) {
      await client.from('product_submission_clarifications').insert({ submission_id: id, question: `Reviewer: ${note}`, asked_by_type: 'staff', asked_by_id: actor.id, answer: '(instruction for the agent)', answered_by_type: 'staff', answered_by_id: actor.id, answered_at: new Date().toISOString() });
    }
    await client.from('product_submissions').update({ status: 'submitted', error: null, updated_at: new Date().toISOString() }).eq('id', id).eq('status', from);
    await recordSubmissionEvent(client, id, from, 'submitted', 'staff', actor.id, note || 'sent back to the agent');
  } else if (from === 'queued') {
    await client.from('product_submissions').update({ status: 'submitted' }).eq('id', id).eq('status', 'queued');
  }
  await queueSubmission(client, id, 'staff', actor.id, { reason: from === 'ready_for_review' ? 'changes_requested' : 'resent' });
  return ok({ id, status: 'queued' });
}

export async function staffReject(client, actor, id, body) {
  const { submission, error } = await loadOwned(client, actor, id);
  if (error) return error;
  if (['published', 'rejected'].includes(submission.status) || submission.status === 'incomplete') {
    return fail(409, `A ${submission.status} submission cannot be rejected.`);
  }
  const reason = String(body?.reason || '').trim().slice(0, 1000);
  if (!reason) return fail(400, 'Give a reason so the vendor knows what to fix.');
  const { error: updErr } = await client
    .from('product_submissions')
    .update({ status: 'rejected', error: reason, reviewer_id: actor.id, updated_at: new Date().toISOString() })
    .eq('id', id)
    .eq('status', submission.status);
  if (updErr) return fail(500, updErr.message);
  await recordSubmissionEvent(client, id, submission.status, 'rejected', 'staff', actor.id, reason);
  await notifyVendorAboutSubmission(client, id, 'rejected', { reason });
  return ok({ id, status: 'rejected' });
}

// ── one router for both endpoints ───────────────────────────────────────────
/**
 * GET  ?id=…            one submission       GET (no id) list (?status=&vendor_id=&limit=&offset=)
 * POST { action, id?, … } action: create | update | delete | photo_start | photo_confirm |
 *      photo_delete | submit | answer | (staff only) requeue | reject
 */
export async function routeSubmissionRequest(client, actor, event) {
  const q = event.queryStringParameters || {};
  if (event.httpMethod === 'GET') return q.id ? getSubmissionFor(client, actor, q.id) : listSubmissionsFor(client, actor, q);
  if (event.httpMethod !== 'POST') return fail(405, 'Method not allowed');

  let body;
  try {
    body = JSON.parse(event.body || '{}');
  } catch {
    return fail(400, 'Invalid JSON');
  }
  const { action, id } = body || {};
  switch (action) {
    case 'create': return createSubmissionFor(client, actor, body);
    case 'update': return updateSubmissionFor(client, actor, id, body);
    case 'delete': return deleteSubmissionFor(client, actor, id);
    case 'photo_start': return startPhotoUpload(client, actor, id, body);
    case 'photo_confirm': return confirmPhotoUpload(client, actor, id, body.image_id);
    case 'photo_delete': return deletePhoto(client, actor, id, body.image_id);
    case 'submit': return submitSubmission(client, actor, id);
    case 'answer': return answerClarifications(client, actor, id, body);
    case 'requeue': return actor.type === 'staff' ? staffRequeue(client, actor, id, body) : fail(403, 'Not allowed');
    case 'reject': return actor.type === 'staff' ? staffReject(client, actor, id, body) : fail(403, 'Not allowed');
    default: return fail(400, 'Unknown action');
  }
}
