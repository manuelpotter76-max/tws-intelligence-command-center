-- M1 / B06: covering index for budget_limits (tenant_id, updated_by) foreign key.
-- Flagged by the Supabase performance advisor after B05.
create index if not exists budget_limits_updated_by_idx on public.budget_limits (tenant_id, updated_by);
