-- M1 / B04 follow-up: Supabase performance advisor findings.
-- 1. auth_rls_initplan: wrap auth.uid() in a scalar subquery so Postgres
--    evaluates it once per statement instead of once per row. Same logic.
-- 2. unindexed_foreign_keys: cover the composite FKs on actor/creator/granter.

alter policy memberships_select on public.memberships
  using (user_id = (select auth.uid()) or private.has_role(tenant_id, array['owner']));

alter policy memberships_insert on public.memberships
  with check (
    private.has_role(tenant_id, array['owner'])
    and user_id <> (select auth.uid())
    and status = 'active'
  );

alter policy memberships_update on public.memberships
  using (private.has_role(tenant_id, array['owner']) and user_id <> (select auth.uid()))
  with check (private.has_role(tenant_id, array['owner']) and user_id <> (select auth.uid()));

alter policy role_grants_select on public.role_grants
  using (user_id = (select auth.uid()) or private.has_role(tenant_id, array['owner']));

alter policy role_grants_insert on public.role_grants
  with check (
    private.has_role(tenant_id, array['owner'])
    and user_id <> (select auth.uid())
    and granted_by = (select auth.uid())
  );

alter policy role_grants_delete on public.role_grants
  using (private.has_role(tenant_id, array['owner']) and user_id <> (select auth.uid()));

alter policy prospects_insert on public.prospects
  with check (
    private.has_role(tenant_id, array['owner', 'analyst'])
    and created_by = (select auth.uid())
  );

alter policy audit_insert on public.audit_events
  with check (private.is_active_member(tenant_id) and actor_id = (select auth.uid()));

create index audit_events_actor_idx on public.audit_events (tenant_id, actor_id);
create index prospects_created_by_idx on public.prospects (tenant_id, created_by);
create index role_grants_granted_by_idx on public.role_grants (tenant_id, granted_by);
