-- AI cost per Skola task for a submission (re-runs after answers or reviewer feedback are new tasks).
-- ai_cost_usd stays the total the dashboard shows.
alter table public.product_submissions
  add column if not exists ai_task_costs jsonb not null default '{}'::jsonb;
