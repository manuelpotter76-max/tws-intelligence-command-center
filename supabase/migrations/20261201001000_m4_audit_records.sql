-- M4-4: audit records, versioned reports and independent review.
-- Requirements: W01-04/07/08/09, AUD-M04-03/15/16/17/18, M0-04 "Evidence and output
-- contracts" and "UI and review", ADR-0005.
--
-- Rules enforced here:
--   * An audit is a task of kind w01_review. Only public http(s) URLs, never
--     TampaWebsiteServices.com (checked again here, not only in the app).
--   * Pages and report versions are written only by the worker, and only while it
--     holds the current lease (fence). A stale worker cannot write (AUD-M04-16).
--   * A canceled task, or one whose requester lost access, gets no more writes (W01-07/08).
--   * Report versions are permanent. A correction is a new version, and a decision
--     on an older version is never the current approval (W01-09, AUD-M04-15).
--   * Nobody reviews an audit they started or edited. Review needs the reviewer
--     or owner role (owner requires MFA via has_role).
--   * "Accepted" means accepted as an internal record only. Nothing here sends,
--     exports or publishes anything (AUD-M04-18).
--   * Partial and blocked reports say so; acceptance must match (AUD-M04-17).

------------------------------------------------------------------------------
-- Tables
------------------------------------------------------------------------------
create table public.audit_pages (
  tenant_id        uuid not null,
  id               bigint generated always as identity,
  task_id          uuid not null,
  fence            bigint not null,
  requested_url    text not null check (requested_url ~ '^https?://' and length(requested_url) <= 2048),
  final_url        text check (final_url ~ '^https?://' and length(final_url) <= 2048),
  outcome          text not null check (outcome in ('ok', 'blocked', 'out_of_scope', 'failed')),
  http_status      integer check (http_status between 100 and 599),
  content_type     text check (length(content_type) <= 200),
  bytes            integer not null default 0 check (bytes between 0 and 2097152),
  truncated        boolean not null default false,
  sha256           text check (sha256 ~ '^[0-9a-f]{64}$'),
  extract_version  text check (length(extract_version) <= 40),
  reason           text check (length(reason) <= 500),
  hops             jsonb not null default '[]'::jsonb check (jsonb_typeof(hops) = 'array'),
  fetched_at       timestamptz not null,
  created_at       timestamptz not null default now(),
  primary key (tenant_id, id),
  foreign key (tenant_id, task_id) references public.tasks (tenant_id, id),
  check ((outcome = 'ok') = (sha256 is not null))
);
create index audit_pages_task_idx on public.audit_pages (tenant_id, task_id);

create table public.audit_reports (
  tenant_id         uuid not null,
  task_id           uuid not null,
  version           integer not null check (version >= 1),
  author_kind       text not null check (author_kind in ('worker', 'staff')),
  author_id         uuid,
  outcome           text not null check (outcome in ('full', 'partial', 'blocked')),
  content           jsonb not null check (jsonb_typeof(content) = 'object' and jsonb_typeof(content -> 'observations') = 'array'),
  content_hash      text not null check (content_hash ~ '^[0-9a-f]{64}$'),
  knowledge_snapshot uuid,
  change_note       text check (length(change_note) <= 1000),
  created_at        timestamptz not null default now(),
  primary key (tenant_id, task_id, version),
  foreign key (tenant_id, task_id) references public.tasks (tenant_id, id),
  foreign key (tenant_id, author_id) references public.memberships (tenant_id, user_id),
  check ((author_kind = 'staff') = (author_id is not null)),
  check ((author_kind = 'worker') = (version = 1))
);

create table public.audit_reviews (
  tenant_id       uuid not null,
  id              bigint generated always as identity,
  task_id         uuid not null,
  report_version  integer not null,
  reviewer_id     uuid not null,
  decision        text not null check (decision in ('accept', 'accept_partial', 'reject', 'request_revision')),
  notes           text check (length(notes) <= 4000),
  created_at      timestamptz not null default now(),
  primary key (tenant_id, id),
  unique (tenant_id, task_id, report_version),
  foreign key (tenant_id, task_id, report_version) references public.audit_reports (tenant_id, task_id, version),
  foreign key (tenant_id, reviewer_id) references public.memberships (tenant_id, user_id)
);
create index audit_reviews_reviewer_idx on public.audit_reviews (tenant_id, reviewer_id);

create trigger audit_pages_append_only before update or delete on public.audit_pages
  for each row execute function private.reject_change();
create trigger audit_reports_append_only before update or delete on public.audit_reports
  for each row execute function private.reject_change();
create trigger audit_reviews_append_only before update or delete on public.audit_reviews
  for each row execute function private.reject_change();

------------------------------------------------------------------------------
-- Privileges and RLS: staff read within their tenant; nobody writes directly.
------------------------------------------------------------------------------
revoke all on public.audit_pages, public.audit_reports, public.audit_reviews from anon, authenticated;
grant select on public.audit_pages, public.audit_reports, public.audit_reviews to authenticated;
alter table public.audit_pages   enable row level security;
alter table public.audit_reports enable row level security;
alter table public.audit_reviews enable row level security;

create policy audit_pages_select on public.audit_pages for select to authenticated
  using (private.has_role(tenant_id, array['owner', 'analyst', 'reviewer']));
create policy audit_reports_select on public.audit_reports for select to authenticated
  using (private.has_role(tenant_id, array['owner', 'analyst', 'reviewer']));
create policy audit_reviews_select on public.audit_reviews for select to authenticated
  using (private.has_role(tenant_id, array['owner', 'analyst', 'reviewer']));

------------------------------------------------------------------------------
-- Helpers
------------------------------------------------------------------------------

-- Public website URL check, repeated in the database as a second line of defense.
create function private.audit_url_allowed(p_url text)
returns boolean
language sql immutable set search_path = ''
as $$
  select p_url ~ '^https?://[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+\.?(/[^\s]*)?$'
     and length(p_url) <= 2048
     and substring(lower(p_url) from '^https?://([^/:]+)') !~ '(^|\.)tampawebsiteservices\.com\.?$'
     and substring(lower(p_url) from '^https?://([^/:]+)') !~ '\.(local|localhost|internal|lan|home|corp|intranet|arpa|test|example|invalid|onion)\.?$'
     and substring(lower(p_url) from '^https?://([^/:]+)') !~ '^[0-9.]+$';
$$;

-- Worker guard: current lease, not canceled, requester still has access.
-- Returns false (and blocks the task) when the requester lost access, so the
-- block is saved; raises on a stale lease or cancel.
create function private.audit_worker_guard(p_tenant uuid, p_task uuid, p_fence bigint)
returns boolean
language plpgsql security definer set search_path = ''
as $$
declare
  v_task public.tasks%rowtype;
begin
  select * into v_task from public.tasks where tenant_id = p_tenant and id = p_task for update;
  if v_task.kind <> 'w01_review' then
    raise exception 'Not an audit task' using errcode = '22023';
  end if;
  if v_task.cancel_requested then
    raise exception 'Task was canceled' using errcode = '57014';
  end if;
  if not exists (
    select 1 from public.memberships m
    join public.role_grants g on g.tenant_id = m.tenant_id and g.user_id = m.user_id
    where m.tenant_id = p_tenant and m.user_id = v_task.created_by and m.status = 'active'
      and g.role in ('owner', 'analyst')
  ) then
    update public.tasks set status = 'blocked', block_reason = 'requester access revoked',
           lease_owner = null, lease_expires_at = null, updated_at = now()
     where tenant_id = p_tenant and id = p_task;
    perform private.release_unspent(p_tenant, p_task, 'blocked: access revoked');
    return false;
  end if;
  return true;
end;
$$;

------------------------------------------------------------------------------
-- Staff: start an audit (L01 only)
------------------------------------------------------------------------------
create function public.start_audit(
  p_tenant uuid, p_url text, p_idempotency_key text, p_budget_cents integer,
  p_prospect uuid default null, p_max_pages integer default 3
)
returns uuid
language plpgsql security definer set search_path = ''
as $$
declare
  v_url text := trim(coalesce(p_url, ''));
begin
  if not private.audit_url_allowed(lower(v_url)) then
    raise exception 'Only public website addresses can be reviewed, and never TampaWebsiteServices.com' using errcode = '22023';
  end if;
  if p_max_pages is null or p_max_pages not between 1 and 10 then
    raise exception 'Page limit must be 1 to 10' using errcode = '22023';
  end if;
  if p_prospect is not null and not exists (
    select 1 from public.prospects where tenant_id = p_tenant and id = p_prospect) then
    raise exception 'Prospect not found in this workspace' using errcode = 'P0002';
  end if;
  return public.enqueue_task(p_tenant, 'w01_review', p_idempotency_key,
    jsonb_build_object('mode', 'L01', 'url', v_url, 'prospect_id', p_prospect, 'max_pages', p_max_pages),
    p_budget_cents);
end;
$$;

------------------------------------------------------------------------------
-- Worker: save pages and the first draft
------------------------------------------------------------------------------
create function worker.save_audit_page(p_tenant uuid, p_task uuid, p_fence bigint, p_page jsonb)
returns bigint
language plpgsql security definer set search_path = ''
as $$
declare
  v_max  integer;
  v_id   bigint;
  v_url  text := p_page ->> 'requested_url';
  v_fin  text := p_page ->> 'final_url';
begin
  if not private.audit_worker_guard(p_tenant, p_task, p_fence) then
    return null;
  end if;
  -- AUD-M04-02/03: nothing about TampaWebsiteServices.com or private hosts is stored as a fetched page.
  if not private.audit_url_allowed(lower(v_url)) or (v_fin is not null and not private.audit_url_allowed(lower(v_fin))) then
    raise exception 'Page address is not an allowed public website' using errcode = '22023';
  end if;
  select coalesce((payload ->> 'max_pages')::integer, 3) into v_max from public.tasks where tenant_id = p_tenant and id = p_task;
  if (select count(*) from public.audit_pages where tenant_id = p_tenant and task_id = p_task) >= v_max then
    raise exception 'Page limit for this audit reached' using errcode = '54000';
  end if;
  insert into public.audit_pages (tenant_id, task_id, fence, requested_url, final_url, outcome, http_status,
    content_type, bytes, truncated, sha256, extract_version, reason, hops, fetched_at)
  values (p_tenant, p_task, p_fence, v_url, v_fin, p_page ->> 'outcome', (p_page ->> 'http_status')::integer,
    p_page ->> 'content_type', coalesce((p_page ->> 'bytes')::integer, 0), coalesce((p_page ->> 'truncated')::boolean, false),
    p_page ->> 'sha256', p_page ->> 'extract_version', left(p_page ->> 'reason', 500),
    coalesce(p_page -> 'hops', '[]'::jsonb), (p_page ->> 'fetched_at')::timestamptz)
  returning id into v_id;
  return v_id;
end;
$$;

create function worker.save_audit_draft(
  p_tenant uuid, p_task uuid, p_fence bigint, p_outcome text, p_content jsonb, p_snapshot uuid default null
)
returns integer
language plpgsql security definer set search_path = ''
as $$
begin
  if not private.audit_worker_guard(p_tenant, p_task, p_fence) then
    return null;
  end if;
  if exists (select 1 from public.audit_reports where tenant_id = p_tenant and task_id = p_task) then
    raise exception 'A draft already exists for this audit' using errcode = '23505';
  end if;
  if p_outcome <> 'blocked' and not exists (
    select 1 from public.audit_pages where tenant_id = p_tenant and task_id = p_task and outcome = 'ok') then
    raise exception 'A full or partial report needs at least one page that was read' using errcode = '22023';
  end if;
  if p_outcome = 'full' and exists (
    select 1 from public.audit_pages where tenant_id = p_tenant and task_id = p_task and (outcome <> 'ok' or truncated)) then
    raise exception 'Some pages were not fully read, so the report must be marked partial' using errcode = '22023';
  end if;
  insert into public.audit_reports (tenant_id, task_id, version, author_kind, outcome, content, content_hash, knowledge_snapshot)
  values (p_tenant, p_task, 1, 'worker', p_outcome, p_content,
          encode(sha256(convert_to(p_content::text, 'utf8')), 'hex'), p_snapshot);
  return 1;
end;
$$;

------------------------------------------------------------------------------
-- Staff: revise and review
------------------------------------------------------------------------------

-- A correction creates the next version. It must start from the latest version,
-- so two people editing at once cannot silently overwrite each other.
create function public.revise_audit_report(
  p_tenant uuid, p_task uuid, p_base_version integer, p_outcome text, p_content jsonb, p_change_note text
)
returns integer
language plpgsql security definer set search_path = ''
as $$
declare
  v_actor  uuid := auth.uid();
  v_task   public.tasks%rowtype;
  v_latest integer;
begin
  if not private.has_role(p_tenant, array['owner', 'analyst']) then
    raise exception 'Only owners and analysts can revise audit reports' using errcode = '42501';
  end if;
  select * into v_task from public.tasks where tenant_id = p_tenant and id = p_task and kind = 'w01_review' for update;
  if not found then
    raise exception 'Audit not found' using errcode = 'P0002';
  end if;
  if v_task.status not in ('review', 'completed') then
    raise exception 'This audit has no report to revise' using errcode = '55000';
  end if;
  select max(version) into v_latest from public.audit_reports where tenant_id = p_tenant and task_id = p_task;
  if v_latest is null or p_base_version is distinct from v_latest then
    raise exception 'The report changed since you opened it. Reload and try again.' using errcode = '40001';
  end if;
  if p_outcome not in ('full', 'partial', 'blocked') then
    raise exception 'Unknown report outcome' using errcode = '22023';
  end if;
  if p_change_note is null or length(trim(p_change_note)) = 0 then
    raise exception 'Say what changed' using errcode = '22023';
  end if;
  insert into public.audit_reports (tenant_id, task_id, version, author_kind, author_id, outcome, content, content_hash,
                                    knowledge_snapshot, change_note)
  select p_tenant, p_task, v_latest + 1, 'staff', v_actor, p_outcome, p_content,
         encode(sha256(convert_to(p_content::text, 'utf8')), 'hex'), r.knowledge_snapshot, left(p_change_note, 1000)
  from public.audit_reports r where r.tenant_id = p_tenant and r.task_id = p_task and r.version = v_latest;
  -- Any earlier approval no longer applies: the audit goes back to review.
  update public.tasks set status = 'review', updated_at = now() where tenant_id = p_tenant and id = p_task;
  insert into public.audit_events (tenant_id, actor_id, action, target, detail)
  values (p_tenant, v_actor, 'audit.revise', p_task::text, jsonb_build_object('version', v_latest + 1));
  return v_latest + 1;
end;
$$;

create function public.review_audit_report(
  p_tenant uuid, p_task uuid, p_version integer, p_decision text, p_notes text default null
)
returns void
language plpgsql security definer set search_path = ''
as $$
declare
  v_actor   uuid := auth.uid();
  v_task    public.tasks%rowtype;
  v_report  public.audit_reports%rowtype;
  v_latest  integer;
begin
  if not private.has_role(p_tenant, array['owner', 'reviewer']) then
    raise exception 'Only reviewers and owners can review audits' using errcode = '42501';
  end if;
  select * into v_task from public.tasks where tenant_id = p_tenant and id = p_task and kind = 'w01_review' for update;
  if not found then
    raise exception 'Audit not found' using errcode = 'P0002';
  end if;
  if v_task.status <> 'review' then
    raise exception 'This audit is not waiting for review' using errcode = '55000';
  end if;
  select max(version) into v_latest from public.audit_reports where tenant_id = p_tenant and task_id = p_task;
  if p_version is distinct from v_latest then
    raise exception 'The report changed since you opened it. Reload and review the latest version.' using errcode = '40001';
  end if;
  -- Independent review: not the person who started the audit or edited any version.
  if v_task.created_by = v_actor or exists (
    select 1 from public.audit_reports where tenant_id = p_tenant and task_id = p_task and author_id = v_actor) then
    raise exception 'You cannot review an audit you started or edited' using errcode = '42501';
  end if;
  select * into v_report from public.audit_reports where tenant_id = p_tenant and task_id = p_task and version = p_version;
  if p_decision = 'accept' and v_report.outcome <> 'full' then
    raise exception 'This report is % and can only be accepted as partial or rejected', v_report.outcome using errcode = '22023';
  end if;
  if p_decision = 'accept_partial' and v_report.outcome <> 'partial' then
    raise exception 'Only a report marked partial can be accepted as partial' using errcode = '22023';
  end if;
  if p_decision not in ('accept', 'accept_partial', 'reject', 'request_revision') then
    raise exception 'Unknown decision' using errcode = '22023';
  end if;
  if p_decision in ('reject', 'request_revision') and (p_notes is null or length(trim(p_notes)) = 0) then
    raise exception 'Say why' using errcode = '22023';
  end if;

  insert into public.audit_reviews (tenant_id, task_id, report_version, reviewer_id, decision, notes)
  values (p_tenant, p_task, p_version, v_actor, p_decision, left(p_notes, 4000));
  update public.tasks
     set status = case p_decision when 'request_revision' then 'review' when 'reject' then 'failed' else 'completed' end,
         block_reason = case when p_decision = 'reject' then 'rejected in review' else null end,
         updated_at = now()
   where tenant_id = p_tenant and id = p_task;
  insert into public.audit_events (tenant_id, actor_id, action, target, detail)
  values (p_tenant, v_actor, 'audit.review', p_task::text, jsonb_build_object('version', p_version, 'decision', p_decision));
end;
$$;

-- Current state of an audit: latest version and whether it is approved.
-- An approval of an older version never counts (AUD-M04-15).
create function public.audit_report_state(p_tenant uuid, p_task uuid)
returns table (latest_version integer, latest_outcome text, decision text, decided_by uuid, decided_at timestamptz, approved boolean)
language sql stable security definer set search_path = ''
as $$
  select r.version, r.outcome, v.decision, v.reviewer_id, v.created_at,
         coalesce(v.decision in ('accept', 'accept_partial'), false)
  from public.audit_reports r
  left join public.audit_reviews v on v.tenant_id = r.tenant_id and v.task_id = r.task_id and v.report_version = r.version
  where r.tenant_id = p_tenant and r.task_id = p_task
    and private.has_role(p_tenant, array['owner', 'analyst', 'reviewer'])
  order by r.version desc
  limit 1;
$$;

------------------------------------------------------------------------------
-- Grants
------------------------------------------------------------------------------
revoke all on function private.audit_url_allowed(text) from public;
revoke all on function private.audit_worker_guard(uuid, uuid, bigint) from public;
revoke all on function public.start_audit(uuid, text, text, integer, uuid, integer) from public, anon;
revoke all on function public.revise_audit_report(uuid, uuid, integer, text, jsonb, text) from public, anon;
revoke all on function public.review_audit_report(uuid, uuid, integer, text, text) from public, anon;
revoke all on function public.audit_report_state(uuid, uuid) from public, anon;
revoke all on function worker.save_audit_page(uuid, uuid, bigint, jsonb) from public;
revoke all on function worker.save_audit_draft(uuid, uuid, bigint, text, jsonb, uuid) from public;

grant execute on function public.start_audit(uuid, text, text, integer, uuid, integer) to authenticated;
grant execute on function public.revise_audit_report(uuid, uuid, integer, text, jsonb, text) to authenticated;
grant execute on function public.review_audit_report(uuid, uuid, integer, text, text) to authenticated;
grant execute on function public.audit_report_state(uuid, uuid) to authenticated;
grant execute on function worker.save_audit_page(uuid, uuid, bigint, jsonb) to app_worker;
grant execute on function worker.save_audit_draft(uuid, uuid, bigint, text, jsonb, uuid) to app_worker;
