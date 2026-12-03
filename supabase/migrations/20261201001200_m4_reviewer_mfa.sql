-- M4-7: reviewers must have passed two-factor sign-in (aal2) to record a review
-- decision. Before this, has_role only required it for owners and scoped admins.
-- Same function otherwise; grants are unchanged by create or replace.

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
