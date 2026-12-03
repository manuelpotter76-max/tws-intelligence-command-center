import { TASK_LABEL } from "@/audit/report";
import { requireStaff, tenantsFor } from "@/lib/auth";
import { TenantPicker } from "../tenant-picker";
import { setBudget, startReview } from "./actions";

type Task = {
  id: string;
  status: string;
  payload: { url?: string; max_pages?: number };
  created_by: string;
  reserved_cents: number;
  spent_cents: number;
  block_reason: string | null;
  created_at: string;
};
const fmt = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short", timeZone: "America/New_York" });

export default async function Reviews({ searchParams }: { searchParams: Promise<{ t?: string; e?: string; msg?: string }> }) {
  const sp = await searchParams;
  const { supabase, user } = await requireStaff();
  const { tenants, current } = await tenantsFor(supabase, sp.t);
  if (!current) return <p className="muted">No workspace access.</p>;

  const [{ data: rows }, { data: me }, { data: budget }] = await Promise.all([
    supabase
      .from("tasks")
      .select("id, status, payload, created_by, reserved_cents, spent_cents, block_reason, created_at")
      .eq("tenant_id", current.id)
      .eq("kind", "w01_review")
      .order("created_at", { ascending: false })
      .limit(100),
    supabase.rpc("tenant_members", { p_tenant: current.id }),
    supabase.from("budget_limits").select("monthly_cap_cents, per_task_cap_cents").eq("tenant_id", current.id).maybeSingle(),
  ]);
  const tasks = (rows ?? []) as Task[];
  const roles: string[] = ((me ?? []) as { user_id: string; roles: string[] }[]).find((m) => m.user_id === user.id)?.roles ?? [];
  const canStart = roles.includes("owner") || roles.includes("analyst");
  const waiting = tasks.filter((t) => t.status === "review" && t.created_by !== user.id);
  const perTask = budget?.per_task_cap_cents as number | undefined;

  return (
    <>
      <h1>Website reviews</h1>
      <TenantPicker tenants={tenants} current={current} path="/app/reviews" />
      <p className="muted">
        First-pass (L01) reviews of a business&apos;s public website. They only read public pages, never fill in forms, and are never sent to
        anyone. Every review is checked by someone other than the person who started it.
      </p>
      <p>
        <a href={`/app/reviews/preview?t=${current.id}`}>Try the preview with made-up websites</a>{" "}
        <span className="muted">(no AI, no cost, nothing saved)</span>
      </p>
      {sp.e && (
        <p className="error" role="alert">
          {sp.e}
        </p>
      )}
      {sp.msg && (
        <p className="notice" role="status">
          {sp.msg}
        </p>
      )}

      {waiting.length > 0 && (
        <div className="panel" role="status" style={{ marginBottom: 12 }}>
          <strong>
            {waiting.length} review{waiting.length === 1 ? "" : "s"} waiting for a decision.
          </strong>{" "}
          {roles.includes("reviewer") || roles.includes("owner") ? "Open one below to review it." : "A reviewer or owner can review them."}
        </div>
      )}

      {canStart && (
        <>
          <h2>Start a review</h2>
          {perTask === undefined ? (
            <p className="error">No budget is set for this workspace, so reviews can&apos;t start. An owner sets it first.</p>
          ) : (
            <form action={startReview} className="panel">
              <input type="hidden" name="tenant" value={current.id} />
              <label htmlFor="url">Website address</label>
              <input id="url" name="url" required maxLength={2048} placeholder="https://www.example-plumbing.com" inputMode="url" />
              <div className="row">
                <div>
                  <label htmlFor="dollars">AI budget for this review (USD)</label>
                  <input id="dollars" name="dollars" type="number" min={0.05} max={perTask / 100} step={0.05} defaultValue={Math.min(1, perTask / 100)} required />
                </div>
                <div>
                  <label htmlFor="pages">Pages to read</label>
                  <input id="pages" name="pages" type="number" min={1} max={10} defaultValue={3} required />
                </div>
              </div>
              <p className="muted" style={{ fontSize: 13 }}>
                Mode: L01 only (public pages). The homepage plus same-site contact and service pages, as allowed by the site&apos;s
                robots.txt. Never TampaWebsiteServices.com. The workspace limit is ${(perTask / 100).toFixed(2)} per review and $
                {((budget?.monthly_cap_cents as number) / 100).toFixed(2)} per month. Unused budget is returned.
              </p>
              <button type="submit">Start review</button>
            </form>
          )}
        </>
      )}

      {roles.includes("owner") && (
        <details style={{ marginTop: 16 }} open={perTask === undefined}>
          <summary style={{ cursor: "pointer" }}>AI spending limits for this workspace</summary>
          <form action={setBudget} className="panel" style={{ marginTop: 8 }}>
            <input type="hidden" name="tenant" value={current.id} />
            <div className="row">
              <div>
                <label htmlFor="monthly">Monthly limit (USD)</label>
                <input id="monthly" name="monthly" type="number" min={0} max={500} step={1} defaultValue={budget ? (budget.monthly_cap_cents as number) / 100 : 25} required />
              </div>
              <div>
                <label htmlFor="perReview">Per review limit (USD)</label>
                <input id="perReview" name="perReview" type="number" min={0} max={25} step={0.05} defaultValue={budget ? (budget.per_task_cap_cents as number) / 100 : 1} required />
              </div>
            </div>
            <p className="muted" style={{ fontSize: 13 }}>
              The app stops a review before it can go over either limit. Agreed starting point: $25 a month and $1 per review. Keep the
              Anthropic account&apos;s own $50 monthly limit as a backstop. Owner only; changes are logged.
            </p>
            <button className="secondary" type="submit">
              Save limits
            </button>
          </form>
        </details>
      )}

      <h2>Reviews</h2>
      {tasks.length === 0 ? (
        <p className="muted">No reviews yet.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Website</th>
              <th>Status</th>
              <th>AI cost</th>
              <th>Started (ET)</th>
            </tr>
          </thead>
          <tbody>
            {tasks.map((t) => (
              <tr key={t.id}>
                <td style={{ wordBreak: "break-all" }}>
                  <a href={`/app/reviews/${t.id}?t=${current.id}`}>{t.payload.url ?? "(no address)"}</a>
                  {t.created_by === user.id && <div className="muted" style={{ fontSize: 12 }}>Started by you</div>}
                </td>
                <td>
                  <span className="tag">{TASK_LABEL[t.status] ?? t.status}</span>
                  {t.block_reason && <div className="muted" style={{ fontSize: 12 }}>{t.block_reason}</div>}
                </td>
                <td>${(t.spent_cents / 100).toFixed(2)}</td>
                <td>{fmt.format(new Date(t.created_at))}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}
