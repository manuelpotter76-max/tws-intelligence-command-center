import { requireStaff, tenantsFor } from "@/lib/auth";
import { TenantPicker } from "./tenant-picker";

export default async function Overview({ searchParams }: { searchParams: Promise<{ t?: string }> }) {
  const { supabase } = await requireStaff();
  const { tenants, current } = await tenantsFor(supabase, (await searchParams).t);

  if (!current) {
    return (
      <>
        <h1>Overview</h1>
        <p className="muted">You don&apos;t have access to any workspace yet. Ask an owner to add you.</p>
      </>
    );
  }

  // Every count is filtered by Row Level Security: it shows what you may see.
  const [members, prospects, events, me] = await Promise.all([
    supabase.rpc("tenant_members", { p_tenant: current.id }),
    supabase.from("prospects").select("id", { count: "exact", head: true }).eq("tenant_id", current.id),
    supabase.from("audit_events").select("id", { count: "exact", head: true }).eq("tenant_id", current.id),
    supabase.from("role_grants").select("role").eq("tenant_id", current.id),
  ]);
  const myRoles = (me.data ?? []).map((r) => r.role as string);
  const active = (members.data ?? []).filter((m: { status: string }) => m.status === "active").length;

  return (
    <>
      <h1>Overview</h1>
      <TenantPicker tenants={tenants} current={current} path="/app" />
      <p className="muted">
        Your roles here: {myRoles.length ? myRoles.map((r) => <span key={r} className="tag">{r}</span>) : "none"}
      </p>
      <div className="cards" style={{ marginTop: 16 }}>
        <div className="panel card">
          <div className="muted">Active members</div>
          <div className="num">{active}</div>
        </div>
        <div className="panel card">
          <div className="muted">Prospects</div>
          <div className="num">{prospects.count ?? 0}</div>
        </div>
        <div className="panel card">
          <div className="muted">Activity log entries</div>
          <div className="num">{events.count ?? 0}</div>
        </div>
        <div className="panel card">
          <div className="muted">Website reviews</div>
          <div className="num">–</div>
          <div className="muted" style={{ fontSize: 13 }}>Arrives in M4</div>
        </div>
      </div>
      <h2>What works today</h2>
      <p className="muted">
        Milestone M1 is the secure foundation: invite-only sign-in with two-step verification, workspaces, roles,
        and an activity log that can&apos;t be edited. Website reviews, knowledge search and calculators come in later
        milestones, each approved separately.
      </p>
    </>
  );
}
