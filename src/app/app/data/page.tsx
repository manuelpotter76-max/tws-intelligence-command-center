import { requireStaff, tenantsFor } from "@/lib/auth";
import { TenantPicker } from "../tenant-picker";
import { importBatch } from "./actions";

type Batch = {
  id: string;
  label: string;
  cohort_key: string;
  period_start: string;
  period_end: string;
  status: "accepted" | "rejected";
  rows_received: number;
  rows_accepted: number;
  test_excluded: number;
  report: { problems?: { line: number; problem: string }[] };
  created_at: string;
};
type Total = { batch_id: string; metric: string; total: string; event_count: number };

const errors: Record<string, string> = {
  form: "Check the label, cohort (letters, numbers, - _ . :), dates, and tick the synthetic-data box.",
  denied: "Only owners and analysts of this workspace can import.",
  failed: "Something went wrong. Nothing was imported.",
};
const fmt = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short", timeZone: "America/New_York" });
const SAMPLE = `event_id,metric,cohort,occurred_on,value,is_test
nov-001,media_spend,2026-11-web,2026-11-03,5000,false
nov-002,leads,2026-11-web,2026-11-05,50,false
nov-003,appointments_booked,2026-11-web,2026-11-12,15,false
nov-004,sales,2026-11-web,2026-11-20,3,false
nov-005,leads,2026-11-web,2026-11-21,999,true`;

export default async function Data({
  searchParams,
}: {
  searchParams: Promise<{ t?: string; e?: string; msg?: string; batch?: string }>;
}) {
  const sp = await searchParams;
  const { supabase } = await requireStaff();
  const { tenants, current } = await tenantsFor(supabase, sp.t);
  if (!current) return <p className="muted">No workspace access.</p>;

  const [{ data: batchRows }, { data: totalRows }, { data: defs }] = await Promise.all([
    supabase
      .from("import_batches")
      .select("id, label, cohort_key, period_start, period_end, status, rows_received, rows_accepted, test_excluded, report, created_at")
      .eq("tenant_id", current.id)
      .order("created_at", { ascending: false })
      .limit(50),
    supabase.from("metric_results").select("batch_id, metric, total::text, event_count").eq("tenant_id", current.id),
    supabase.from("metric_definitions").select("key, unit, description").order("key"),
  ]);
  const batches = (batchRows ?? []) as Batch[];
  const totals = (totalRows ?? []) as Total[];
  const latest = sp.batch ? batches.find((b) => b.id === sp.batch) : undefined;

  return (
    <>
      <h1>Data</h1>
      <TenantPicker tenants={tenants} current={current} path="/app/data" />
      <p className="muted">
        Practice data only in this phase: no live ad, analytics or CRM connections. A batch is checked as a whole. If any row has a
        problem, nothing from that batch is stored, and you get the full list to fix.
      </p>
      {sp.e && <p className="error">{sp.e === "csv" ? sp.msg : errors[sp.e] ?? errors.failed}</p>}
      {latest && (
        <div className="panel" role="status" style={{ marginTop: 12 }}>
          {latest.status === "accepted" ? (
            <p className="notice" style={{ margin: 0 }}>
              Imported {latest.rows_accepted} rows. {latest.test_excluded > 0 && `${latest.test_excluded} test rows were left out.`}
            </p>
          ) : (
            <>
              <p className="error" style={{ marginTop: 0 }}>
                Not imported. Fix these and try again:
              </p>
              <ul style={{ margin: 0 }}>
                {(latest.report.problems ?? []).map((p, i) => (
                  <li key={i}>
                    {p.line > 0 ? `Row ${p.line}: ` : ""}
                    {p.problem}
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}

      <h2>Import a batch</h2>
      <form action={importBatch} className="panel">
        <input type="hidden" name="tenant" value={current.id} />
        <div className="row">
          <div style={{ flex: 2 }}>
            <label htmlFor="label">Label</label>
            <input id="label" name="label" required minLength={3} maxLength={120} placeholder="Synthetic November web leads" />
          </div>
          <div>
            <label htmlFor="cohort">Cohort</label>
            <input id="cohort" name="cohort" required pattern="[A-Za-z0-9_.:\-]{1,60}" placeholder="2026-11-web" />
          </div>
          <div>
            <label htmlFor="start">Period start</label>
            <input id="start" name="start" type="date" required />
          </div>
          <div>
            <label htmlFor="end">Period end</label>
            <input id="end" name="end" type="date" required />
          </div>
        </div>
        <label htmlFor="csv">CSV rows</label>
        <textarea
          id="csv"
          name="csv"
          required
          rows={8}
          defaultValue={SAMPLE}
          style={{ width: "100%", fontFamily: "ui-monospace, monospace", fontSize: 13, background: "var(--bg)", color: "var(--text)", border: "1px solid var(--line)", borderRadius: 8, padding: 10 }}
        />
        <label style={{ display: "flex", gap: 8, alignItems: "center", color: "var(--text)" }}>
          <input type="checkbox" name="synthetic" required style={{ width: "auto" }} /> This is synthetic practice data, not real client data.
        </label>
        <button type="submit" style={{ marginTop: 12 }}>
          Check and import
        </button>
        <p className="muted" style={{ fontSize: 13, marginBottom: 0 }}>
          Metrics: {(defs ?? []).map((d: { key: string }) => d.key).join(", ")}. Counts must be whole numbers; money is in USD. Rows marked
          is_test = true are left out.
        </p>
      </form>

      <h2>Batches</h2>
      {batches.length === 0 ? (
        <p className="muted">No batches yet, or you can&apos;t see this workspace&apos;s data.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Batch</th>
              <th>Status</th>
              <th>Totals</th>
              <th>When (ET)</th>
            </tr>
          </thead>
          <tbody>
            {batches.map((b) => (
              <tr key={b.id}>
                <td>
                  {b.label}
                  <div className="muted" style={{ fontSize: 12 }}>
                    {b.cohort_key} · {b.period_start} to {b.period_end}
                  </div>
                </td>
                <td>
                  <span className="tag">{b.status}</span>
                  <div className="muted" style={{ fontSize: 12 }}>
                    {b.rows_accepted}/{b.rows_received} rows{b.test_excluded ? `, ${b.test_excluded} test` : ""}
                  </div>
                </td>
                <td style={{ fontSize: 13 }}>
                  {totals
                    .filter((t) => t.batch_id === b.id)
                    .map((t) => (
                      <div key={t.metric}>
                        {t.metric}: {t.total}
                      </div>
                    ))}
                </td>
                <td style={{ fontSize: 13 }}>{fmt.format(new Date(b.created_at))}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}
