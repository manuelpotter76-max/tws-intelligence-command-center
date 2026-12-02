import { DECISION_LABEL, isReportContent, OUTCOME_LABEL, TASK_LABEL } from "@/audit/report";
import { requireStaff, tenantsFor } from "@/lib/auth";
import { cancelReview, decideReview, reviseReview } from "../actions";
import { ReportView } from "../report-view";

type Report = { version: number; author_kind: string; author_id: string | null; outcome: string; content: unknown; change_note: string | null; created_at: string };
type Decision = { report_version: number; reviewer_id: string; decision: string; notes: string | null; created_at: string };
const fmt = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short", timeZone: "America/New_York" });

export default async function ReviewDetail({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ t?: string; v?: string; e?: string; msg?: string }>;
}) {
  const { id } = await params;
  const sp = await searchParams;
  const { supabase, user } = await requireStaff();
  const { current } = await tenantsFor(supabase, sp.t);
  if (!current || !/^[0-9a-f-]{36}$/.test(id)) return <p className="muted">Not found.</p>;

  const [{ data: task }, { data: reportRows }, { data: decisionRows }, { data: me }] = await Promise.all([
    supabase.from("tasks").select("id, status, payload, created_by, reserved_cents, spent_cents, block_reason, cancel_requested, created_at").eq("tenant_id", current.id).eq("id", id).eq("kind", "w01_review").maybeSingle(),
    supabase.from("audit_reports").select("version, author_kind, author_id, outcome, content, change_note, created_at").eq("tenant_id", current.id).eq("task_id", id).order("version", { ascending: false }),
    supabase.from("audit_reviews").select("report_version, reviewer_id, decision, notes, created_at").eq("tenant_id", current.id).eq("task_id", id).order("created_at", { ascending: false }),
    supabase.rpc("tenant_members", { p_tenant: current.id }),
  ]);
  if (!task) return <p className="muted">Not found, or you can&apos;t see this workspace&apos;s reviews.</p>;

  const reports = (reportRows ?? []) as Report[];
  const decisions = (decisionRows ?? []) as Decision[];
  const members = (me ?? []) as { user_id: string; email: string; roles: string[] }[];
  const who = (uid: string | null) => (uid === user.id ? "you" : members.find((m) => m.user_id === uid)?.email ?? "another member");
  const roles = members.find((m) => m.user_id === user.id)?.roles ?? [];
  const latest = reports[0];
  const shown = reports.find((r) => r.version === Number(sp.v)) ?? latest;
  const latestDecision = latest ? decisions.find((d) => d.report_version === latest.version) : undefined;
  const involved = task.created_by === user.id || reports.some((r) => r.author_id === user.id);
  const canReview = task.status === "review" && !!latest && (roles.includes("reviewer") || roles.includes("owner")) && !involved;
  const canRevise = (task.status === "review" || task.status === "completed") && !!latest && (roles.includes("owner") || roles.includes("analyst"));
  const canCancel = (task.status === "queued" || task.status === "running") && !task.cancel_requested && (roles.includes("owner") || task.created_by === user.id);
  const content = shown && isReportContent(shown.content) ? shown.content : null;
  const editable = latest && isReportContent(latest.content) ? latest.content : null;

  return (
    <>
      <p>
        <a href={`/app/reviews?t=${current.id}`}>&larr; All reviews</a>
      </p>
      <h1 style={{ wordBreak: "break-all" }}>{(task.payload as { url?: string }).url}</h1>
      <p>
        <span className="tag">{TASK_LABEL[task.status] ?? task.status}</span>
        {task.cancel_requested && task.status === "running" && <span className="tag">Cancel requested</span>}
        <span className="muted" style={{ fontSize: 13 }}>
          {" "}
          Started by {who(task.created_by)} on {fmt.format(new Date(task.created_at))}. AI cost ${(task.spent_cents / 100).toFixed(2)} of $
          {(task.reserved_cents / 100).toFixed(2)} reserved.
        </span>
      </p>
      {task.block_reason && <p className="muted">Reason: {task.block_reason}</p>}
      {sp.msg && (
        <p className="notice" role="status">
          {sp.msg}
        </p>
      )}
      {sp.e && (
        <p className="error" role="alert">
          {sp.e}
        </p>
      )}
      {canCancel && (
        <form action={cancelReview}>
          <input type="hidden" name="tenant" value={current.id} />
          <input type="hidden" name="task" value={task.id} />
          <button className="danger" type="submit">
            Cancel this review
          </button>
        </form>
      )}

      {!latest ? (
        <p className="muted">
          No report yet. {task.status === "queued" || task.status === "running" ? <a href={`/app/reviews/${id}?t=${current.id}`}>Refresh</a> : null}
        </p>
      ) : (
        <>
          <div className="panel" style={{ margin: "12px 0" }} role="status">
            {latestDecision ? (
              <p style={{ margin: 0 }}>
                <strong>Version {latest.version}: {DECISION_LABEL[latestDecision.decision]}</strong> by {who(latestDecision.reviewer_id)} on{" "}
                {fmt.format(new Date(latestDecision.created_at))}.{latestDecision.notes && <> Notes: {latestDecision.notes}</>}
                {(latestDecision.decision === "accept" || latestDecision.decision === "accept_partial") && (
                  <span className="muted"> Accepted as an internal record only. It is not approved for sending to anyone.</span>
                )}
              </p>
            ) : (
              <p style={{ margin: 0 }}>
                <strong>Version {latest.version} has no decision yet.</strong>{" "}
                {decisions.some((d) => d.report_version < latest.version) && <span className="muted">Decisions on earlier versions no longer apply.</span>}
              </p>
            )}
          </div>

          {reports.length > 1 && (
            <form className="row" style={{ maxWidth: 420 }}>
              <input type="hidden" name="t" value={current.id} />
              <div>
                <label htmlFor="v">Version shown</label>
                <select id="v" name="v" defaultValue={String(shown!.version)}>
                  {reports.map((r) => (
                    <option key={r.version} value={r.version}>
                      Version {r.version}
                      {r.version === latest.version ? " (latest)" : ""}
                    </option>
                  ))}
                </select>
              </div>
              <button className="secondary" type="submit">
                Show
              </button>
            </form>
          )}
          {shown!.version !== latest.version && <p className="error">You are looking at an older version. Reviews always apply to the latest one.</p>}

          {content ? <ReportView content={content} outcome={shown!.outcome} /> : <p className="error">This version could not be displayed.</p>}

          {canReview && (
            <>
              <h2>Your decision on version {latest.version}</h2>
              <form action={decideReview} className="panel">
                <input type="hidden" name="tenant" value={current.id} />
                <input type="hidden" name="task" value={task.id} />
                <input type="hidden" name="version" value={latest.version} />
                <fieldset style={{ border: 0, padding: 0, margin: 0 }}>
                  <legend className="muted" style={{ fontSize: 13 }}>
                    Result: {OUTCOME_LABEL[latest.outcome] ?? latest.outcome}
                  </legend>
                  {latest.outcome === "full" && <Choice value="accept" label="Accept as an internal record" />}
                  {latest.outcome === "partial" && <Choice value="accept_partial" label="Accept as partial (the gaps are stated)" />}
                  <Choice value="request_revision" label="Ask for changes" />
                  <Choice value="reject" label="Reject" />
                </fieldset>
                <label htmlFor="notes">Notes (required to reject or ask for changes)</label>
                <textarea id="notes" name="notes" rows={3} maxLength={4000} style={{ width: "100%" }} />
                <p className="muted" style={{ fontSize: 13 }}>
                  Accepting does not approve sending or sharing anything. Check each finding against its evidence above.
                </p>
                <button type="submit">Record decision</button>
              </form>
            </>
          )}
          {task.status === "review" && !canReview && involved && (
            <p className="muted">You started or edited this review, so someone else has to make the decision.</p>
          )}

          {canRevise && editable?.draft && editable.draft.findings.length > 0 && (
            <details style={{ marginTop: 16 }}>
              <summary style={{ cursor: "pointer" }}>Correct the findings (creates version {latest.version + 1})</summary>
              <form action={reviseReview} className="panel" style={{ marginTop: 8 }}>
                <input type="hidden" name="tenant" value={current.id} />
                <input type="hidden" name="task" value={task.id} />
                <input type="hidden" name="version" value={latest.version} />
                <p className="muted" style={{ fontSize: 13, marginTop: 0 }}>
                  You can reword or remove findings. Evidence links can&apos;t be changed by hand, and reworded text must follow the same rules
                  as the AI. Saving sends the review back for a decision; any earlier approval stops counting, and you can&apos;t be the
                  reviewer.
                </p>
                {editable.draft.findings.map((f) => (
                  <div key={f.id} style={{ marginBottom: 12 }}>
                    <input type="hidden" name="finding" value={f.id} />
                    <label htmlFor={`claim-${f.id}`}>
                      {f.id} (evidence {f.evidence.join(", ")})
                    </label>
                    <textarea id={`claim-${f.id}`} name={`claim-${f.id}`} defaultValue={f.claim} rows={2} maxLength={400} style={{ width: "100%" }} />
                    <label style={{ display: "flex", gap: 8, alignItems: "center", color: "var(--text)" }}>
                      <input type="checkbox" name={`remove-${f.id}`} style={{ width: "auto" }} /> Remove {f.id}
                    </label>
                  </div>
                ))}
                <label htmlFor="note">What changed and why (required)</label>
                <input id="note" name="note" required maxLength={1000} />
                <button type="submit" style={{ marginTop: 12 }}>
                  Save as version {latest.version + 1}
                </button>
              </form>
            </details>
          )}

          <h2>History</h2>
          <ul>
            {reports
              .slice()
              .reverse()
              .map((r) => {
                const d = decisions.find((x) => x.report_version === r.version);
                return (
                  <li key={r.version}>
                    Version {r.version}: {r.author_kind === "worker" ? "drafted by the worker" : `corrected by ${who(r.author_id)}`} on{" "}
                    {fmt.format(new Date(r.created_at))}
                    {r.change_note && <> ({r.change_note})</>}
                    {d && (
                      <>
                        . {DECISION_LABEL[d.decision]} by {who(d.reviewer_id)}
                        {d.notes && <>: {d.notes}</>}
                      </>
                    )}
                  </li>
                );
              })}
          </ul>
        </>
      )}
    </>
  );
}

function Choice({ value, label }: { value: string; label: string }) {
  return (
    <label style={{ display: "flex", gap: 8, alignItems: "center", color: "var(--text)", fontSize: 15 }}>
      <input type="radio" name="decision" value={value} required style={{ width: "auto" }} /> {label}
    </label>
  );
}
