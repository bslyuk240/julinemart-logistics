-- campaign_vouchers_select_authenticated was using (true): any signed-in
-- storefront customer could list every voucher code with the anon key.
-- Only staff roles whose dashboard pages read the table directly keep SELECT:
-- Vouchers (admin), Giveaways (admin, manager), Campaigns voucher picker
-- (admin, manager, social_media_manager). Netlify functions and the PWA server
-- use the service role and are unaffected.
drop policy if exists campaign_vouchers_select_authenticated on public.campaign_vouchers;
drop policy if exists campaign_vouchers_select_staff on public.campaign_vouchers;
create policy campaign_vouchers_select_staff on public.campaign_vouchers
  for select to authenticated
  using (exists (
    select 1 from public.users u
    where u.id = auth.uid() and u.role in ('admin', 'manager', 'social_media_manager')
  ));
