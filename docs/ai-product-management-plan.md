# AI Product Management: Cross-Repo Implementation Plan

Source: PRD "AI Product Management & Moderation System" v1.0 (3 Dec 2026).
Repos: JLO (`julinemart-logistics-orchestrator`), Skola (`skola-workforce`).
Status (3 Dec 2026): Phase 1 (agent API, draft RPC, Skola event routing) and Phase 2 (vendor portal "Send to pool", staff Product Pool + Quick Submit at /admin/product-pool) are live. Phase 3 (agent template, trusted photo links for view_image with a cache, per-submission AI cost from Skola task headers) is built. Phase 4 (publish follows through to the submission via a DB trigger, AI drafts tab + review banner, vendor emails for questions/rejection/live) is built. Phase 5 (agent suggestions for existing products via products.revision.create with a per-field reason, staff apply some or all at /admin/product-revisions through apply_product_revision() which refuses if the product changed, products.quality.list scoring, weekly catalogue-audit-scheduled sending catalogue.audit.due to Skola) is built.

## 1. What the audit found

### Already exists and gets reused

| Need | Existing piece |
|---|---|
| Product persistence (simple + variable, images, cats, tags, attrs, variations) | `netlify/functions/catalog-product-upsert.js` |
| Vendor-facing product form + variation matrix | `vendor-portal/src/pages/AddProduct.tsx` (1,567 lines), `src/dashboard/lib/productVariations.ts` |
| SKU generation | `netlify/functions/product-sku-next.js` (global CAT-VEN-### sequence) |
| Publish guard | `assertPublishable()` in `services/sourcing-service.js` |
| Image upload | `product-images` bucket, `src/dashboard/lib/productImageUpload.ts` |
| Private bucket + signed URLs | `services/privateStorage.js` (`PRIVATE_BUCKETS`, signed links) |
| Agent API + scopes | `public-api.js` + `services/serviceApiKeyAuth.js` (`service_api_keys.scopes`) |
| Capability manifest (all PRD metadata fields already in shape) | `services/capabilityCatalog.js` |
| Signed outbound webhooks + retry | `services/webhookDelivery.js` (`X-Skola-Signature`, `webhook_deliveries`, scheduled retry) |
| Staff audit | `services/auditLog.js` (`recordStaffAudit`) |
| Skola: signed, deduped inbound webhooks | `app/api/webhooks/integrations/[integrationId]/route.ts` → `integration_events` |
| Skola: queued agent tasks, claim-once runner | `lib/agent-tasks.ts`, `lib/agent-task-runner.ts` |
| Skola: per-task AI cost | `ai_usage.task_id` already exists |
| Skola: image analysis with budget check | `lib/view-image.ts` |
| Skola: tool grants per agent | `lib/agent-tool-config.ts`, custom-API catalog `lib/capability-catalog.ts` |

### Gaps (confirmed in code)

1. **Skola webhook receiver stores events and stops** (comment in route.ts says routing was left out on purpose until a real event needed it). This is that event.
2. **JLO catalogue capabilities are read-only** (`products.list/search/read/activity.read`, `categories.list`). No `tags.list`.
3. **`catalog-product-upsert.js` is not atomic.** Images/categories/tags/attributes/variations run in `Promise.all` and their errors are ignored, so a half-written product returns 201. The PRD requires atomic or recoverable persistence for agent drafts.
4. **`view_image` cannot open private Supabase signed URLs** unless the agent has the broad `read_web_page` grant (it only trusts Skola's own R2 host). PRD forbids relaxing that broadly.
5. **Webhook signature has no timestamp**, so replay protection is event-id dedupe only. Acceptable (dedupe makes replay a no-op), noted.

### Findings that change the PRD's assumptions

- **A vendor portal with logins already exists** (`vendor-portal/`, `vendor-product-upsert.js`), and every vendor has an account. **Decision (3 Dec 2026): no public token links.** PRD §6.1 is dropped. Submissions come from two logged-in entry points that feed one pool:
  1. **Vendor portal, "Send to pool":** a short form next to the full upload, for vendors with no time to do a full listing. Vendor identity comes from the vendor JWT (`authenticateVendor`).
  2. **JLO dashboard, "Quick Submit" page:** staff enter only what the agent needs and pick the vendor from a list. The server checks the vendor exists, and the staff member is recorded as the submitter.
- **Vendors publish directly, by design** (the "Publish Product" button in `AddProduct.tsx`). **Decision (3 Dec 2026): keep as is.** The human-review rule applies to agent-made products only. The agent must be able to review *any* product, including vendor-published ones, and improve it: drafts directly, live products through revision proposals (Phase 5).

## 2. Design decisions

- **Submission status vs product status** stay separate: new `product_submissions.status`; the product row stays `draft` until a human publishes.
- **Agent writes go through one new shared service**, `services/productDraftService.js`, extracted from `catalog-product-upsert.js`. It (a) validates, (b) writes via a single Postgres RPC `save_product_draft(jsonb)` so the whole product saves or nothing does, (c) forces `status='draft'`, (d) takes `vendor_id` from the submission, never from the payload. `catalog-product-upsert.js` switches to the same service, which fixes gap 3 for the manual flow too (regression-test it).
- **Idempotency:** `products.draft.create` requires `Idempotency-Key`; plus a unique index on `products.source_submission_id`, so a retried agent run returns the existing draft instead of a duplicate.
- **Published products are never written by agents.** `products.draft.update` refuses any product whose status is not `draft`. Changes to live products go to a new `product_revisions` table (proposed patch + reasons + `base_updated_at` for conflict detection); a human applies them in JLO.
- **Image access:** submission images live in a new private bucket `product-submissions` (added to `PRIVATE_BUCKETS`). `product_submissions.images.read` returns 15-minute signed URLs. In Skola, `view_image` gets a narrow allowance: an integration may declare trusted image hosts (the JLO Supabase host, path prefix `/storage/v1/object/sign/product-submissions/`). No general relaxation. On approval, JLO copies images into the public `product-images` bucket, so storefront URLs are never signed URLs.
- **Image caching:** Skola caches `view_image` results by SHA-256 of image bytes (new small table), so the same photo is not analysed twice across retries.
- **Provenance:** new `products.source` (`manual | jlo_ai_assisted | skola_ai`) and `products.source_meta` jsonb (agent_id, submission_id, task_id). JLO's own AI generator is never called on the agent path (it is only reachable from the dashboard button).
- **Pricing:** agent sends the vendor's prices through untouched; `products.pricing.calculate` is deferred until a markup rule exists in code (none found). Agent may not invent prices: validation rejects a variation price that differs from the submitted one.
- **Durable routing in Skola:** the receiver inserts the event with `status='received'`, then a routing step creates the task and marks it `routed` with the task id. A scheduled sweep re-routes any event left `received` for >2 minutes, so a crash between receipt and task creation recovers on its own. Routing rules are a new table `integration_event_routes (project_id, integration_id, event_type, agent_id, brief_template, enabled)`, editable in the UI, so reassigning the agent needs no code change.

## 3. Data model (JLO, Supabase)

New tables (names final after checking for clashes):

- `product_submission_batches`: id, vendor_id, submitted_by_type (vendor/staff), submitted_by_id, status (incomplete/submitted), created_at, submitted_at.
- `product_submissions`: id, batch_id, vendor_id, submitted_by_type, submitted_by_id, reference, status (enum below), type, raw jsonb (vendor form), assigned_agent_id, skola_task_id, product_id (unique, nullable), missing_info jsonb, error, reviewer_id, ai_cost_usd, timestamps.
- `product_submission_images`: id, submission_id, storage_path, sha256, position, is_main, variation_key, upload_status.
- `product_submission_events`: status history + who/what (agent, staff, vendor).
- `product_submission_clarifications`: id, submission_id, question, answer, asked_by, answered_by, timestamps.
- `product_revisions`: id, product_id, proposed jsonb, reasons jsonb, base_updated_at, agent_id, task_id, status (pending/approved/rejected/conflicted), reviewed_by.
- `products`: add `source`, `source_meta`, `source_submission_id` (unique).

Submission status enum: `incomplete, submitted, queued, ai_processing, awaiting_information, ready_for_review, changes_requested, approved, published, rejected, processing_failed`.

RLS: all new tables service-role only (same as other agent-facing tables). Both entry points write through Netlify functions (`vendor-product-submissions.js` with vendor auth, `admin-product-submissions.js` with `requireAdmin`), never by direct table access.

## 4. JLO API capabilities to add

All under `/api/v1`, declared in `capabilityCatalog.js`, enforced by `authenticateServiceApiRequest` scopes.

| Capability | Method / endpoint | Risk | Notes |
|---|---|---|---|
| `product_submissions.list` | GET /product-submissions | low | filter by status |
| `product_submissions.read` | GET /product-submissions/:id | low | vendor text wrapped as untrusted data |
| `product_submissions.images.read` | GET /product-submissions/:id/images | low | 15-min signed URLs |
| `product_submissions.status.update` | POST /product-submissions/:id/status | low | only agent-permitted transitions |
| `product_submissions.request_information` | POST /product-submissions/:id/clarifications | low | sets awaiting_information |
| `products.draft.create` | POST /products/drafts | medium | idempotent, status forced draft, vendor from submission |
| `products.draft.update` | PUT /products/drafts/:id | medium | refuses non-draft products |
| `products.revision.create` | POST /products/:id/revisions | medium | never touches live row |
| `products.revision.read` | GET /products/:id/revisions | low | |
| `products.sku.generate` | POST /products/sku | low | wraps product-sku-next logic |
| `tags.list` | GET /tags | low | |
| `products.pricing.calculate` | advertised `enabled:false` | - | until a pricing rule exists |

No publish, delete, or vendor-change capability is ever added.

## 5. Skola changes

1. `integration_event_routes` table + routing step in the webhook route + scheduled sweep for stuck `received` events.
2. Brief template for `product.submission.created`: submission id only; the agent fetches everything through JLO tools.
3. Trusted image host allowance on the integration record, checked in `view_image`; image-analysis cache keyed by sha256.
4. "Product Catalogue Manager" role template (system prompt + default tool grants) as an optional agent template; the capability itself is just the JLO tools, grantable to any agent.
5. Product Management settings panel: assigned agent (via route), auto-processing on/off, max concurrent tasks, per-task budget (uses existing `agentTasks.budgetCents`), audit schedule.
6. Cost per submission: `ai_usage.task_id` → summed and reported back to JLO via `product_submissions.status.update` (ai_cost_usd).

## 6. JLO UI

- One shared short form (basics → photos → price/stock or variations → review), with draft autosave, per-photo upload with retry, and several products per batch. It reuses AddProduct.tsx pieces and `productVariations.ts`. It is mounted in two places:
  - Vendor portal: a "Send to pool" button on Products / Add Product, plus "My pool submissions" with status and replies to clarification questions.
  - JLO dashboard: a "Quick Submit" page with a vendor picker.
- Admin: "Product Submissions" page (list + detail with status history, images, clarifications, linked draft, cost).
- ProductModeration: filter for `source=skola_ai`, banner on drafts showing missing info, and a Revisions tab with before/after diff and approve/reject.

## 7. Phasing (each phase ships on its own)

1. **Foundations:** migrations, `productDraftService` + atomic RPC (and switch manual upsert to it, with regression tests), read/draft capabilities, private bucket + signed images, outbound `product.submission.created` event, Skola routing + sweep.
2. **Submission entry points:** vendor "Send to pool", staff Quick Submit, admin Submissions page.
3. **AI automation:** role template, trusted image host + cache, clarification loop, cost reporting.
4. **Human review:** moderation integration, vendor notifications (existing WhatsApp/email services).
5. **Catalogue intelligence:** revisions, scheduled audits, quality report.

## 8. Risks and regressions to watch

- Switching `catalog-product-upsert.js` to the shared service touches the live manual flow: needs tests for partial PUT (status-only must not wipe categories/tags, which the current code guards).
- Uploads (vendor and staff): check image type from the file's actual bytes, cap file size at the bucket, and cap how many submissions a vendor can send per day.
- Prompt injection from vendor text and photo text: vendor fields returned inside a clearly labelled `untrusted_vendor_content` object; server rules (draft-only, vendor fixed, price passthrough) hold whatever the model does.
- Prod DB is live (no separate test env): all testing uses test rows created and removed by the test itself.

## 9. Tests (automated)

- Draft service: atomic rollback on a bad variation; idempotent create; refuses published product; vendor_id from payload ignored.
- Capability auth: key without scope gets 403; no route exists for publish/delete via service keys.
- Submissions: a vendor can only submit for, and see, their own vendor; staff submissions need a valid vendor id; a vendor_id in a vendor's request body is ignored.
- Skola: duplicate webhook → one task; event stuck in `received` is re-routed by the sweep; `view_image` refuses non-trusted private URLs.
