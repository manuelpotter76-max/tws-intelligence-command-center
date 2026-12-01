import { requireStaff, tenantsFor } from "@/lib/auth";
import { TenantPicker } from "../tenant-picker";

type Event = { id: number; actor_id: string; action: string; target: string | null; detail: Record<string, unknown>; created_at: string };

const fmt = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short", timeZone: "America/New_York" });

export default async function Audit({ searchParams }: { searchParams: Promise<{ t?: string }> }) {
  const { supabase } = await requireStaff();
  const { tenants, current } = await tenantsFor(supabase, (await searchParams).t);
  if (!current) return <p className="muted">No workspace access.</p>;

  const [{ data: events }, { data: members }] = await Promise.all([
    supabase
      .from("audit_events")
      .select("id, actor_id, action, target, detail, created_at")
      .eq("tenant_id", current.id)
      .order("created_at", { ascending: false })
      .limit(200),
    supabase.rpc("tenant_members", { p_tenant: current.id }),
  ]);
  const email = new Map(((members ?? []) as { user_id: string; email: string }[]).map((m) => [m.user_id, m.email]));
  const rows = (events ?? []) as Event[];

  return (
    <>
      <h1>Activity log</h1>
      <TenantPicker tenants={tenants} current={current} path="/app/audit" />
      <p className="muted">Entries can&apos;t be edited or deleted by anyone. Owners and scoped admins can read them.</p>
      {rows.length === 0 ? (
        <p className="muted">Nothing to show, or you don&apos;t have access to this log.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>When (ET)</th>
              <th>Who</th>
              <th>What</th>
              <th>Target</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id}>
                <td>{fmt.format(new Date(r.created_at))}</td>
                <td>{email.get(r.actor_id) ?? r.actor_id}</td>
                <td>
                  <code>{r.action}</code>
                  {typeof r.detail?.role === "string" && <span className="tag">{r.detail.role}</span>}
                </td>
                <td>{r.target ? (email.get(r.target) ?? r.target) : ""}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}
