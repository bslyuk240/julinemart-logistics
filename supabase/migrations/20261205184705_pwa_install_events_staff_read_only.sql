-- Reads were open to everyone ("Admin read pwa events" was USING (true)) and to
-- every signed-in customer. Only JLO staff dashboards read this table; the
-- storefront writes through its server route.
drop policy if exists "Admin read pwa events" on pwa_install_events;
drop policy if exists "authenticated users can read pwa_install_events" on pwa_install_events;
create policy pwa_install_events_staff_select on pwa_install_events
  for select to authenticated
  using (exists (select 1 from users u where u.id = auth.uid()));
