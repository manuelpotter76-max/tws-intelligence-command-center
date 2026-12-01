-- M1 / B05: durable task foundation with idempotency, leases/fencing,
-- cancellation and atomic budget reservation.
-- Requirements: FR07, FR11, JOB01-04, DBSEC-09/10, 7C "API and job contract".
--
-- Money is integer US cents. Nothing here calls a model or fetches a page;
-- M4 plugs real work into these functions.
--
-- Who can do what:
--   * Staff (authenticated): enqueue_task, cancel_task, read tasks; owners set budgets.
--   * Worker (app_worker role only): claim_task, record_usage, complete_task.
--   * Nobody writes the tables directly.

------------------------------------------------------------------------------
-- Worker identity: a database role used only by the future background worker.
------------------------------------------------------------------------------
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'app_worker') then
    create role app_worker nologin noinherit;
  end if;
end $$;

create schema if not exists worker;
revoke all on schema worker from public;
grant usage on schema worker to app_worker;

------------------------------------------------------------------------------
-- Tables
------------------------------------------------------------------------------
create table public.budget_limits (
  tenant_id            uuid primary key references public.tenants (id),
  monthly_cap_cents    integer not null check (monthly_cap_cents >= 0),
  per_task_cap_cents   integer not null check (per_task_cap_cents >= 0),
  updated_by           uuid not null,
  updated_at           timestamptz not null default now(),
  foreign key (tenant_id, updated_by) references public.memberships (tenant_id, user_id)
);

create table public.tasks (
  tenant_id         uuid not null references public.tenants (id),
  id                uuid not null default gen_random_uuid(),
  kind              text not null check (kind in ('w01_review', 'noop_test')),
  status            text not null default 'queued'
                    check (status in ('queued', 'running', 'review', 'completed', 'canceled', 'failed', 'blocked')),
  idempotency_key   text not null check (length(idempotency_key) between 8 and 200),
  payload           jsonb not null default '{}'::jsonb,
  payload_hash      text not null,
  created_by        uuid not null,
  reserved_cents    integer not null check (reserved_cents >= 0),
  spent_cents       integer not null default 0 check (spent_cents >= 0),
  attempts          integer not null default 0 check (attempts >= 0),
  max_attempts      integer not null default 2 check (max_attempts between 1 and 5),
  fence             bigint not null default 0,
  lease_owner       text,
  lease_expires_at  timestamptz,
  cancel_requested  boolean not null default false,
  block_reason      text,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  primary key (tenant_id, id),
  unique (tenant_id, kind, idempotency_key),
  foreign key (tenant_id, created_by) references public.memberships (tenant_id, user_id),
  check (spent_cents <= reserved_cents)
);

create index tasks_claim_idx on public.tasks (status, created_at) where status in ('queued', 'running');
create index tasks_tenant_created_idx on public.tasks (tenant_id, created_at desc);
create index tasks_created_by_idx on public.tasks (tenant_id, created_by);

create table public.usage_ledger (
  tenant_id   uuid not null,
  id          bigint generated always as identity,
  task_id     uuid not null,
  kind        text not null check (kind in ('reserve', 'actual', 'release')),
  cents       integer not null check (cents >= 0),
  fence       bigint,
  note        text,
  created_at  timestamptz not null default now(),
  primary key (tenant_id, id),
  foreign key (tenant_id, task_id) references public.tasks (tenant_id, id)
);

create index usage_ledger_task_idx on public.usage_ledger (tenant_id, task_id);
create index usage_ledger_month_idx on public.usage_ledger (tenant_id, created_at);

-- Ledger rows are permanent.
create trigger usage_ledger_append_only
  before update or delete on public.usage_ledger
  for each row execute function private.reject_change();

------------------------------------------------------------------------------
-- Privileges and RLS: read-only for staff, no direct writes for anyone.
------------------------------------------------------------------------------
revoke all on public.budget_limits, public.tasks, public.usage_ledger from anon, authenticated;
grant select on public.budget_limits, public.tasks, public.usage_ledger to authenticated;

alter table public.budget_limits enable row level security;
alter table public.tasks         enable row level security;
alter table public.usage_ledger  enable row level security;

create policy budget_select on public.budget_limits
  for select to authenticated
  using (private.has_role(tenant_id, array['owner', 'scoped_admin']));

create policy tasks_select on public.tasks
  for select to authenticated
  using (private.has_role(tenant_id, array['owner', 'analyst', 'reviewer']));

create policy usage_select on public.usage_ledger
  for select to authenticated
  using (private.has_role(tenant_id, array['owner', 'scoped_admin']));

------------------------------------------------------------------------------
-- Budget helpers
------------------------------------------------------------------------------

-- Net cents committed this calendar month (UTC): reservations minus releases.
create function private.month_committed_cents(p_tenant uuid)
returns bigint
language sql stable security definer set search_path = ''
as $$
  select coalesce(sum(case kind when 'reserve' then cents when 'release' then -cents else 0 end), 0)
  from public.usage_ledger
  where tenant_id = p_tenant
    and created_at >= date_trunc('month', now() at time zone 'utc') at time zone 'utc';
$$;

-- Return a task's unspent reservation to the month's budget.
create function private.release_unspent(p_tenant uuid, p_task uuid, p_note text)
returns void
language plpgsql security definer set search_path = ''
as $$
declare
  v_unspent integer;
begin
  select reserved_cents - spent_cents into v_unspent
  from public.tasks where tenant_id = p_tenant and id = p_task;
  if v_unspent > 0 then
    insert into public.usage_ledger (tenant_id, task_id, kind, cents, note)
    values (p_tenant, p_task, 'release', v_unspent, p_note);
    update public.tasks set reserved_cents = spent_cents where tenant_id = p_tenant and id = p_task;
  end if;
end;
$$;

------------------------------------------------------------------------------
-- Staff functions
------------------------------------------------------------------------------

create function public.set_budget(p_tenant uuid, p_monthly_cents integer, p_per_task_cents integer)
returns void
language plpgsql security definer set search_path = ''
as $$
begin
  if not private.has_role(p_tenant, array['owner']) then
    raise exception 'Only an owner with MFA can set budgets' using errcode = '42501';
  end if;
  if p_monthly_cents < 0 or p_per_task_cents < 0 or p_per_task_cents > p_monthly_cents then
    raise exception 'Invalid budget' using errcode = '22023';
  end if;
  insert into public.budget_limits (tenant_id, monthly_cap_cents, per_task_cap_cents, updated_by)
  values (p_tenant, p_monthly_cents, p_per_task_cents, auth.uid())
  on conflict (tenant_id) do update
    set monthly_cap_cents = excluded.monthly_cap_cents,
        per_task_cap_cents = excluded.per_task_cap_cents,
        updated_by = excluded.updated_by,
        updated_at = now();
  insert into public.audit_events (tenant_id, actor_id, action, detail)
  values (p_tenant, auth.uid(), 'budget.set',
          jsonb_build_object('monthly_cents', p_monthly_cents, 'per_task_cents', p_per_task_cents));
end;
$$;

-- JOB01/JOB02 + JOB04: idempotent creation with atomic budget reservation.
create function public.enqueue_task(
  p_tenant uuid, p_kind text, p_idempotency_key text, p_payload jsonb, p_budget_cents integer
)
returns uuid
language plpgsql security definer set search_path = ''
as $$
declare
  v_actor  uuid := auth.uid();
  v_hash   text := encode(sha256(convert_to(coalesce(p_payload, '{}'::jsonb)::text, 'utf8')), 'hex');
  v_limit  public.budget_limits%rowtype;
  v_task   public.tasks%rowtype;
  v_id     uuid;
begin
  if not private.has_role(p_tenant, array['owner', 'analyst']) then
    raise exception 'Only owners and analysts can start tasks' using errcode = '42501';
  end if;
  if p_budget_cents is null or p_budget_cents < 0 then
    raise exception 'Budget must be zero or more cents' using errcode = '22023';
  end if;

  -- Serialize budget decisions per tenant: lock the tenant's budget row.
  select * into v_limit from public.budget_limits where tenant_id = p_tenant for update;
  if not found then
    raise exception 'No budget set for this workspace' using errcode = 'P0002';
  end if;

  -- Same key: same payload returns the same task; different payload conflicts.
  select * into v_task from public.tasks
  where tenant_id = p_tenant and kind = p_kind and idempotency_key = p_idempotency_key;
  if found then
    if v_task.payload_hash = v_hash then
      return v_task.id;
    end if;
    raise exception 'Idempotency key reused with a different request' using errcode = '23505';
  end if;

  if p_budget_cents > v_limit.per_task_cap_cents then
    raise exception 'Task budget exceeds the per-task cap' using errcode = '54000';
  end if;
  if private.month_committed_cents(p_tenant) + p_budget_cents > v_limit.monthly_cap_cents then
    raise exception 'Monthly budget cap reached' using errcode = '54000';
  end if;

  insert into public.tasks (tenant_id, kind, idempotency_key, payload, payload_hash, created_by, reserved_cents)
  values (p_tenant, p_kind, p_idempotency_key, coalesce(p_payload, '{}'::jsonb), v_hash, v_actor, p_budget_cents)
  returning id into v_id;

  insert into public.usage_ledger (tenant_id, task_id, kind, cents, note)
  values (p_tenant, v_id, 'reserve', p_budget_cents, 'enqueue');

  insert into public.audit_events (tenant_id, actor_id, action, target, detail)
  values (p_tenant, v_actor, 'task.enqueue', v_id::text,
          jsonb_build_object('kind', p_kind, 'reserved_cents', p_budget_cents));
  return v_id;
end;
$$;

-- Queued tasks cancel at once; running tasks are flagged and the worker's
-- next call is refused.
create function public.cancel_task(p_tenant uuid, p_task uuid)
returns text
language plpgsql security definer set search_path = ''
as $$
declare
  v_actor uuid := auth.uid();
  v_task  public.tasks%rowtype;
  v_result text;
begin
  select * into v_task from public.tasks where tenant_id = p_tenant and id = p_task for update;
  if not found then
    raise exception 'Task not found' using errcode = 'P0002';
  end if;
  if not (private.has_role(p_tenant, array['owner'])
          or (private.has_role(p_tenant, array['analyst']) and v_task.created_by = v_actor)) then
    raise exception 'Only an owner or the task creator can cancel' using errcode = '42501';
  end if;

  if v_task.status = 'queued' then
    update public.tasks set status = 'canceled', updated_at = now() where tenant_id = p_tenant and id = p_task;
    perform private.release_unspent(p_tenant, p_task, 'canceled before start');
    v_result := 'canceled';
  elsif v_task.status = 'running' then
    update public.tasks set cancel_requested = true, updated_at = now() where tenant_id = p_tenant and id = p_task;
    v_result := 'cancel_requested';
  else
    raise exception 'Task is already %', v_task.status using errcode = '55000';
  end if;

  insert into public.audit_events (tenant_id, actor_id, action, target, detail)
  values (p_tenant, v_actor, 'task.cancel', p_task::text, jsonb_build_object('result', v_result));
  return v_result;
end;
$$;

------------------------------------------------------------------------------
-- Worker functions (app_worker only)
------------------------------------------------------------------------------

-- Claim the oldest runnable task. Expired leases are reclaimable; every claim
-- gets a new fence number so the previous holder can no longer write.
create function worker.claim_task(p_worker text, p_lease_seconds integer default 120)
returns table (tenant_id uuid, task_id uuid, kind text, fence bigint, payload jsonb, reserved_cents integer)
language plpgsql security definer set search_path = ''
as $$
declare
  v_task public.tasks%rowtype;
  v_member_active boolean;
begin
  if p_lease_seconds not between 10 and 900 then
    raise exception 'Lease must be 10 to 900 seconds' using errcode = '22023';
  end if;

  loop
    select t.* into v_task
    from public.tasks t
    where (t.status = 'queued' and not t.cancel_requested)
       or (t.status = 'running' and t.lease_expires_at < now())
    order by t.created_at
    for update skip locked
    limit 1;
    if not found then
      return;
    end if;

    -- Out of attempts: fail it, release money, look for the next one.
    if v_task.attempts >= v_task.max_attempts or v_task.cancel_requested then
      update public.tasks t
         set status = case when v_task.cancel_requested then 'canceled' else 'failed' end,
             block_reason = case when v_task.cancel_requested then null else 'lease expired too many times' end,
             lease_owner = null, lease_expires_at = null, updated_at = now()
       where t.tenant_id = v_task.tenant_id and t.id = v_task.id;
      perform private.release_unspent(v_task.tenant_id, v_task.id, 'not completed');
      continue;
    end if;

    -- SEC02: re-check that the requester still has access before any work.
    select exists (
      select 1 from public.memberships m
      join public.role_grants g on g.tenant_id = m.tenant_id and g.user_id = m.user_id
      where m.tenant_id = v_task.tenant_id and m.user_id = v_task.created_by
        and m.status = 'active' and g.role in ('owner', 'analyst')
    ) into v_member_active;
    if not v_member_active then
      update public.tasks t
         set status = 'blocked', block_reason = 'requester access revoked',
             lease_owner = null, lease_expires_at = null, updated_at = now()
       where t.tenant_id = v_task.tenant_id and t.id = v_task.id;
      perform private.release_unspent(v_task.tenant_id, v_task.id, 'blocked: access revoked');
      continue;
    end if;

    update public.tasks t
       set status = 'running',
           attempts = t.attempts + 1,
           fence = t.fence + 1,
           lease_owner = left(p_worker, 100),
           lease_expires_at = now() + make_interval(secs => p_lease_seconds),
           updated_at = now()
     where t.tenant_id = v_task.tenant_id and t.id = v_task.id
     returning t.tenant_id, t.id, t.kind, t.fence, t.payload, t.reserved_cents
          into tenant_id, task_id, kind, fence, payload, reserved_cents;
    return next;
    return;
  end loop;
end;
$$;

-- Internal: lock a task and prove the caller still holds the current lease.
create function private.lock_for_worker(p_tenant uuid, p_task uuid, p_fence bigint)
returns public.tasks
language plpgsql security definer set search_path = ''
as $$
declare
  v_task public.tasks%rowtype;
begin
  select * into v_task from public.tasks where tenant_id = p_tenant and id = p_task for update;
  if not found then
    raise exception 'Task not found' using errcode = 'P0002';
  end if;
  if v_task.status <> 'running' or v_task.fence <> p_fence or v_task.lease_expires_at < now() then
    raise exception 'Stale lease: another worker owns this task now' using errcode = '40001';
  end if;
  return v_task;
end;
$$;

-- Record real spend against the reservation. Refuses on cancel or overspend.
create function worker.record_usage(p_tenant uuid, p_task uuid, p_fence bigint, p_cents integer, p_note text default null)
returns integer
language plpgsql security definer set search_path = ''
as $$
declare
  v_task public.tasks%rowtype;
begin
  v_task := private.lock_for_worker(p_tenant, p_task, p_fence);
  if v_task.cancel_requested then
    raise exception 'Task was canceled' using errcode = '57014';
  end if;
  if p_cents is null or p_cents < 0 then
    raise exception 'Usage must be zero or more cents' using errcode = '22023';
  end if;
  if v_task.spent_cents + p_cents > v_task.reserved_cents then
    update public.tasks set status = 'blocked', block_reason = 'budget reservation exhausted',
           lease_owner = null, lease_expires_at = null, updated_at = now()
     where tenant_id = p_tenant and id = p_task;
    perform private.release_unspent(p_tenant, p_task, 'blocked: over budget');
    -- The block above must persist, so report the refusal as a result, not an error.
    return -1;
  end if;
  update public.tasks set spent_cents = spent_cents + p_cents, updated_at = now()
   where tenant_id = p_tenant and id = p_task;
  insert into public.usage_ledger (tenant_id, task_id, kind, cents, fence, note)
  values (p_tenant, p_task, 'actual', p_cents, p_fence, left(p_note, 200));
  return v_task.reserved_cents - v_task.spent_cents - p_cents;
end;
$$;

-- Finish the task. A canceled task can only be finished as canceled.
create function worker.complete_task(p_tenant uuid, p_task uuid, p_fence bigint, p_status text, p_reason text default null)
returns void
language plpgsql security definer set search_path = ''
as $$
declare
  v_task public.tasks%rowtype;
  v_status text := p_status;
begin
  if p_status not in ('review', 'completed', 'failed', 'canceled') then
    raise exception 'Unknown final status' using errcode = '22023';
  end if;
  v_task := private.lock_for_worker(p_tenant, p_task, p_fence);
  if v_task.cancel_requested then
    v_status := 'canceled';
  end if;
  update public.tasks
     set status = v_status,
         block_reason = case when v_status = 'failed' then left(p_reason, 300) else null end,
         lease_owner = null, lease_expires_at = null, updated_at = now()
   where tenant_id = p_tenant and id = p_task;
  perform private.release_unspent(p_tenant, p_task, 'finished: ' || v_status);
end;
$$;

------------------------------------------------------------------------------
-- Grants
------------------------------------------------------------------------------
revoke all on function private.month_committed_cents(uuid) from public;
revoke all on function private.release_unspent(uuid, uuid, text) from public;
revoke all on function private.lock_for_worker(uuid, uuid, bigint) from public;
revoke all on function public.set_budget(uuid, integer, integer) from public, anon;
revoke all on function public.enqueue_task(uuid, text, text, jsonb, integer) from public, anon;
revoke all on function public.cancel_task(uuid, uuid) from public, anon;
revoke all on function worker.claim_task(text, integer) from public;
revoke all on function worker.record_usage(uuid, uuid, bigint, integer, text) from public;
revoke all on function worker.complete_task(uuid, uuid, bigint, text, text) from public;

grant execute on function public.set_budget(uuid, integer, integer) to authenticated;
grant execute on function public.enqueue_task(uuid, text, text, jsonb, integer) to authenticated;
grant execute on function public.cancel_task(uuid, uuid) to authenticated;
grant execute on function worker.claim_task(text, integer) to app_worker;
grant execute on function worker.record_usage(uuid, uuid, bigint, integer, text) to app_worker;
grant execute on function worker.complete_task(uuid, uuid, bigint, text, text) to app_worker;
