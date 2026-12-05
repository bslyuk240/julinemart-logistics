# Community Treasure Hunt: Audit and Implementation Plan

Draft, 2026-12-05. Answers PRD section 24 ("before writing code"): audit, reuse map, file-level plan, compatibility risks. No code written yet.

## 1. Audit findings

### What exists and is reused

| Area | Where | Notes |
|---|---|---|
| Campaign kinds | `campaigns.campaign_kind` (check: `merchandising`, `giveaway`) | Add `treasure_hunt` to the check. |
| Section-driven landing page | `campaign_sections.section_type` check, PWA `components/campaigns/SectionRenderer.tsx` | Add a `treasure_hunt` section, same as `giveaway_entry` was added. |
| Status model | `draft, scheduled, active, paused, expired, archived` | PRD "completed" maps to `expired`. No new status. |
| Customer identity | `customers.id = auth.users.id` (PWA `customer-auth-context.tsx`) | Server gets it from `authenticateCustomer()` in `services/customerAuth.js`. |
| Rate limiting | `services/rate-limit.js` `checkRateLimit` | Reuse per endpoint. |
| Audit log | `services/auditLog.js` `recordAudit`, `activity_logs` | Reuse for disqualify, finalise, voucher issue. |
| Vouchers | `campaign_vouchers` + `voucher_redemptions`, scope fields `product_ids/vendor_ids/category_ids/product_skus`, shipping discount columns | Reuse. Prize template = `campaigns.grand_prize_voucher_id`, as for giveaways. |
| Winner email | `email_templates` type `giveaway_winner`, `sendTransactionalEmail` | Add type `treasure_hunt_winner` (same widen-the-check pattern as `20260902100000`). |
| Order attribution | `create-order.js` already resolves `campaign_id` from the voucher or from `grand_prize_voucher_id` | Works unchanged if minted prize vouchers carry `campaign_id`. |
| Scheduled functions | `netlify.toml` `[functions.x] schedule = ...` | Add one finaliser on `*/5 * * * *`. |
| Login return | PWA `login/page.tsx` honours `?redirect=` | Works. Signup does not (see gaps). |

### Gaps and pre-existing problems this feature depends on

1. **Campaign rows are readable by every signed-in customer.** `campaigns_select_authenticated` is `using (true)` (migration `20260724000003`), and an anon "active campaigns" policy exists outside the migrations. So any column on `campaigns` is effectively public, and `secret_code` is already readable today. Treasure answers must live in a separate table with **no** customer or anon policy. (The `secret_code` exposure is a separate fix worth doing.)
2. **Checkout does not check who uses a voucher.** `create-order.js` never reads the `Authorization` header (the PWA forwards it, line 254 of `api/orders/route.ts`) and does not check `max_uses_per_customer`. Anyone with a code can redeem it.
3. **Voucher usage is a race.** `create-order.js` checks `current_uses < max_uses`, creates the order, then writes `current_uses + 1` from the value it read. Two parallel checkouts can both pass. Breaks "concurrent checkout must not redeem twice".
4. **Signup ignores the return URL.** `signup/page.tsx` hard-codes `redirectTo="/account"`.
5. **The winner table can't be reused.** `giveaway_draws.winning_entry_id` references `giveaway_entries` (phone-based entries, random draws). The hunt's winner rule is "first correct finisher", so winner state sits on the new participants table instead.
6. **Generated types are stale.** `src/types/supabase.ts` is missing `customers` and `campaigns` and some voucher columns. Regenerate after the migration.

## 2. Design decisions

- **Correctness is checked only inside the database.** Netlify functions call `SECURITY DEFINER` RPCs that only `service_role` can execute. The browser never sees `product_id` for a clue.
- **One winner, guaranteed by the database.** A partial unique index on `treasure_hunt_participants (campaign_id) where winner_status in ('provisional','confirmed')`. The first commit wins. A losing racer gets `unique_violation`, which the RPC catches and turns into "qualified, not winner". `completion_seq` (a global sequence taken at completion) gives server-side order for disqualification fallback.
- **The prize voucher is a new row for each winner,** copied from the campaign's `grand_prize_voucher_id` template: same scope and discount, `max_uses = 1`, `max_uses_per_customer = 1`, `owner_customer_id = winner`, `campaign_id` set. It is minted once at finalisation, and stays idempotent because `participants.prize_voucher_id` is set in the same transaction.
- **Ownership check at checkout:** if `owner_customer_id` is set, `create-order` requires a valid customer JWT whose `userId` matches. Otherwise it rejects. Vouchers without an owner behave exactly as today.
- **Atomic usage:** new RPC `consume_campaign_voucher(p_id)` does `update ... set current_uses = current_uses + 1 where id = p_id and status='active' and current_uses < max_uses returning id`. `create-order` calls it **before** inserting the order. If order creation then fails, it calls the existing `releaseVoucherUsage`. This fixes gap 3 for all vouchers.
- **No polling for normal shoppers.** The PWA only loads hunt state when a local `jm_th_campaign` key is set (written on join) and a user is signed in. The backend stays the source of truth: on a new device, the "Resume" button on the campaign page restores it.
- **Same response for right and wrong answers.** The submit endpoint returns `{ accepted, nextClue | completed }` with the same shape and timing whether the answer is right or wrong.

## 3. File-level plan

### Database: one migration, `supabase/migrations/20261206000000_treasure_hunt.sql`

- `campaigns`: widen `campaign_kind` check to add `treasure_hunt`. Add `community_name text`, `treasure_hunt_finalized_at timestamptz`, `treasure_hunt_result jsonb` (public summary written at close: counts, abbreviated winner name, reward status).
- `campaign_sections`: widen check to add `treasure_hunt`.
- `campaign_treasures` (id, campaign_id, product_id → products, clue_text, category_hint, instructions, sequence_position, timestamps; unique (campaign_id, sequence_position)). RLS: admin/manager/social_media_manager only, matching campaigns write roles. A trigger blocks insert/update/delete once the campaign is `active` or later and `start_date <= now()` (the clue lock).
- `treasure_hunt_participants` (id, campaign_id, customer_id → customers, source, started_at, completed_at, completion_seq bigint, current_position int, correct_count int, status `in_progress|completed|disqualified`, winner_status `none|provisional|confirmed`, disqualified_reason, disqualified_by, prize_voucher_id, notification_status `pending|sent|failed`, notification_attempts int). Unique (campaign_id, customer_id). Partial unique winner index. RLS: admin/manager select only.
- `treasure_hunt_submissions` (id, participant_id, treasure_id, submitted_product_id, is_correct, submitted_at default now()). Unique (participant_id, treasure_id). RLS: admin/manager select only.
- `campaign_vouchers.owner_customer_id uuid references customers(id)`.
- RPCs, all `security definer`, `set search_path = public`, execute revoked from public/anon/authenticated and granted to `service_role`, except where noted:
  - `th_join(p_campaign_id, p_customer_id, p_source)`: checks kind, `active`, time window, at least one treasure. Upserts the participant and returns progress.
  - `th_get_progress(p_campaign_id, p_customer_id)`: current clue text, hint, n of N, end time. After finalisation it also returns the participant's own per-clue right/wrong and, for the winner only, the voucher code.
  - `th_submit_answer(p_campaign_id, p_customer_id, p_position, p_product_id)`: `select ... for update` on the participant. Rejects if not active, past `end_date`, finalised, or `p_position <> current_position` (no skipping, no replay). Checks the product exists and is published. Inserts the submission (the unique key blocks a second answer), then advances. On the last clue it sets `completed_at = now()` and `completion_seq`, counts correct answers, and tries to take the winner slot when all are correct (catching `unique_violation`).
  - `th_public_status(p_slug)`: grant to anon. Returns participant and completed counts, `prize_secured` boolean, status, `end_date`, and after close the stored `treasure_hunt_result`. No IDs, emails or codes.
  - `th_finalize(p_campaign_id)`: locks the campaign row and returns early if already finalised. Promotes provisional to confirmed, mints the owner-bound voucher if `prize_voucher_id` is null, writes `treasure_hunt_result`, sets `status = 'expired'` and `treasure_hunt_finalized_at`. Safe to retry.
  - `th_disqualify(p_participant_id, p_reason)`: admin/manager via `auth.uid()` (like `draw_giveaway_winner`). Reason required. If the participant held the slot, it passes to the next all-correct participant by `completion_seq`. Writes an audit row. Allowed only before finalisation (after that, cancel the voucher manually and re-run, out of MVP scope).
  - `consume_campaign_voucher(p_id)`: see section 2.
- Seed `email_templates` row `treasure_hunt_winner` (widen the type check).

### JLO Netlify functions (one file per action, like `giveaway-*.js`)

| File | Auth | Notes |
|---|---|---|
| `netlify/functions/treasure-hunt-join.js` | `authenticateCustomer` + require `user.email_confirmed_at` | Rate limit 10/5m. Calls `th_join`. |
| `netlify/functions/treasure-hunt-progress.js` | customer | GET. Calls `th_get_progress`. Also serves the "get reward" need. |
| `netlify/functions/treasure-hunt-submit-answer.js` | customer | Rate limit per customer (e.g. 20/5m). Validates UUIDs. Calls `th_submit_answer`. |
| `netlify/functions/treasure-hunt-public-status.js` | none | Calls `th_public_status`. CDN cache 30s. |
| `netlify/functions/treasure-hunt-finalize-scheduled.js` | cron `*/5 * * * *` | Finds kind=`treasure_hunt`, `end_date < now()`, not finalised, and calls `th_finalize`. Then sends the winner email for participants with `notification_status in (pending, failed)` and `attempts < 5`, updating status. Same pass retries failed emails. |
| `netlify.toml` | | Schedule entry and redirects for the four `/api/treasure-hunt/*` paths, matching how giveaway routes are exposed. |
| `netlify/functions/create-order.js` (**voucher-gaps session**) | | Owner check (calls `authenticateCustomer` only when the voucher has an owner). Swap the trailing `current_uses` write for an up-front `consume_campaign_voucher`, plus release on failure. Add a per-customer limit check by email. |
| `netlify/functions/helpers/voucherHelpers.js` | | Same owner check in the validate path, so the PWA shows a clear error before checkout. |

### JLO admin (dashboard)

- `src/types/campaigns.ts`: `CampaignKind` adds `'treasure_hunt'`, `CampaignSectionType` adds `'treasure_hunt'`, new `CampaignTreasure`, `TreasureHuntParticipant`, `TreasureHuntPublicStatus`, plus `communityName`.
- New page `src/dashboard/pages/TreasureHunts.tsx` (route and nav next to Giveaways):
  - Settings: kind, community name, dates, prize template voucher (picker from `Vouchers.tsx` data), prize description.
  - Treasure list: add, edit, remove and reorder, with a product search reusing the existing catalog product picker. Read-only once locked.
  - Pre-publish checks: at least one treasure, every product published and in stock, no duplicate product, prize voucher set, prize product stock at least prize quantity.
  - Monitoring: participants, completed, all-correct, average completion time, provisional/confirmed winner, voucher issued/redeemed (from `voucher_redemptions`), attributed orders and revenue (`orders.campaign_id`), JulineMart-absorbed cost, visits from `campaign_analytics_events`.
  - Participant table with a disqualify action (reason required).
- `src/dashboard/mobile/screens/Campaigns.tsx`: show the new kind in the list (read-only on mobile for MVP).

### PWA (`julinemart-pwa`, branch `stable-production`)

- `src/types/campaigns.ts`: mirror the JLO type changes exactly.
- `src/lib/campaigns/get-campaign.ts`: map `communityName`. Keep the whitelist.
- `src/components/campaigns/TreasureHuntSection.tsx` (registered in `SectionRenderer.tsx`): public status, countdown, prize, rules, and a Start/Resume button. Signed-out users go to `/login?redirect=/campaigns/<slug>?th=start`. After close it shows results.
- `src/app/api/treasure-hunt/[action]/route.ts`: one proxy forwarding `Authorization` to JLO, same as `api/vouchers/validate`.
- `src/context/treasure-hunt-context.tsx` + `src/components/treasure-hunt/TreasureHuntPanel.tsx`: a provider in `layout.tsx` inside `CustomerAuthProvider`. It does nothing unless `jm_th_campaign` is set and a user is signed in. It fetches progress on mount, on focus, and after a submit, with no interval polling. The panel is collapsible, sits bottom-left above the mobile nav, and is clear of the add-to-cart bar.
- `src/components/product/product-detail-page.tsx`: renders `SubmitTreasureButton` (with confirm dialog, PRD 9.3 copy) when the hunt context is active. It sends the parent product id and is identical on every product.
- `src/app/signup/page.tsx`: honour `?redirect=` (gap 4) for email and Google signup.
- Unverified-email users get a "verify your email to join" state instead of an error.

## 4. Backwards-compatibility risks

| Risk | Mitigation |
|---|---|
| `create-order` change touches every checkout | Owner check only when `owner_customer_id` is set. The atomic consume is behaviour-preserving for valid orders. Test with an ownerless voucher, an owned voucher (right/wrong user), parallel use of a 1-use voucher, and no voucher. |
| Widening `campaign_kind` / `section_type` checks | Additive. The PWA must treat unknown kinds and sections as no-ops. Check `SectionRenderer` defaults before deploying JLO first. |
| PWA and JLO type drift | Ship the type change in both repos in the same release. |
| Products edited or unpublished mid-hunt | Pre-publish check plus a monitoring warning. The answer is matched by product id, so a renamed product still counts. |
| Variations | Match by parent product id. The button sends the parent id on variation pages. |
| Prod-only database | Per standing rule: test on prod with clearly named test campaign, customers and vouchers, then delete them. Never touch real rows. |
| Concurrent uncommitted work on `dev-unified-global-sourcing` | Build on a fresh branch from `main`. Don't mix with global-sourcing changes. |

## 5. Tests

- `node:test` unit tests for each function's input validation and response shape. Assert right and wrong answers give byte-identical bodies apart from the clue.
- SQL checks (run against test rows, then clean up): duplicate join, a second answer for the same clue, skip/replay rejected, submit after `end_date` rejected, lock trigger blocks edits, finalise twice = one voucher.
- Concurrency script: 20 test customers finish with all-correct answers in parallel (`Promise.all` on `th_submit_answer`), assert exactly one `provisional`. 10 parallel `create-order` calls with one 1-use voucher, assert one success.
- Security: anon and customer JWT can't select `campaign_treasures`, `treasure_hunt_*`. `th_*` RPCs not executable by anon/authenticated except `th_public_status`. Grep the PWA build output for treasure product ids.
- End-to-end on a test campaign with a short window: join, solve, close, email, redeem at checkout, order shows `campaign_id`.

## 6. Order of work (about 3 weeks to Christmas)

1. Migration + RPCs + SQL/concurrency tests (backend first, it holds every guarantee).
2. `create-order` / `voucherHelpers` ownership + atomic consume (ship alone first, it's the riskiest change).
3. Four public functions + finaliser.
4. JLO admin page.
5. PWA types, section, proxy, context/panel, product button, signup redirect.
6. End-to-end on prod with test data, then cleanup.

## 7. Decisions (2026-12-05)

1. **Audit gaps 1–4 go to a separate session.** These are the `secret_code` exposure, voucher ownership and per-customer limit at checkout, atomic voucher use, and the signup redirect. That session is on its own branch from `main`. The hunt work here must not edit `create-order.js`, `voucherHelpers.js`, giveaway functions or the PWA signup page. The hunt migration adds `campaign_vouchers.owner_customer_id` with `if not exists`, so the two can land in either order. Checkout enforcement of ownership comes from that session and must be live before the first hunt closes.
2. **Contact details are stored staff-only.** Participants are in `treasure_hunt_participants` (staff-only RLS) and are counted as customer leads. Community organiser contact is in the new `campaign_private_details` table (staff-only).
3. **Marketing opt-in at join.** An unticked box: *"Be the first to get offers like this."* It is separate from taking part. Ticking it sets `customer_notification_prefs.promotions`/`newsletter` to true. Leaving it unticked never removes an existing preference.
4. **Physical prizes use a manual stock hold.** Staff set the prize unit aside before publishing. The publish checklist warns if prize stock is too low. No automatic reservation for Christmas.
5. **Public winner name** is first name plus last initial ("Chinedu O."), from `customers.first_name`/`last_name`.

## 8. Migration draft

`supabase/migrations/20261205163744_treasure_hunt_engine.sql` + `20261205163838_treasure_hunt_revoke_helpers.sql` (applied 2026-12-05, smoke-tested in rolled-back transactions). Differences from section 3:
- The whitelist CHECKs (`campaign_kind`, `section_type`, `email_templates.type`) are widened by reading the live definition and adding the new value, so values added outside migrations are kept.
- Clue positions are ordinal. `th_clue_at(n)` picks the n-th clue by `sequence_position`, so gaps left by deleted clues don't matter.
- `th_join` takes `p_marketing_opt_in`.
- `th_finalize` mints `JM-TH-XXXXXXXXXX`, valid for `campaigns.treasure_hunt_prize_valid_days` (default 30). It sets the winner's `notification_status = 'pending'` for the scheduled function to email. The `treasure_hunt_winner` email template row is still to be seeded, with the template copy.
- Before applying, check against the live DB: the `campaign_vouchers` NOT NULL columns, the `customers.first_name/last_name` columns, the `activity_logs` columns, and the `product_status` value `published`.
