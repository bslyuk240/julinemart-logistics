-- Defence in depth: th_* helpers are SECURITY INVOKER (RLS already hides
-- campaign_treasures from customers), but nothing outside the th_* RPCs
-- needs to call them.
revoke all on function th_clue_at(uuid, integer) from public, anon, authenticated;
revoke all on function th_total_clues(uuid) from public, anon, authenticated;
revoke all on function th_is_open(campaigns) from public, anon, authenticated;
revoke all on function th_lock_treasures() from public, anon, authenticated;
grant execute on function th_clue_at(uuid, integer) to service_role;
grant execute on function th_total_clues(uuid) to service_role;
grant execute on function th_is_open(campaigns) to service_role;
