-- M2 / knowledge engine: immutable snapshots, grants, activation and rollback.
-- Requirements: FR02, FR10, KNO01-02, KNO-M03-02/08/09/13, DBSEC-04/05. ADR-0003.
--
-- Rules enforced here:
--   * The corpus lives in schema `knowledge`, which the API does not expose.
--     Staff never read corpus tables directly; they go through functions
--     that check grants before anything is ranked or returned.
--   * Only the knowledge_importer role can stage. A staged snapshot is
--     immutable. A failed staging run never touches the active snapshot.
--   * Only an owner (with MFA) of an internal workspace can activate, roll
--     back, revoke snapshots or change grants. Each action is audited.
--   * Retrieved text is data. Nothing here lets corpus content grant access.

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'knowledge_importer') then
    create role knowledge_importer nologin noinherit;
  end if;
end $$;

create schema if not exists knowledge;
revoke all on schema knowledge from public;
grant usage on schema knowledge to knowledge_importer;

------------------------------------------------------------------------------
-- Tables
------------------------------------------------------------------------------

create table knowledge.snapshots (
  id                 uuid primary key default gen_random_uuid(),
  repo               text not null,
  commit_sha         text not null check (commit_sha ~ '^[0-9a-f]{40}$'),
  manifest_blob_sha  text not null check (manifest_blob_sha ~ '^[0-9a-f]{40}$'),
  parser_version     text not null,
  state              text not null default 'staging'
                     check (state in ('staging', 'staged', 'failed', 'active', 'superseded', 'revoked')),
  expected_counts    jsonb not null,
  counts             jsonb,
  stage_report       jsonb not null default '{}'::jsonb,
  failure            text,
  staged_at          timestamptz,
  activated_by       uuid,
  activated_at       timestamptz,
  revoked_at         timestamptz,
  revoke_reason      text,
  created_at         timestamptz not null default now()
);

-- array_to_string is only STABLE; joining a text[] with a space is safe to mark immutable.
create function knowledge.join_words(p text[])
returns text
language sql immutable parallel safe set search_path = ''
as $$ select coalesce(array_to_string(p, ' '), '') $$;

-- Evidence classes double as access namespaces.
create table knowledge.documents (
  snapshot_id  uuid not null references knowledge.snapshots (id),
  path         text not null,
  blob_sha     text not null check (blob_sha ~ '^[0-9a-f]{40}$'),
  sha256       text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  bytes        integer not null check (bytes > 0),
  title        text,
  doc_status   text,
  namespace    text not null check (namespace in
               ('provisional_doctrine', 'proposed_experiment', 'provisional_research', 'provisional_framework', 'reference')),
  primary key (snapshot_id, path)
);

create table knowledge.entries (
  snapshot_id   uuid not null,
  entry_id      text not null check (entry_id ~ '^(TWS-DT-\d{3}|TWS-\d{3,4}|EXP-\d{3,4}|RES-\d{3})$'),
  kind          text not null check (kind in ('doctrine', 'experiment', 'research', 'tool')),
  namespace     text not null check (namespace in
               ('provisional_doctrine', 'proposed_experiment', 'provisional_research', 'provisional_framework', 'reference')),
  path          text not null,
  heading_path  text[] not null default '{}',
  start_line    integer not null check (start_line > 0),
  end_line      integer not null check (end_line >= start_line),
  start_byte    integer not null check (start_byte >= 0),
  end_byte      integer not null check (end_byte > start_byte),
  body          text not null,
  table_header  text,
  limitations   text[] not null default '{}',
  primary key (snapshot_id, entry_id, path, start_byte),
  foreign key (snapshot_id, path) references knowledge.documents (snapshot_id, path)
);

create table knowledge.chunks (
  snapshot_id    uuid not null,
  chunk_id       text not null check (chunk_id ~ '^[0-9a-f]{32}$'),
  path           text not null,
  namespace      text not null check (namespace in
               ('provisional_doctrine', 'proposed_experiment', 'provisional_research', 'provisional_framework', 'reference')),
  heading_path   text[] not null default '{}',
  start_line     integer not null check (start_line > 0),
  end_line       integer not null check (end_line >= start_line),
  start_byte     integer not null check (start_byte >= 0),
  end_byte       integer not null check (end_byte > start_byte),
  body           text not null,
  approx_tokens  integer not null check (approx_tokens > 0),
  entry_ids      text[] not null default '{}',
  mentions       text[] not null default '{}',
  content_hash   text generated always as (md5(regexp_replace(lower(body), '\s+', ' ', 'g'))) stored,
  search         tsvector generated always as (
                   setweight(to_tsvector('english'::regconfig, knowledge.join_words(heading_path)), 'A') ||
                   setweight(to_tsvector('english'::regconfig, body), 'B')
                 ) stored,
  primary key (snapshot_id, chunk_id),
  foreign key (snapshot_id, path) references knowledge.documents (snapshot_id, path)
);

create index chunks_search_idx on knowledge.chunks using gin (search);
create index chunks_entry_ids_idx on knowledge.chunks using gin (entry_ids);
create index entries_lookup_idx on knowledge.entries (snapshot_id, entry_id);
create index entries_path_idx on knowledge.entries (snapshot_id, path);
create index chunks_path_idx on knowledge.chunks (snapshot_id, path);

-- One row: the active snapshot. Activation and rollback swap this pointer.
create table knowledge.active_pointer (
  singleton    boolean primary key default true check (singleton),
  snapshot_id  uuid references knowledge.snapshots (id),
  version      bigint not null default 0,
  changed_at   timestamptz not null default now()
);
insert into knowledge.active_pointer (singleton, snapshot_id) values (true, null);

-- Who may retrieve what: workspace + role + purpose -> namespaces.
create table public.knowledge_grants (
  id                  uuid primary key default gen_random_uuid(),
  tenant_id           uuid not null references public.tenants (id),
  role                text not null check (role in ('owner', 'analyst', 'reviewer', 'knowledge_steward', 'scoped_admin')),
  purpose             text not null check (purpose ~ '^[a-z0-9_]{3,40}$'),
  namespaces          text[] not null check (cardinality(namespaces) > 0 and namespaces <@ array[
                        'provisional_doctrine', 'proposed_experiment', 'provisional_research',
                        'provisional_framework', 'reference']::text[]),
  expires_at          timestamptz,
  revoked_at          timestamptz,
  granted_by          uuid not null,
  granted_in_tenant   uuid not null,
  created_at          timestamptz not null default now(),
  foreign key (granted_in_tenant, granted_by) references public.memberships (tenant_id, user_id)
);
create index knowledge_grants_lookup_idx on public.knowledge_grants (tenant_id, purpose) where revoked_at is null;

-- Every retrieval is recorded (no corpus text, just what was asked and returned).
create table public.retrieval_runs (
  tenant_id     uuid not null references public.tenants (id),
  id            bigint generated always as identity,
  actor_id      uuid not null,
  purpose       text not null,
  snapshot_id   uuid,
  query         text,
  exact_ids     text[] not null default '{}',
  status        text not null check (status in ('success', 'partial', 'unavailable', 'unauthorized', 'blocked')),
  returned      text[] not null default '{}',
  missing_ids   text[] not null default '{}',
  pointer_version bigint,
  created_at    timestamptz not null default now(),
  primary key (tenant_id, id)
);
create index retrieval_runs_tenant_created_idx on public.retrieval_runs (tenant_id, created_at desc);

------------------------------------------------------------------------------
-- Immutability
------------------------------------------------------------------------------

-- Corpus rows can only be written while their snapshot is staging, and never changed.
create function knowledge.only_while_staging()
returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  if tg_op <> 'INSERT' then
    raise exception 'Knowledge snapshots are immutable' using errcode = '42501';
  end if;
  if (select state from knowledge.snapshots where id = new.snapshot_id) is distinct from 'staging' then
    raise exception 'Snapshot is not accepting content' using errcode = '42501';
  end if;
  return new;
end;
$$;

create trigger documents_immutable before insert or update or delete on knowledge.documents
  for each row execute function knowledge.only_while_staging();
create trigger entries_immutable before insert or update or delete on knowledge.entries
  for each row execute function knowledge.only_while_staging();
create trigger chunks_immutable before insert or update or delete on knowledge.chunks
  for each row execute function knowledge.only_while_staging();

create trigger retrieval_runs_append_only before update or delete on public.retrieval_runs
  for each row execute function private.reject_change();

-- Snapshot identity never changes; only lifecycle columns move.
create function knowledge.lock_snapshot_identity()
returns trigger
language plpgsql set search_path = ''
as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'Snapshots are never deleted; revoke instead' using errcode = '42501';
  end if;
  if new.repo <> old.repo or new.commit_sha <> old.commit_sha or new.manifest_blob_sha <> old.manifest_blob_sha
     or new.parser_version <> old.parser_version or new.expected_counts <> old.expected_counts
     or (old.state <> 'staging' and new.counts is distinct from old.counts) then
    raise exception 'Snapshot identity is immutable' using errcode = '42501';
  end if;
  if old.state = 'revoked' or (old.state = 'failed' and new.state <> 'failed') then
    raise exception 'Revoked or failed snapshots cannot change state' using errcode = '42501';
  end if;
  return new;
end;
$$;

create trigger snapshots_lock before update or delete on knowledge.snapshots
  for each row execute function knowledge.lock_snapshot_identity();

------------------------------------------------------------------------------
-- Importer functions (knowledge_importer only)
------------------------------------------------------------------------------

create function knowledge.stage_begin(
  p_repo text, p_commit text, p_manifest_blob text, p_parser_version text, p_expected jsonb, p_report jsonb
)
returns uuid
language plpgsql security definer set search_path = ''
as $$
declare v_id uuid;
begin
  insert into knowledge.snapshots (repo, commit_sha, manifest_blob_sha, parser_version, expected_counts, stage_report)
  values (p_repo, p_commit, p_manifest_blob, p_parser_version, p_expected, coalesce(p_report, '{}'::jsonb))
  returning id into v_id;
  return v_id;
end;
$$;

create function knowledge.stage_documents(p_snapshot uuid, p_rows jsonb)
returns integer
language plpgsql security definer set search_path = ''
as $$
declare n integer;
begin
  insert into knowledge.documents (snapshot_id, path, blob_sha, sha256, bytes, title, doc_status, namespace)
  select p_snapshot, r.path, r.blob_sha, r.sha256, r.bytes, r.title, r.doc_status, r.namespace
  from jsonb_to_recordset(p_rows) as r(path text, blob_sha text, sha256 text, bytes integer, title text, doc_status text, namespace text);
  get diagnostics n = row_count;
  return n;
end;
$$;

create function knowledge.stage_entries(p_snapshot uuid, p_rows jsonb)
returns integer
language plpgsql security definer set search_path = ''
as $$
declare n integer;
begin
  insert into knowledge.entries (snapshot_id, entry_id, kind, namespace, path, heading_path, start_line, end_line,
                                 start_byte, end_byte, body, table_header, limitations)
  select p_snapshot, r.entry_id, r.kind, r.namespace, r.path, coalesce(r.heading_path, '{}'), r.start_line, r.end_line,
         r.start_byte, r.end_byte, r.body, r.table_header, coalesce(r.limitations, '{}')
  from jsonb_to_recordset(p_rows) as r(entry_id text, kind text, namespace text, path text, heading_path text[],
       start_line integer, end_line integer, start_byte integer, end_byte integer, body text, table_header text,
       limitations text[]);
  get diagnostics n = row_count;
  return n;
end;
$$;

create function knowledge.stage_chunks(p_snapshot uuid, p_rows jsonb)
returns integer
language plpgsql security definer set search_path = ''
as $$
declare n integer;
begin
  insert into knowledge.chunks (snapshot_id, chunk_id, path, namespace, heading_path, start_line, end_line,
                                start_byte, end_byte, body, approx_tokens, entry_ids, mentions)
  select p_snapshot, r.chunk_id, r.path, d.namespace, coalesce(r.heading_path, '{}'), r.start_line, r.end_line,
         r.start_byte, r.end_byte, r.body, r.approx_tokens, coalesce(r.entry_ids, '{}'), coalesce(r.mentions, '{}')
  from jsonb_to_recordset(p_rows) as r(chunk_id text, path text, heading_path text[], start_line integer,
       end_line integer, start_byte integer, end_byte integer, body text, approx_tokens integer,
       entry_ids text[], mentions text[])
  join knowledge.documents d on d.snapshot_id = p_snapshot and d.path = r.path;
  get diagnostics n = row_count;
  if n <> jsonb_array_length(p_rows) then
    raise exception 'Chunk refers to a document not in this snapshot' using errcode = '23503';
  end if;
  return n;
end;
$$;

-- KNO-M03-02/03 in the database: recount what was actually stored and
-- compare with the expected counts. Mismatch -> failed, nothing activates.
create function knowledge.stage_finish(p_snapshot uuid)
returns text
language plpgsql security definer set search_path = ''
as $$
declare
  v_snap knowledge.snapshots%rowtype;
  v_counts jsonb;
  v_dupes integer;
begin
  select * into v_snap from knowledge.snapshots where id = p_snapshot for update;
  if not found or v_snap.state <> 'staging' then
    raise exception 'Snapshot is not staging' using errcode = '55000';
  end if;

  select jsonb_build_object(
           'doctrine',   count(distinct entry_id) filter (where kind = 'doctrine'),
           'experiment', count(distinct entry_id) filter (where kind = 'experiment'),
           'research',   count(distinct entry_id) filter (where kind = 'research'),
           'tool',       count(distinct entry_id) filter (where kind = 'tool'))
    into v_counts
  from knowledge.entries where snapshot_id = p_snapshot;

  select count(*) into v_dupes from (
    select entry_id from knowledge.entries
    where snapshot_id = p_snapshot and kind in ('doctrine', 'experiment', 'tool')
    group by entry_id having count(*) > 1) d;

  v_counts := v_counts || jsonb_build_object(
    'documents', (select count(*) from knowledge.documents where snapshot_id = p_snapshot),
    'entries',   (select count(*) from knowledge.entries where snapshot_id = p_snapshot),
    'chunks',    (select count(*) from knowledge.chunks where snapshot_id = p_snapshot),
    'duplicate_definitions', v_dupes);

  if v_dupes > 0
     or (v_counts ->> 'doctrine')::int   <> (v_snap.expected_counts ->> 'doctrine')::int
     or (v_counts ->> 'experiment')::int <> (v_snap.expected_counts ->> 'experiment')::int
     or (v_counts ->> 'research')::int   <> (v_snap.expected_counts ->> 'research')::int
     or (v_counts ->> 'tool')::int       <> (v_snap.expected_counts ->> 'tool')::int
     or (v_counts ->> 'chunks')::int = 0 then
    update knowledge.snapshots set state = 'failed', counts = v_counts,
           failure = 'stored counts do not match expected counts' where id = p_snapshot;
    return 'failed';
  end if;

  update knowledge.snapshots set state = 'staged', counts = v_counts, staged_at = now() where id = p_snapshot;
  return 'staged';
end;
$$;

create function knowledge.stage_fail(p_snapshot uuid, p_reason text)
returns void
language sql security definer set search_path = ''
as $$
  update knowledge.snapshots set state = 'failed', failure = left(p_reason, 500)
  where id = p_snapshot and state = 'staging';
$$;

------------------------------------------------------------------------------
-- Owner functions (owner with MFA in an internal workspace)
------------------------------------------------------------------------------

create function private.is_corpus_admin(p_tenant uuid)
returns boolean
language sql stable security definer set search_path = ''
as $$
  select private.has_role(p_tenant, array['owner','analyst','scoped_admin'])
     and exists (select 1 from public.tenants t where t.id = p_tenant and t.kind = 'internal');
$$;

create function private.is_corpus_viewer(p_tenant uuid)
returns boolean
language sql stable security definer set search_path = ''
as $$
  select private.has_role(p_tenant, array['owner', 'knowledge_steward'])
     and exists (select 1 from public.tenants t where t.id = p_tenant and t.kind = 'internal');
$$;

-- List snapshots and their staging reports (owners and knowledge stewards of an internal workspace).
create function public.knowledge_snapshots(p_tenant uuid)
returns table (id uuid, repo text, commit_sha text, parser_version text, state text, counts jsonb,
               expected_counts jsonb, failure text, staged_at timestamptz, activated_at timestamptz,
               revoked_at timestamptz, is_active boolean)
language plpgsql stable security definer set search_path = ''
as $$
begin
  if not private.is_corpus_viewer(p_tenant) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  return query
    select s.id, s.repo, s.commit_sha, s.parser_version, s.state, s.counts, s.expected_counts, s.failure,
           s.staged_at, s.activated_at, s.revoked_at,
           s.id = (select p.snapshot_id from knowledge.active_pointer p)
    from knowledge.snapshots s order by s.created_at desc;
end;
$$;

-- Activate a staged snapshot, or roll back to a superseded one. Atomic pointer swap.
create function public.activate_knowledge_snapshot(p_tenant uuid, p_snapshot uuid)
returns void
language plpgsql security definer set search_path = ''
as $$
declare
  v_state text;
  v_prev uuid;
begin
  if not private.is_corpus_admin(p_tenant) then
    raise exception 'Only an owner with MFA in an internal workspace can activate knowledge' using errcode = '42501';
  end if;
  select state into v_state from knowledge.snapshots where id = p_snapshot for update;
  if not found then
    raise exception 'Snapshot not found' using errcode = 'P0002';
  end if;
  if v_state not in ('staged', 'superseded') then
    raise exception 'Only a staged or previously active snapshot can be activated (state %)', v_state using errcode = '55000';
  end if;

  select snapshot_id into v_prev from knowledge.active_pointer where singleton for update;
  if v_prev is not null and v_prev <> p_snapshot then
    update knowledge.snapshots set state = 'superseded' where id = v_prev;
  end if;
  update knowledge.snapshots set state = 'active', activated_by = auth.uid(), activated_at = now() where id = p_snapshot;
  update knowledge.active_pointer set snapshot_id = p_snapshot, version = version + 1, changed_at = now() where singleton;

  insert into public.audit_events (tenant_id, actor_id, action, target, detail)
  values (p_tenant, auth.uid(),
          case when v_state = 'superseded' then 'knowledge.rollback' else 'knowledge.activate' end,
          p_snapshot::text, jsonb_build_object('previous', v_prev));
end;
$$;

-- Revoke a snapshot. Revoking the active one leaves no active snapshot (retrieval unavailable).
create function public.revoke_knowledge_snapshot(p_tenant uuid, p_snapshot uuid, p_reason text)
returns void
language plpgsql security definer set search_path = ''
as $$
begin
  if not private.is_corpus_admin(p_tenant) then
    raise exception 'Only an owner with MFA in an internal workspace can revoke knowledge' using errcode = '42501';
  end if;
  if p_reason is null or length(trim(p_reason)) < 3 then
    raise exception 'A reason is required' using errcode = '22023';
  end if;
  update knowledge.snapshots set state = 'revoked', revoked_at = now(), revoke_reason = left(p_reason, 300)
  where id = p_snapshot and state <> 'revoked';
  if not found then
    raise exception 'Snapshot not found or already revoked' using errcode = 'P0002';
  end if;
  update knowledge.active_pointer set snapshot_id = null, version = version + 1, changed_at = now()
  where singleton and snapshot_id = p_snapshot;
  insert into public.audit_events (tenant_id, actor_id, action, target, detail)
  values (p_tenant, auth.uid(), 'knowledge.revoke', p_snapshot::text, jsonb_build_object('reason', left(p_reason, 300)));
end;
$$;

create function public.grant_knowledge(
  p_admin_tenant uuid, p_tenant uuid, p_role text, p_purpose text, p_namespaces text[], p_expires_at timestamptz
)
returns uuid
language plpgsql security definer set search_path = ''
as $$
declare v_id uuid;
begin
  if not private.is_corpus_admin(p_admin_tenant) then
    raise exception 'Only an owner with MFA in an internal workspace can grant knowledge access' using errcode = '42501';
  end if;
  insert into public.knowledge_grants (tenant_id, role, purpose, namespaces, expires_at, granted_by, granted_in_tenant)
  values (p_tenant, p_role, p_purpose, p_namespaces, p_expires_at, auth.uid(), p_admin_tenant)
  returning id into v_id;
  insert into public.audit_events (tenant_id, actor_id, action, target, detail)
  values (p_admin_tenant, auth.uid(), 'knowledge.grant', v_id::text,
          jsonb_build_object('tenant', p_tenant, 'role', p_role, 'purpose', p_purpose, 'namespaces', p_namespaces));
  return v_id;
end;
$$;

create function public.revoke_knowledge_grant(p_admin_tenant uuid, p_grant uuid)
returns void
language plpgsql security definer set search_path = ''
as $$
begin
  if not private.is_corpus_admin(p_admin_tenant) then
    raise exception 'Only an owner with MFA in an internal workspace can revoke knowledge access' using errcode = '42501';
  end if;
  update public.knowledge_grants set revoked_at = now() where id = p_grant and revoked_at is null;
  if not found then
    raise exception 'Grant not found or already revoked' using errcode = 'P0002';
  end if;
  insert into public.audit_events (tenant_id, actor_id, action, target)
  values (p_admin_tenant, auth.uid(), 'knowledge.grant_revoke', p_grant::text);
end;
$$;

------------------------------------------------------------------------------
-- Privileges and RLS
------------------------------------------------------------------------------

revoke all on all tables in schema knowledge from public, anon, authenticated;
-- The importer gets no direct table rights: it can only call the stage_* functions.

revoke all on public.knowledge_grants, public.retrieval_runs from anon, authenticated;
grant select on public.knowledge_grants, public.retrieval_runs to authenticated;
alter table public.knowledge_grants enable row level security;
alter table public.retrieval_runs enable row level security;

-- Grants: visible to owners of the workspace they apply to, and to the admin workspace that issued them.
create policy knowledge_grants_select on public.knowledge_grants
  for select to authenticated
  using (private.has_role(tenant_id, array['owner', 'scoped_admin'])
         or private.has_role(granted_in_tenant, array['owner']));

-- Retrieval history: owners and scoped admins of that workspace, plus your own runs.
create policy retrieval_runs_select on public.retrieval_runs
  for select to authenticated
  using (private.has_role(tenant_id, array['owner', 'scoped_admin'])
         or (actor_id = (select auth.uid()) and private.is_active_member(tenant_id)));

revoke all on function knowledge.join_words(text[]) from public;
revoke all on function knowledge.only_while_staging() from public;
revoke all on function knowledge.lock_snapshot_identity() from public;
revoke all on function knowledge.stage_begin(text, text, text, text, jsonb, jsonb) from public;
revoke all on function knowledge.stage_documents(uuid, jsonb) from public;
revoke all on function knowledge.stage_entries(uuid, jsonb) from public;
revoke all on function knowledge.stage_chunks(uuid, jsonb) from public;
revoke all on function knowledge.stage_finish(uuid) from public;
revoke all on function knowledge.stage_fail(uuid, text) from public;
grant execute on function knowledge.stage_begin(text, text, text, text, jsonb, jsonb) to knowledge_importer;
grant execute on function knowledge.stage_documents(uuid, jsonb) to knowledge_importer;
grant execute on function knowledge.stage_entries(uuid, jsonb) to knowledge_importer;
grant execute on function knowledge.stage_chunks(uuid, jsonb) to knowledge_importer;
grant execute on function knowledge.stage_finish(uuid) to knowledge_importer;
grant execute on function knowledge.stage_fail(uuid, text) to knowledge_importer;

revoke all on function private.is_corpus_admin(uuid) from public;
revoke all on function private.is_corpus_viewer(uuid) from public;
revoke all on function public.knowledge_snapshots(uuid) from public, anon;
revoke all on function public.activate_knowledge_snapshot(uuid, uuid) from public, anon;
revoke all on function public.revoke_knowledge_snapshot(uuid, uuid, text) from public, anon;
revoke all on function public.grant_knowledge(uuid, uuid, text, text, text[], timestamptz) from public, anon;
revoke all on function public.revoke_knowledge_grant(uuid, uuid) from public, anon;
grant execute on function public.knowledge_snapshots(uuid) to authenticated;
grant execute on function public.activate_knowledge_snapshot(uuid, uuid) to authenticated;
grant execute on function public.revoke_knowledge_snapshot(uuid, uuid, text) to authenticated;
grant execute on function public.grant_knowledge(uuid, uuid, text, text, text[], timestamptz) to authenticated;
grant execute on function public.revoke_knowledge_grant(uuid, uuid) to authenticated;
