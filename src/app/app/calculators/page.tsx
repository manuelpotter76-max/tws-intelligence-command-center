import { isDeepStrictEqual } from "node:util";
import { specFor, TOOL_SPECS } from "@/calc/fields";
import { CALC_VERSION, isValue, type Output } from "@/calc/result";
import { runTool } from "@/calc/tools";
import { requireStaff, tenantsFor } from "@/lib/auth";
import { TenantPicker } from "../tenant-picker";
import { runCalculator } from "./actions";

type Run = {
  id: string;
  tool: string;
  version: string;
  status: "success" | "invalid";
  inputs: Record<string, unknown>;
  outputs: { outputs: Record<string, Output>; errors: { field: string; message: string }[]; assumptions: string[] };
  warnings: string[];
  blocks: string[];
  batch_id: string | null;
  lineage: Record<string, string>;
  created_at: string;
};
type Batch = { id: string; label: string; cohort_key: string };

const errors: Record<string, string> = {
  form: "Pick a calculator and try again.",
  denied: "Only owners and analysts of this workspace can run calculators.",
  batch: "That batch isn't available.",
  failed: "Something went wrong. Nothing was saved.",
};
const BLOCKS: Record<string, string> = {
  no_positive_spend_recommendation: "No spend recommendation: the allowance is zero or negative.",
  no_positive_media_recommendation: "No media recommendation: the media allowance is zero or negative.",
  plan_blocked: "Plan blocked: the numbers don't support this target as stated.",
};
const fmt = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short", timeZone: "America/New_York" });
const label = (s: string) => s.replace(/_/g, " ");

export default async function Calculators({
  searchParams,
}: {
  searchParams: Promise<{ t?: string; tool?: string; run?: string; e?: string }>;
}) {
  const sp = await searchParams;
  const { supabase } = await requireStaff();
  const { tenants, current } = await tenantsFor(supabase, sp.t);
  if (!current) return <p className="muted">No workspace access.</p>;
  const spec = specFor(sp.tool ?? "") ?? TOOL_SPECS[0]!;

  const [{ data: runRows }, { data: batchRows }] = await Promise.all([
    supabase
      .from("calculation_runs")
      .select("id, tool, version, status, inputs, outputs, warnings, blocks, batch_id, lineage, created_at")
      .eq("tenant_id", current.id)
      .order("created_at", { ascending: false })
      .limit(20),
    supabase.from("import_batches").select("id, label, cohort_key").eq("tenant_id", current.id).eq("status", "accepted").order("created_at", { ascending: false }),
  ]);
  const runs = (runRows ?? []) as Run[];
  const batches = (batchRows ?? []) as Batch[];
  const shown = sp.run ? runs.find((r) => r.id === sp.run) : undefined;
  const usesBatch = spec.fields.some((f) => f.metric);

  return (
    <>
      <h1>Calculators</h1>
      <TenantPicker tenants={tenants} current={current} path="/app/calculators" />
      <p className="muted">
        Exact math, no rounding drift. Results are diagnostics from your library&apos;s formulas, not recommendations or forecasts.
        Every run is saved with its inputs, version and data source.
      </p>
      {sp.e && <p className="error">{errors[sp.e] ?? errors.failed}</p>}

      <form action="/app/calculators" className="row" style={{ maxWidth: 520, marginTop: 12 }}>
        <input type="hidden" name="t" value={current.id} />
        <div>
          <label htmlFor="tool">Calculator</label>
          <select id="tool" name="tool" defaultValue={spec.id}>
            {TOOL_SPECS.map((t) => (
              <option key={t.id} value={t.id}>
                {t.title} ({t.source})
              </option>
            ))}
          </select>
        </div>
        <button className="secondary" type="submit">
          Open
        </button>
      </form>

      {shown && <RunView run={shown} batches={batches} />}

      <h2>
        {spec.title} <span className="muted" style={{ fontWeight: 400 }}>({spec.source})</span>
      </h2>
      <form action={runCalculator} className="panel">
        <input type="hidden" name="tenant" value={current.id} />
        <input type="hidden" name="tool" value={spec.id} />
        {usesBatch && (
          <div>
            <label htmlFor="batch">Fill blank counts and totals from a data batch (optional)</label>
            <select id="batch" name="batch" defaultValue="">
              <option value="">No batch, enter everything by hand</option>
              {batches.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.label} ({b.cohort_key})
                </option>
              ))}
            </select>
          </div>
        )}
        <div className="row">
          {spec.fields.map((f) =>
            f.kind === "bool" ? (
              <div key={f.name} style={{ flexBasis: "100%" }}>
                <label style={{ display: "flex", gap: 8, alignItems: "center", color: "var(--text)" }}>
                  <input type="checkbox" name={f.name} style={{ width: "auto" }} /> {f.label}
                </label>
              </div>
            ) : f.kind === "levels" || f.kind === "stages" ? (
              <div key={f.name} style={{ flexBasis: "100%" }}>
                <label htmlFor={f.name}>{f.label}</label>
                <textarea
                  id={f.name}
                  name={f.name}
                  rows={5}
                  placeholder={f.kind === "levels" ? "0, 0\n5000, 20\n10000, 35" : "lead = 0.10\nappointment = 0.30"}
                  style={{ width: "100%", fontFamily: "ui-monospace, monospace", fontSize: 13, background: "var(--bg)", color: "var(--text)", border: "1px solid var(--line)", borderRadius: 8, padding: 10 }}
                />
              </div>
            ) : (
              <div key={f.name}>
                <label htmlFor={f.name}>
                  {f.label}
                  {f.required ? " *" : ""}
                  {f.metric ? <span className="muted"> · batch: {f.metric}</span> : null}
                </label>
                <input id={f.name} name={f.name} inputMode="decimal" autoComplete="off" />
              </div>
            ),
          )}
        </div>
        <button type="submit" style={{ marginTop: 12 }}>
          Calculate and save
        </button>
      </form>

      <h2>Recent runs</h2>
      {runs.length === 0 ? (
        <p className="muted">No runs yet.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>When (ET)</th>
              <th>Calculator</th>
              <th>Status</th>
              <th>Source</th>
            </tr>
          </thead>
          <tbody>
            {runs.map((r) => (
              <tr key={r.id}>
                <td style={{ fontSize: 13 }}>
                  <a href={`/app/calculators?t=${current.id}&tool=${encodeURIComponent(r.tool)}&run=${r.id}`}>{fmt.format(new Date(r.created_at))}</a>
                </td>
                <td>{specFor(r.tool)?.title ?? r.tool}</td>
                <td>
                  <span className="tag">{r.status}</span>
                  {r.blocks.length > 0 && <span className="tag">blocked advice</span>}
                </td>
                <td style={{ fontSize: 13 }}>{r.batch_id ? batches.find((b) => b.id === r.batch_id)?.label ?? "data batch" : "entered by hand"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

/** Shows a saved run and re-checks it by recomputing from the stored inputs. */
function RunView({ run, batches }: { run: Run; batches: Batch[] }) {
  const again = runTool(run.tool, run.inputs);
  const sameVersion = again.version === run.version;
  const verified = sameVersion && isDeepStrictEqual(again.outputs, run.outputs.outputs) && again.status === run.status;
  const outputs = Object.entries(run.outputs.outputs ?? {});
  return (
    <section className="panel" style={{ marginTop: 16 }} aria-live="polite">
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        <strong>{specFor(run.tool)?.title ?? run.tool}</strong>
        <span className="tag">{run.status}</span>
        <span className="muted" style={{ fontSize: 13 }}>
          {run.tool} · {run.version}
        </span>
        <span className={verified ? "notice" : "error"} style={{ fontSize: 13 }}>
          {verified
            ? "Re-checked: recomputing from the saved inputs gives the same result."
            : sameVersion
              ? "Warning: recomputing gives a different result than what was saved."
              : `Saved with ${run.version}; the current calculator is ${CALC_VERSION}.`}
        </span>
      </div>

      {run.status === "invalid" ? (
        <>
          <p className="error">Not calculated. Fix these inputs:</p>
          <ul>
            {run.outputs.errors.map((e, i) => (
              <li key={i}>
                {label(e.field)}: {e.message}
              </li>
            ))}
          </ul>
        </>
      ) : (
        <table style={{ marginTop: 8 }}>
          <tbody>
            {outputs.map(([k, o]) => (
              <tr key={k}>
                <td>{label(k)}</td>
                <td style={{ fontVariantNumeric: "tabular-nums" }}>
                  {isValue(o) ? (
                    <>
                      <strong>{o.unit === "USD" ? `$${o.value}` : o.unit === "percent" ? `${o.value}%` : o.value}</strong>{" "}
                      <span className="muted" style={{ fontSize: 12 }}>
                        {o.unit === "USD" || o.unit === "percent" ? "" : o.unit} · {o.rounding}
                        {o.exact.includes("/") ? ` · exact ${o.exact}` : ""}
                      </span>
                    </>
                  ) : (
                    <span className="muted">Unavailable: {o.reason}</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {run.blocks.map((b) => (
        <p key={b} className="error">
          {BLOCKS[b] ?? b}
        </p>
      ))}
      {run.warnings.length > 0 && (
        <ul className="muted">
          {run.warnings.map((w, i) => (
            <li key={i}>{w}</li>
          ))}
        </ul>
      )}
      {run.outputs.assumptions?.length > 0 && <p className="muted" style={{ fontSize: 13 }}>Assumptions: {run.outputs.assumptions.join(" ")}</p>}
      {Object.keys(run.lineage).length > 0 && (
        <p className="muted" style={{ fontSize: 13 }}>
          From batch {batches.find((b) => b.id === run.batch_id)?.label ?? run.batch_id}:{" "}
          {Object.entries(run.lineage)
            .map(([field, metric]) => `${label(field)} ← ${metric}`)
            .join(", ")}
        </p>
      )}
    </section>
  );
}
