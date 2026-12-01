-- M3: synthetic normalized imports with lineage, and calculation runs.
-- Requirements: FR05, FR06, DATA01-02, DBSEC-15 (numeric lineage), ADR-0004.
--
-- Rules enforced here:
--   * M3 accepts synthetic data only (batch.synthetic must be true).
--   * A batch is all-or-nothing. Unknown metrics, wrong cohort, dates outside
--     the period, invalid counts, duplicate event IDs inside the batch, or an
--     event ID already imported in this workspace reject the whole batch
--     (DATA02: block, then reconcile by hand). Test events are excluded and
--     reported, never counted.
--   * Batches, events, totals and calculation runs are append-only.
--   * Owners and analysts import and run; owners, analysts and reviewers read.

create table public.metric_definitions (
  key          text primary key check (key ~ '^[a-z_]{2,40}$'),
  kind         text not null check (kind in ('money', 'count')),
  unit         text not null check (unit in ('USD', 'count')),
  description  text not null
);

insert into public.metric_definitions (key, kind, unit, description) values
  ('media_spend',          'money', 'USD',   'Paid media spend'),
  ('other_acquisition',    'money', 'USD',   'Other acquisition cost (production, agency, systems, sales)'),
  ('leads',                'count', 'count', 'Unique inquiries'),
  ('qualified_leads',      'count', 'count', 'Qualified inquiries'),
  ('appointments_booked',  'count', 'count', 'Booked appointments'),
  ('appointments_held',    'count', 'count', 'Completed appointments'),
  ('sales',                'count', 'count', 'New realized customers'),
  ('collected_revenue',    'money', 'USD',   'Collected revenue net of refunds'),
  ('variable_cost',        'money', 'USD',   'Variable fulfillment cost');

create table public.import_batches (
  tenant_id       uuid not null references public.tenants (id),
  id              uuid not null default gen_random_uuid(),
  label           text not null check (length(label) between 3 and 120),
  synthetic       boolean not null check (synthetic),
  cohort_key      text not null check (cohort_key ~ '^[A-Za-z0-9_.:-]{1,60}$'),
  period_start    date not null,
  period_end      date not null,
  currency        text not null default 'USD' check (currency = 'USD'),
  content_sha256  text not null check (content_sha256 ~ '^[0-9a-f]{64}$'),
  status          text not null check (status in ('accepted', 'rejected')),
  rows_received   integer not null check (rows_received >= 0),
  rows_accepted   integer not null check (rows_accepted >= 0),
  test_excluded   integer not null check (test_excluded >= 0),
  report          jsonb not null default '{}'::jsonb,
  created_by      uuid not null,
  created_at      timestamptz not null default now(),
  primary key (tenant_id, id),
  foreign key (tenant_id, created_by) references public.memberships (tenant_id, user_id),
  check (period_end >= period_start)
);

create table public.metric_events (
  tenant_id    uuid not null,
  batch_id     uuid not null,
  event_id     text not null check (event_id ~ '^[A-Za-z0-9_.:-]{1,80}$'),
  metric       text not null references public.metric_definitions (key),
  cohort_key   text not null,
  occurred_on  date not null,
  value        numeric not null check (value >= 0),
  primary key (tenant_id, event_id),
  foreign key (tenant_id, batch_id) references public.import_batches (tenant_id, id)
);
create index metric_events_batch_idx on public.metric_events (tenant_id, batch_id);

create table public.metric_results (
  tenant_id    uuid not null,
  batch_id     uuid not null,
  metric       text not null references public.metric_definitions (key),
  total        numeric not null,
  event_count  integer not null,
  primary key (tenant_id, batch_id, metric),
  foreign key (tenant_id, batch_id) references public.import_batches (tenant_id, id)
);

create table public.calculation_runs (
  tenant_id     uuid not null references public.tenants (id),
  id            uuid not null default gen_random_uuid(),
  tool          text not null check (tool ~ '^[A-Za-z0-9/_.-]{2,40}$'),
  version       text not null check (version ~ '^calc-'),
  status        text not null check (status in ('success', 'invalid')),
  inputs        jsonb not null,
  outputs       jsonb not null,
  warnings      jsonb not null default '[]'::jsonb,
  blocks        jsonb not null default '[]'::jsonb,
  batch_id      uuid,
  lineage       jsonb not null default '{}'::jsonb,
  created_by    uuid not null,
  created_at    timestamptz not null default now(),
  primary key (tenant_id, id),
  foreign key (tenant_id, created_by) references public.memberships (tenant_id, user_id),
  foreign key (tenant_id, batch_id) references public.import_batches (tenant_id, id)
);
create index calculation_runs_tenant_created_idx on public.calculation_runs (tenant_id, created_at desc);

create trigger import_batches_append_only before update or delete on public.import_batches
  for each row execute function private.reject_change();
create trigger metric_events_append_only before update or delete on public.metric_events
  for each row execute function private.reject_change();
create trigger metric_results_append_only before update or delete on public.metric_results
  for each row execute function private.reject_change();
create trigger calculation_runs_append_only before update or delete on public.calculation_runs
  for each row execute function private.reject_change();

------------------------------------------------------------------------------
-- Import: validate the whole batch, store all or nothing, report either way.
------------------------------------------------------------------------------
-- Returns null instead of raising for impossible dates like 2026-02-30.
create function private.try_date(p text)
returns date
language plpgsql immutable set search_path = ''
as $$
begin
  if p is null or p !~ '^\d{4}-\d{2}-\d{2}$' then return null; end if;
  return p::date;
exception when others then
  return null;
end;
$$;

create function public.import_synthetic_batch(
  p_tenant uuid, p_label text, p_cohort text, p_start date, p_end date, p_sha256 text, p_rows jsonb
)
returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  v_actor    uuid := auth.uid();
  v_id       uuid := gen_random_uuid();
  v_problems jsonb := '[]'::jsonb;
  v_received integer;
  v_test     integer;
  v_status   text;
  v_report   jsonb;
begin
  if not private.has_role(p_tenant, array['owner', 'analyst']) then
    raise exception 'Only owners and analysts can import' using errcode = '42501';
  end if;
  if jsonb_typeof(p_rows) is distinct from 'array' or jsonb_array_length(p_rows) > 5000 then
    raise exception 'Rows must be an array of at most 5000 items' using errcode = '22023';
  end if;
  if p_cohort is null or p_cohort !~ '^[A-Za-z0-9_.:-]{1,60}$' or p_start is null or p_end is null or p_end < p_start then
    raise exception 'Invalid cohort or period' using errcode = '22023';
  end if;
  v_received := jsonb_array_length(p_rows);

  -- Parse rows leniently so every problem can be reported, not just the first.
  -- Session-private scratch table; dropped first so repeated calls in one transaction work.
  drop table if exists pg_temp._import_rows;
  create temporary table _import_rows on commit drop as
  select (r.ord)::int as line,
         r.v ->> 'event_id' as event_id,
         r.v ->> 'metric' as metric,
         r.v ->> 'cohort' as cohort,
         r.v ->> 'occurred_on' as occurred_on,
         r.v ->> 'value' as value,
         coalesce(lower(r.v ->> 'is_test'), 'false') as is_test
  from jsonb_array_elements(p_rows) with ordinality as r(v, ord);

  select coalesce(jsonb_agg(p order by (p ->> 'line')::int, p ->> 'problem'), '[]'::jsonb) into v_problems from (
    select jsonb_build_object('line', line, 'problem', 'invalid event_id') as p from pg_temp._import_rows
      where event_id is null or event_id !~ '^[A-Za-z0-9_.:-]{1,80}$'
    union all
    select jsonb_build_object('line', line, 'problem', 'unknown metric ' || coalesce(metric, '(blank)')) from pg_temp._import_rows
      where metric is null or not exists (select 1 from public.metric_definitions d where d.key = metric)
    union all
    select jsonb_build_object('line', line, 'problem', 'cohort ' || coalesce(cohort, '(blank)') || ' does not match batch cohort ' || p_cohort) from pg_temp._import_rows
      where cohort is distinct from p_cohort
    union all
    select jsonb_build_object('line', line, 'problem', 'invalid date') from pg_temp._import_rows
      where private.try_date(occurred_on) is null
    union all
    select jsonb_build_object('line', line, 'problem', 'date outside the batch period') from pg_temp._import_rows
      where private.try_date(occurred_on) < p_start or private.try_date(occurred_on) > p_end
    union all
    select jsonb_build_object('line', line, 'problem', 'value must be a plain decimal, zero or more') from pg_temp._import_rows
      where value is null or value !~ '^\d+(\.\d+)?$'
    union all
    select jsonb_build_object('line', r.line, 'problem', 'count must be a whole number') from pg_temp._import_rows r
      join public.metric_definitions d on d.key = r.metric and d.kind = 'count'
      where r.value ~ '^\d+(\.\d+)?$' and r.value::numeric <> trunc(r.value::numeric)
    union all
    select jsonb_build_object('line', line, 'problem', 'is_test must be true or false') from pg_temp._import_rows
      where is_test not in ('true', 'false')
    union all
    select jsonb_build_object('line', line, 'problem', 'duplicate event_id in this batch: ' || event_id) from (
      select line, event_id, count(*) over (partition by event_id) as n from pg_temp._import_rows where event_id is not null) d
      where n > 1
    union all
    select jsonb_build_object('line', r.line, 'problem', 'event_id already imported in this workspace: ' || r.event_id) from pg_temp._import_rows r
      where exists (select 1 from public.metric_events e where e.tenant_id = p_tenant and e.event_id = r.event_id)
  ) problems;

  select count(*) into v_test from pg_temp._import_rows where is_test = 'true';
  v_status := case when jsonb_array_length(v_problems) = 0 and v_received - v_test > 0 then 'accepted' else 'rejected' end;
  if v_status = 'rejected' and jsonb_array_length(v_problems) = 0 then
    v_problems := jsonb_build_array(jsonb_build_object('line', 0, 'problem', 'no non-test rows'));
  end if;

  v_report := jsonb_build_object('problems', v_problems, 'test_events_excluded', v_test);

  insert into public.import_batches (tenant_id, id, label, synthetic, cohort_key, period_start, period_end, content_sha256,
                                     status, rows_received, rows_accepted, test_excluded, report, created_by)
  values (p_tenant, v_id, p_label, true, p_cohort, p_start, p_end, p_sha256, v_status, v_received,
          case when v_status = 'accepted' then v_received - v_test else 0 end, v_test, v_report, v_actor);

  if v_status = 'accepted' then
    insert into public.metric_events (tenant_id, batch_id, event_id, metric, cohort_key, occurred_on, value)
    select p_tenant, v_id, event_id, metric, cohort, private.try_date(occurred_on), value::numeric
    from pg_temp._import_rows where is_test = 'false';

    insert into public.metric_results (tenant_id, batch_id, metric, total, event_count)
    select p_tenant, v_id, metric, sum(value::numeric), count(*)
    from pg_temp._import_rows where is_test = 'false' group by metric;
  end if;

  insert into public.audit_events (tenant_id, actor_id, action, target, detail)
  values (p_tenant, v_actor, 'import.' || v_status, v_id::text,
          jsonb_build_object('rows', v_received, 'test_excluded', v_test, 'problems', jsonb_array_length(v_problems)));

  return jsonb_build_object('batch_id', v_id, 'status', v_status) || v_report;
end;
$$;

------------------------------------------------------------------------------
-- Calculation runs. The app computes with the versioned pure calculators and
-- records inputs, outputs and lineage. Because the calculators are
-- deterministic, every stored run can be re-checked by recomputing it.
------------------------------------------------------------------------------
create function public.record_calculation_run(
  p_tenant uuid, p_tool text, p_version text, p_status text, p_inputs jsonb, p_outputs jsonb,
  p_warnings jsonb, p_blocks jsonb, p_batch uuid, p_lineage jsonb
)
returns uuid
language plpgsql security definer set search_path = ''
as $$
declare v_id uuid;
begin
  if not private.has_role(p_tenant, array['owner', 'analyst']) then
    raise exception 'Only owners and analysts can run calculators' using errcode = '42501';
  end if;
  if p_batch is not null and not exists (
       select 1 from public.import_batches b where b.tenant_id = p_tenant and b.id = p_batch and b.status = 'accepted') then
    raise exception 'Source batch not found or not accepted' using errcode = 'P0002';
  end if;
  if octet_length(p_inputs::text) > 20000 or octet_length(p_outputs::text) > 50000 then
    raise exception 'Run too large' using errcode = '22023';
  end if;
  insert into public.calculation_runs (tenant_id, tool, version, status, inputs, outputs, warnings, blocks, batch_id,
                                       lineage, created_by)
  values (p_tenant, p_tool, p_version, p_status, p_inputs, p_outputs, coalesce(p_warnings, '[]'), coalesce(p_blocks, '[]'),
          p_batch, coalesce(p_lineage, '{}'), auth.uid())
  returning id into v_id;
  return v_id;
end;
$$;

------------------------------------------------------------------------------
-- Privileges and RLS
------------------------------------------------------------------------------
revoke all on public.metric_definitions, public.import_batches, public.metric_events, public.metric_results,
              public.calculation_runs from anon, authenticated;
grant select on public.metric_definitions, public.import_batches, public.metric_events, public.metric_results,
                public.calculation_runs to authenticated;

alter table public.metric_definitions enable row level security;
alter table public.import_batches enable row level security;
alter table public.metric_events enable row level security;
alter table public.metric_results enable row level security;
alter table public.calculation_runs enable row level security;

create policy metric_definitions_select on public.metric_definitions for select to authenticated using (true);
create policy import_batches_select on public.import_batches for select to authenticated
  using (private.has_role(tenant_id, array['owner', 'analyst', 'reviewer']));
create policy metric_events_select on public.metric_events for select to authenticated
  using (private.has_role(tenant_id, array['owner', 'analyst', 'reviewer']));
create policy metric_results_select on public.metric_results for select to authenticated
  using (private.has_role(tenant_id, array['owner', 'analyst', 'reviewer']));
create policy calculation_runs_select on public.calculation_runs for select to authenticated
  using (private.has_role(tenant_id, array['owner', 'analyst', 'reviewer']));

revoke all on function private.try_date(text) from public;
revoke all on function public.import_synthetic_batch(uuid, text, text, date, date, text, jsonb) from public, anon;
revoke all on function public.record_calculation_run(uuid, text, text, text, jsonb, jsonb, jsonb, jsonb, uuid, jsonb) from public, anon;
grant execute on function public.import_synthetic_batch(uuid, text, text, date, date, text, jsonb) to authenticated;
grant execute on function public.record_calculation_run(uuid, text, text, text, jsonb, jsonb, jsonb, jsonb, uuid, jsonb) to authenticated;
