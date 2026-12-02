-- M4-6: the background worker's own database login, and library methods for drafting.
-- ADR-0005 (worker), DBSEC-09/10, KNO grants.
--
-- audit_worker is the only login the worker holds. It can do exactly what the
-- app_worker role can do: call the worker.* functions. It cannot read or write
-- tables, cannot call staff functions, and cannot see the knowledge schema.
-- The migration creates it WITHOUT a password, so it cannot sign in until the
-- owner sets one in the Supabase SQL editor (the password never passes through
-- code, CI or chat).

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'audit_worker') then
    create role audit_worker login inherit nosuperuser nocreatedb nocreaterole noreplication nobypassrls connection limit 5;
  end if;
end $$;
grant app_worker to audit_worker;
grant select on public.tasks, public.audit_reports to audit_worker;
alter role audit_worker set statement_timeout = '30s';
alter role audit_worker set idle_in_transaction_session_timeout = '60s';

-- Methods the L01 draft may cite. A fixed list: the worker never searches freely.
create function worker.audit_methods(p_tenant uuid, p_task uuid, p_fence bigint)
returns table (entry_id text, namespace text, excerpt text, snapshot_id uuid)
language plpgsql security definer set search_path = ''
as $$
declare
  v_ids constant text[] := array['TWS-DT-009', 'TWS-DT-010', 'TWS-DT-073', 'TWS-DT-074', 'TWS-DT-075',
                                 'TWS-DT-076', 'TWS-DT-080', 'TWS-DT-081'];
  v_task     public.tasks%rowtype;
  v_snapshot uuid;
  v_ns       text[];
  v_returned text[];
begin
  if not private.audit_worker_guard(p_tenant, p_task, p_fence) then
    return;
  end if;
  select * into v_task from public.tasks where tenant_id = p_tenant and id = p_task;

  -- Namespaces the requester may use for audit drafting, through an active grant.
  select coalesce(array_agg(distinct ns), '{}') into v_ns
  from public.knowledge_grants g
  join public.role_grants r on r.tenant_id = g.tenant_id and r.role = g.role and r.user_id = v_task.created_by
  cross join lateral unnest(g.namespaces) ns
  where g.tenant_id = p_tenant and g.purpose = 'audit_drafting'
    and g.revoked_at is null and (g.expires_at is null or g.expires_at > now());

  select ap.snapshot_id into v_snapshot from knowledge.active_pointer ap where ap.singleton;

  if not ('provisional_framework' = any (v_ns)) or v_snapshot is null then
    insert into public.retrieval_runs (tenant_id, actor_id, purpose, snapshot_id, exact_ids, status)
    values (p_tenant, v_task.created_by, 'audit_drafting', v_snapshot, v_ids,
            case when v_snapshot is null then 'unavailable' else 'unauthorized' end);
    return;
  end if;

  return query
    select distinct on (e.entry_id) e.entry_id, e.namespace, left(e.body, 1200), e.snapshot_id
    from knowledge.entries e
    where e.snapshot_id = v_snapshot and e.entry_id = any (v_ids) and e.namespace = any (v_ns)
    order by e.entry_id, e.path, e.start_byte;

  select coalesce(array_agg(distinct e.entry_id), '{}') into v_returned
  from knowledge.entries e
  where e.snapshot_id = v_snapshot and e.entry_id = any (v_ids) and e.namespace = any (v_ns);

  insert into public.retrieval_runs (tenant_id, actor_id, purpose, snapshot_id, exact_ids, status, returned, missing_ids)
  values (p_tenant, v_task.created_by, 'audit_drafting', v_snapshot, v_ids,
          case when cardinality(v_returned) = cardinality(v_ids) then 'success' else 'partial' end,
          v_returned, array(select unnest(v_ids) except select unnest(v_returned)));
end;
$$;

revoke all on function worker.audit_methods(uuid, uuid, bigint) from public;
grant execute on function worker.audit_methods(uuid, uuid, bigint) to app_worker;
