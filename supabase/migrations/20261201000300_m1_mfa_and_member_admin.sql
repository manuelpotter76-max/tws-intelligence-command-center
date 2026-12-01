-- M1 / B03: MFA-gated privileged roles and audited member administration.
-- Requirements: FR01, FR09, SEC01/02, DBSEC-06/07/08, M0.5 section 4
-- ("MFA/re-auth for privilege and policy changes").
--
-- 1. Owner and scoped_admin roles only count when the session passed MFA
--    (JWT claim aal = 'aal2'). A stolen password alone grants nothing
--    privileged, enforced in the database, not just the UI.
-- 2. Membership changes go only through functions that also write the audit
--    log, so no change can happen without a record.

create or replace function private.has_role(p_tenant uuid, p_roles text[])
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
      and (
        g.role not in ('owner', 'scoped_admin')
        or coalesce(auth.jwt() ->> 'aal', 'aal1') = 'aal2'
      )
  );
$$;

-- Direct writes to memberships/role_grants are closed; use the functions below.
revoke insert, update on public.memberships from authenticated;
revoke insert, delete on public.role_grants from authenticated;

------------------------------------------------------------------------------
-- invite_member: owner adds an existing account to the tenant with a role.
-- Accounts are created by the owner in Supabase Auth (public sign-up is off).
------------------------------------------------------------------------------
create function public.invite_member(p_tenant uuid, p_email text, p_role text)
returns uuid
language plpgsql security definer set search_path = ''
as $$
declare
  v_actor uuid := auth.uid();
  v_user  uuid;
begin
  if not private.has_role(p_tenant, array['owner']) then
    raise exception 'Only an owner with MFA can add members' using errcode = '42501';
  end if;
  if p_role not in ('owner', 'analyst', 'reviewer', 'knowledge_steward', 'scoped_admin') then
    raise exception 'Unknown role' using errcode = '22023';
  end if;

  select u.id into v_user from auth.users u where lower(u.email) = lower(trim(p_email));
  if v_user is null then
    raise exception 'No account exists for that email yet' using errcode = 'P0002';
  end if;
  if v_user = v_actor then
    raise exception 'You cannot change your own access' using errcode = '42501';
  end if;

  insert into public.memberships (tenant_id, user_id)
  values (p_tenant, v_user)
  on conflict (tenant_id, user_id) do update
    set status = 'active'
    where public.memberships.status = 'revoked';

  insert into public.role_grants (tenant_id, user_id, role, granted_by)
  values (p_tenant, v_user, p_role, v_actor)
  on conflict do nothing;

  insert into public.audit_events (tenant_id, actor_id, action, target, detail)
  values (p_tenant, v_actor, 'member.invite', v_user::text, jsonb_build_object('role', p_role));

  return v_user;
end;
$$;

------------------------------------------------------------------------------
-- set_member_status: owner revokes or restores someone else's access.
------------------------------------------------------------------------------
create function public.set_member_status(p_tenant uuid, p_user uuid, p_status text)
returns void
language plpgsql security definer set search_path = ''
as $$
declare
  v_actor uuid := auth.uid();
begin
  if not private.has_role(p_tenant, array['owner']) then
    raise exception 'Only an owner with MFA can change access' using errcode = '42501';
  end if;
  if p_user = v_actor then
    raise exception 'You cannot change your own access' using errcode = '42501';
  end if;
  if p_status not in ('active', 'revoked') then
    raise exception 'Unknown status' using errcode = '22023';
  end if;

  update public.memberships
     set status = p_status
   where tenant_id = p_tenant and user_id = p_user and status <> p_status;
  if not found then
    raise exception 'Member not found or already %', p_status using errcode = 'P0002';
  end if;

  insert into public.audit_events (tenant_id, actor_id, action, target)
  values (p_tenant, v_actor,
          case p_status when 'revoked' then 'member.revoke' else 'member.restore' end,
          p_user::text);
end;
$$;

------------------------------------------------------------------------------
-- tenant_members: member list with emails. Owners see everyone in the
-- tenant; everyone else sees only their own row. Never crosses tenants.
------------------------------------------------------------------------------
create function public.tenant_members(p_tenant uuid)
returns table (user_id uuid, email text, status text, roles text[], created_at timestamptz)
language sql stable security definer set search_path = ''
as $$
  select m.user_id,
         u.email::text,
         m.status,
         coalesce(array_agg(g.role order by g.role) filter (where g.role is not null), '{}'),
         m.created_at
  from public.memberships m
  join auth.users u on u.id = m.user_id
  left join public.role_grants g on g.tenant_id = m.tenant_id and g.user_id = m.user_id
  where m.tenant_id = p_tenant
    and (
      private.has_role(p_tenant, array['owner'])
      or (m.user_id = auth.uid() and private.is_active_member(p_tenant))
    )
  group by m.user_id, u.email, m.status, m.created_at
  order by m.created_at;
$$;

revoke all on function public.invite_member(uuid, text, text) from public, anon;
revoke all on function public.set_member_status(uuid, uuid, text) from public, anon;
revoke all on function public.tenant_members(uuid) from public, anon;
grant execute on function public.invite_member(uuid, text, text) to authenticated;
grant execute on function public.set_member_status(uuid, uuid, text) to authenticated;
grant execute on function public.tenant_members(uuid) to authenticated;
