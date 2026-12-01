-- M1 / B04: identity, tenancy, minimal prospects and audit.
-- Requirements: FR01, SEC01, SEC02, DBSEC-02/03/06/07/08, M0.5 sections 2-4.
--
-- Rules enforced here:
--   * Every tenant-owned row carries tenant_id; relationships use composite
--     (tenant_id, ...) foreign keys so a row can never point across tenants.
--   * Row Level Security is on for every table. No policy = no access.
--   * Membership must be active on every check (revocation is immediate).
--   * Nobody can change their own roles. Audit events are append-only.
--   * The anon role gets nothing.

create extension if not exists pgcrypto;

-- Helper functions live outside the API-exposed schema.
create schema if not exists private;
revoke all on schema private from public;
grant usage on schema private to authenticated;

------------------------------------------------------------------------------
-- Tables
------------------------------------------------------------------------------

create table public.tenants (
  id          uuid primary key default gen_random_uuid(),
  name        text not null check (length(name) between 1 and 200),
  kind        text not null check (kind in ('internal', 'client')),
  created_at  timestamptz not null default now()
);

create table public.memberships (
  tenant_id           uuid not null references public.tenants (id),
  user_id             uuid not null references auth.users (id),
  status              text not null default 'active' check (status in ('active', 'revoked')),
  permission_version  integer not null default 1 check (permission_version > 0),
  created_at          timestamptz not null default now(),
  revoked_at          timestamptz,
  primary key (tenant_id, user_id),
  check ((status = 'revoked') = (revoked_at is not null))
);

create table public.role_grants (
  tenant_id   uuid not null,
  user_id     uuid not null,
  role        text not null check (role in ('owner', 'analyst', 'reviewer', 'knowledge_steward', 'scoped_admin')),
  granted_by  uuid not null,
  created_at  timestamptz not null default now(),
  primary key (tenant_id, user_id, role),
  foreign key (tenant_id, user_id) references public.memberships (tenant_id, user_id),
  foreign key (tenant_id, granted_by) references public.memberships (tenant_id, user_id)
);

-- Minimal public business identity (FR03). Not a CRM.
create table public.prospects (
  tenant_id      uuid not null,
  id             uuid not null default gen_random_uuid(),
  business_name  text not null check (length(business_name) between 1 and 300),
  website_url    text check (website_url ~ '^https?://'),
  created_by     uuid not null,
  created_at     timestamptz not null default now(),
  primary key (tenant_id, id),
  foreign key (tenant_id) references public.tenants (id),
  foreign key (tenant_id, created_by) references public.memberships (tenant_id, user_id)
);

create table public.audit_events (
  tenant_id   uuid not null,
  id          bigint generated always as identity,
  actor_id    uuid not null,
  action      text not null check (length(action) between 1 and 100),
  target      text,
  detail      jsonb not null default '{}'::jsonb,
  created_at  timestamptz not null default now(),
  primary key (tenant_id, id),
  foreign key (tenant_id, actor_id) references public.memberships (tenant_id, user_id)
);

create index role_grants_user_idx on public.role_grants (user_id);
create index memberships_user_idx on public.memberships (user_id);
create index prospects_tenant_created_idx on public.prospects (tenant_id, created_at desc);
create index audit_events_tenant_created_idx on public.audit_events (tenant_id, created_at desc);

------------------------------------------------------------------------------
-- Authorization helpers (security definer so policies can read memberships
-- without recursive RLS). Pinned search_path prevents hijacking.
------------------------------------------------------------------------------

create function private.is_active_member(p_tenant uuid)
returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1 from public.memberships m
    where m.tenant_id = p_tenant
      and m.user_id = auth.uid()
      and m.status = 'active'
  );
$$;

create function private.has_role(p_tenant uuid, p_roles text[])
returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1
    from public.memberships m
    join public.role_grants g
      on g.tenant_id = m.tenant_id and g.user_id = m.user_id
    where m.tenant_id = p_tenant
      and m.user_id = auth.uid()
      and m.status = 'active'
      and g.role = any (p_roles)
  );
$$;

revoke all on function private.is_active_member(uuid) from public;
revoke all on function private.has_role(uuid, text[]) from public;
grant execute on function private.is_active_member(uuid) to authenticated;
grant execute on function private.has_role(uuid, text[]) to authenticated;

------------------------------------------------------------------------------
-- Privileges: anon gets nothing; authenticated gets only what policies allow.
------------------------------------------------------------------------------

revoke all on public.tenants, public.memberships, public.role_grants,
              public.prospects, public.audit_events from anon, authenticated;

grant select on public.tenants to authenticated;
grant select, insert, update on public.memberships to authenticated;
grant select, insert, delete on public.role_grants to authenticated;
grant select, insert, update on public.prospects to authenticated;
grant select, insert on public.audit_events to authenticated;

alter table public.tenants      enable row level security;
alter table public.memberships  enable row level security;
alter table public.role_grants  enable row level security;
alter table public.prospects    enable row level security;
alter table public.audit_events enable row level security;

-- Note: RLS is deliberately NOT forced on the table owner. The owner is the
-- migration/admin identity only, and the security-definer helpers above run
-- as the owner; forcing RLS would make them re-enter these policies.

------------------------------------------------------------------------------
-- Policies
------------------------------------------------------------------------------

-- Tenants: visible only to active members. Created by migrations/admin only.
create policy tenants_select on public.tenants
  for select to authenticated
  using (private.is_active_member(id));

-- Memberships: you see your own; owners see their tenant's.
create policy memberships_select on public.memberships
  for select to authenticated
  using (user_id = auth.uid() or private.has_role(tenant_id, array['owner']));

-- Owners invite others (never themselves) into their tenant.
create policy memberships_insert on public.memberships
  for insert to authenticated
  with check (
    private.has_role(tenant_id, array['owner'])
    and user_id <> auth.uid()
    and status = 'active'
  );

-- Owners revoke or restore others (never themselves).
create policy memberships_update on public.memberships
  for update to authenticated
  using (private.has_role(tenant_id, array['owner']) and user_id <> auth.uid())
  with check (private.has_role(tenant_id, array['owner']) and user_id <> auth.uid());

-- Role grants: see your own; owners see their tenant's.
create policy role_grants_select on public.role_grants
  for select to authenticated
  using (user_id = auth.uid() or private.has_role(tenant_id, array['owner']));

-- Only owners grant/remove roles, never on themselves, and granted_by is them.
create policy role_grants_insert on public.role_grants
  for insert to authenticated
  with check (
    private.has_role(tenant_id, array['owner'])
    and user_id <> auth.uid()
    and granted_by = auth.uid()
  );

create policy role_grants_delete on public.role_grants
  for delete to authenticated
  using (private.has_role(tenant_id, array['owner']) and user_id <> auth.uid());

-- Prospects: readable by working roles; written by owners and analysts.
create policy prospects_select on public.prospects
  for select to authenticated
  using (private.has_role(tenant_id, array['owner', 'analyst', 'reviewer']));

create policy prospects_insert on public.prospects
  for insert to authenticated
  with check (
    private.has_role(tenant_id, array['owner', 'analyst'])
    and created_by = auth.uid()
  );

create policy prospects_update on public.prospects
  for update to authenticated
  using (private.has_role(tenant_id, array['owner', 'analyst']))
  with check (private.has_role(tenant_id, array['owner', 'analyst']));

-- Audit: owners and scoped admins read; members append as themselves only.
create policy audit_select on public.audit_events
  for select to authenticated
  using (private.has_role(tenant_id, array['owner', 'scoped_admin']));

create policy audit_insert on public.audit_events
  for insert to authenticated
  with check (private.is_active_member(tenant_id) and actor_id = auth.uid());

------------------------------------------------------------------------------
-- Immutability guards
------------------------------------------------------------------------------

create function private.reject_change()
returns trigger
language plpgsql set search_path = ''
as $$
begin
  raise exception '% on %.% is not allowed', tg_op, tg_table_schema, tg_table_name
    using errcode = 'insufficient_privilege';
end;
$$;

-- Audit events can never be edited or deleted, by anyone, through SQL.
create trigger audit_events_append_only
  before update or delete on public.audit_events
  for each row execute function private.reject_change();

-- A prospect can't be moved to another tenant or re-attributed.
create function private.prospects_lock_keys()
returns trigger
language plpgsql set search_path = ''
as $$
begin
  if new.tenant_id <> old.tenant_id or new.id <> old.id or new.created_by <> old.created_by then
    raise exception 'tenant_id, id and created_by are immutable'
      using errcode = 'insufficient_privilege';
  end if;
  return new;
end;
$$;

create trigger prospects_lock_keys
  before update on public.prospects
  for each row execute function private.prospects_lock_keys();

-- Revocation bumps permission_version and stamps revoked_at.
create function private.memberships_on_status()
returns trigger
language plpgsql set search_path = ''
as $$
begin
  if new.tenant_id <> old.tenant_id or new.user_id <> old.user_id then
    raise exception 'tenant_id and user_id are immutable'
      using errcode = 'insufficient_privilege';
  end if;
  if new.status <> old.status then
    new.permission_version := old.permission_version + 1;
    new.revoked_at := case when new.status = 'revoked' then now() else null end;
  end if;
  return new;
end;
$$;

create trigger memberships_on_status
  before update on public.memberships
  for each row execute function private.memberships_on_status();
