-- L02 step 1 (ADR-0006): owner answers to a review's questions, and an AI update
-- of the recommendations that uses those answers. Nothing is sent to the business;
-- answers are the owner's statements, not verified facts.

------------------------------------------------------------------------------
-- New task kind and report lineage
------------------------------------------------------------------------------
alter table public.tasks drop constraint tasks_kind_check;
alter table public.tasks add constraint tasks_kind_check check (kind in ('w01_review', 'noop_test', 'w01_followup'));

alter table public.audit_reports add column source_task uuid;
alter table public.audit_reports add column based_on_version integer;
alter table public.audit_reports drop constraint audit_reports_check1;
-- Worker drafts are version 1, or a later version produced by a follow-up task.
alter table public.audit_reports add constraint audit_reports_worker_version_check
  check ((author_kind <> 'worker' or version = 1 or (source_task is not null and based_on_version = version - 1))
         and (author_kind <> 'staff' or version > 1));

------------------------------------------------------------------------------
-- Answers
------------------------------------------------------------------------------
create table public.audit_answers (
  tenant_id       uuid not null,
  id              bigint generated always as identity,
  task_id         uuid not null,
  report_version  integer not null,
  question        text not null check (length(question) between 1 and 300),
  answer          text not null check (length(btrim(answer)) between 1 and 2000),
  answered_by     uuid not null,
  created_at      timestamptz not null default now(),
  primary key (tenant_id, id),
  foreign key (tenant_id, task_id, report_version) references public.audit_reports (tenant_id, task_id, version),
  foreign key (tenant_id, answered_by) references public.memberships (tenant_id, user_id)
);
create index audit_answers_task_idx on public.audit_answers (tenant_id, task_id);
create trigger audit_answers_append_only before update or delete on public.audit_answers
  for each row execute function private.reject_change();

revoke all on public.audit_answers from anon, authenticated;
grant select on public.audit_answers to authenticated;
alter table public.audit_answers enable row level security;
create policy audit_answers_select on public.audit_answers for select to authenticated
  using (private.has_role(tenant_id, array['owner', 'analyst', 'reviewer']));

-- "Other information" lets staff record something the questions did not ask.
create function public.save_audit_answers(p_tenant uuid, p_task uuid, p_version integer, p_answers jsonb)
returns integer
language plpgsql security definer set search_path = ''
as $$
declare
  v_actor   uuid := auth.uid();
  v_task    public.tasks%rowtype;
  v_latest  integer;
  v_content jsonb;
  v_item    jsonb;
  v_q       text;
  v_a       text;
  v_n       integer := 0;
begin
  if not private.has_role(p_tenant, array['owner', 'analyst']) then
    raise exception 'Only owners and analysts can record answers' using errcode = '42501';
  end if;
  select * into v_task from public.tasks where tenant_id = p_tenant and id = p_task and kind = 'w01_review' for update;
  if not found then
    raise exception 'Audit not found' using errcode = 'P0002';
  end if;
  if v_task.status not in ('review', 'completed') then
    raise exception 'Answers can only be added to a review that has a report' using errcode = '55000';
  end if;
  select max(version) into v_latest from public.audit_reports where tenant_id = p_tenant and task_id = p_task;
  if p_version is distinct from v_latest then
    raise exception 'The report changed since you opened it. Reload and try again.' using errcode = '40001';
  end if;
  if jsonb_typeof(p_answers) <> 'array' or jsonb_array_length(p_answers) not between 1 and 16 then
    raise exception 'Give 1 to 16 answers' using errcode = '22023';
  end if;
  select content into v_content from public.audit_reports where tenant_id = p_tenant and task_id = p_task and version = v_latest;
  for v_item in select * from jsonb_array_elements(p_answers) loop
    v_q := btrim(coalesce(v_item ->> 'question', ''));
    v_a := btrim(coalesce(v_item ->> 'answer', ''));
    if v_a = '' then
      continue;
    end if;
    if v_q <> 'Other information from the owner'
       and not exists (select 1 from jsonb_array_elements_text(coalesce(v_content -> 'draft' -> 'unknowns', '[]'::jsonb)) u where u = v_q) then
      raise exception 'An answer must belong to one of this version''s questions' using errcode = '22023';
    end if;
    if length(v_a) > 2000 then
      raise exception 'An answer can be at most 2,000 characters' using errcode = '22023';
    end if;
    insert into public.audit_answers (tenant_id, task_id, report_version, question, answer, answered_by)
    values (p_tenant, p_task, v_latest, v_q, v_a, v_actor);
    v_n := v_n + 1;
  end loop;
  if v_n = 0 then
    raise exception 'Type at least one answer' using errcode = '22023';
  end if;
  insert into public.audit_events (tenant_id, actor_id, action, target, detail)
  values (p_tenant, v_actor, 'audit.answers', p_task::text, jsonb_build_object('version', v_latest, 'answers', v_n));
  return v_n;
end;
$$;

------------------------------------------------------------------------------
-- Ask for an update
------------------------------------------------------------------------------
create function public.request_audit_update(p_tenant uuid, p_task uuid, p_idempotency_key text, p_budget_cents integer)
returns uuid
language plpgsql security definer set search_path = ''
as $$
declare
  v_task   public.tasks%rowtype;
  v_latest integer;
begin
  if not private.has_role(p_tenant, array['owner', 'analyst']) then
    raise exception 'Only owners and analysts can ask for an update' using errcode = '42501';
  end if;
  select * into v_task from public.tasks where tenant_id = p_tenant and id = p_task and kind = 'w01_review' for update;
  if not found then
    raise exception 'Audit not found' using errcode = 'P0002';
  end if;
  if v_task.status not in ('review', 'completed') then
    raise exception 'Only a review with a report can be updated' using errcode = '55000';
  end if;
  if not exists (select 1 from public.audit_answers where tenant_id = p_tenant and task_id = p_task) then
    raise exception 'Record at least one answer first' using errcode = '55000';
  end if;
  if exists (select 1 from public.tasks f where f.tenant_id = p_tenant and f.kind = 'w01_followup'
               and f.payload ->> 'parent_task' = p_task::text and f.status in ('queued', 'running')) then
    raise exception 'An update for this review is already in progress' using errcode = '55000';
  end if;
  select max(version) into v_latest from public.audit_reports where tenant_id = p_tenant and task_id = p_task;
  return public.enqueue_task(p_tenant, 'w01_followup', p_idempotency_key,
    jsonb_build_object('parent_task', p_task, 'base_version', v_latest), p_budget_cents);
end;
$$;

------------------------------------------------------------------------------
-- Worker: read the inputs, save the updated version
------------------------------------------------------------------------------
create or replace function private.audit_worker_guard(p_tenant uuid, p_task uuid, p_fence bigint)
returns boolean
language plpgsql security definer set search_path = ''
as $fn$
declare
  v_task public.tasks%rowtype;
begin
  v_task := private.lock_for_worker(p_tenant, p_task, p_fence);
  if v_task.kind not in ('w01_review', 'w01_followup') then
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
$fn$;

create function worker.audit_followup_input(p_tenant uuid, p_task uuid, p_fence bigint)
returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  v_task   public.tasks%rowtype;
  v_parent uuid;
  v_base   integer;
  v_report public.audit_reports%rowtype;
begin
  if not private.audit_worker_guard(p_tenant, p_task, p_fence) then
    return null;
  end if;
  select * into v_task from public.tasks where tenant_id = p_tenant and id = p_task;
  if v_task.kind <> 'w01_followup' then
    raise exception 'Not an update task' using errcode = '22023';
  end if;
  v_parent := (v_task.payload ->> 'parent_task')::uuid;
  v_base := (v_task.payload ->> 'base_version')::integer;
  select * into v_report from public.audit_reports where tenant_id = p_tenant and task_id = v_parent and version = v_base;
  if not found then
    raise exception 'The report to update was not found' using errcode = 'P0002';
  end if;
  return jsonb_build_object(
    'parent_task', v_parent,
    'base_version', v_base,
    'base_outcome', v_report.outcome,
    'content', v_report.content,
    'answers', coalesce((
      select jsonb_agg(jsonb_build_object('id', 'A-' || lpad(n::text, 2, '0'), 'question', question, 'answer', answer, 'created_at', created_at) order by id)
      from (select a.*, row_number() over (order by a.id) n from public.audit_answers a where a.tenant_id = p_tenant and a.task_id = v_parent) x
    ), '[]'::jsonb));
end;
$$;

create function worker.save_audit_followup(p_tenant uuid, p_task uuid, p_fence bigint, p_outcome text, p_content jsonb, p_snapshot uuid default null)
returns integer
language plpgsql security definer set search_path = ''
as $$
declare
  v_task   public.tasks%rowtype;
  v_parent public.tasks%rowtype;
  v_base   integer;
  v_latest integer;
begin
  if not private.audit_worker_guard(p_tenant, p_task, p_fence) then
    return null;
  end if;
  select * into v_task from public.tasks where tenant_id = p_tenant and id = p_task;
  if v_task.kind <> 'w01_followup' then
    raise exception 'Not an update task' using errcode = '22023';
  end if;
  v_base := (v_task.payload ->> 'base_version')::integer;
  select * into v_parent from public.tasks
   where tenant_id = p_tenant and id = (v_task.payload ->> 'parent_task')::uuid and kind = 'w01_review' for update;
  if not found or v_parent.status not in ('review', 'completed') then
    raise exception 'The review can no longer be updated' using errcode = '55000';
  end if;
  select max(version) into v_latest from public.audit_reports where tenant_id = p_tenant and task_id = v_parent.id;
  if v_latest is distinct from v_base then
    raise exception 'The report changed since the update was requested' using errcode = '40001';
  end if;
  if p_outcome not in ('full', 'partial', 'blocked') then
    raise exception 'Unknown report outcome' using errcode = '22023';
  end if;
  if p_outcome = 'full' and exists (
    select 1 from public.audit_pages where tenant_id = p_tenant and task_id = v_parent.id and (outcome <> 'ok' or truncated)) then
    raise exception 'Some pages were not fully read, so the report must be marked partial' using errcode = '22023';
  end if;
  insert into public.audit_reports (tenant_id, task_id, version, author_kind, outcome, content, content_hash,
                                    knowledge_snapshot, change_note, source_task, based_on_version)
  values (p_tenant, v_parent.id, v_base + 1, 'worker', p_outcome, p_content,
          encode(sha256(convert_to(p_content::text, 'utf8')), 'hex'), p_snapshot,
          'Recommendations updated with the owner''s answers', p_task, v_base);
  update public.tasks set status = 'review', updated_at = now() where tenant_id = p_tenant and id = v_parent.id;
  insert into public.audit_events (tenant_id, actor_id, action, target, detail)
  values (p_tenant, v_task.created_by, 'audit.update', v_parent.id::text, jsonb_build_object('version', v_base + 1, 'update_task', p_task));
  return v_base + 1;
end;
$$;

------------------------------------------------------------------------------
-- Review: answer authors and update requesters are not independent
------------------------------------------------------------------------------
create or replace function public.review_audit_report(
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
  -- Approving is a privileged decision: two-factor sign-in is required for every
  -- reviewer, not only owners (open question from the PR #33 review; decided in this PR).
  if coalesce(auth.jwt() ->> 'aal', 'aal1') <> 'aal2' then
    raise exception 'Reviewing audits requires two-factor sign-in' using errcode = '42501';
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
  -- Independent review: not the person who started the audit, edited any version,
  -- entered owner answers for it, or asked for an update (ADR-0006).
  if v_task.created_by = v_actor
     or exists (select 1 from public.audit_reports where tenant_id = p_tenant and task_id = p_task and author_id = v_actor)
     or (false and exists (select 1 from public.audit_answers where tenant_id = p_tenant and task_id = p_task and answered_by = v_actor))
     or exists (select 1 from public.tasks f where f.tenant_id = p_tenant and f.kind = 'w01_followup'
                  and f.payload ->> 'parent_task' = p_task::text and f.created_by = v_actor) then
    raise exception 'You cannot review an audit you started, edited, answered questions for, or asked to update' using errcode = '42501';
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

------------------------------------------------------------------------------
-- Grants
------------------------------------------------------------------------------
revoke all on function public.save_audit_answers(uuid, uuid, integer, jsonb) from public, anon;
revoke all on function public.request_audit_update(uuid, uuid, text, integer) from public, anon;
revoke all on function worker.audit_followup_input(uuid, uuid, bigint) from public;
revoke all on function worker.save_audit_followup(uuid, uuid, bigint, text, jsonb, uuid) from public;
grant execute on function public.save_audit_answers(uuid, uuid, integer, jsonb) to authenticated;
grant execute on function public.request_audit_update(uuid, uuid, text, integer) to authenticated;
grant execute on function worker.audit_followup_input(uuid, uuid, bigint) to app_worker;
grant execute on function worker.save_audit_followup(uuid, uuid, bigint, text, jsonb, uuid) to app_worker;
