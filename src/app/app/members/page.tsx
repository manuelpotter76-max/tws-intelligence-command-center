import { requireStaff, tenantsFor } from "@/lib/auth";
import { TenantPicker } from "../tenant-picker";
import { inviteMember, setMemberStatus } from "../actions";

type Member = { user_id: string; email: string; status: "active" | "revoked"; roles: string[]; created_at: string };

const notes: Record<string, { text: string; kind: "notice" | "error" }> = {
  invited: { text: "Member added.", kind: "notice" },
  revoked: { text: "Access revoked. It takes effect on their next action.", kind: "notice" },
  restored: { text: "Access restored.", kind: "notice" },
  noaccount: { text: "No account exists for that email. Create it in Supabase Auth first, then add it here.", kind: "error" },
  denied: { text: "Only an owner can do that, and never on their own access.", kind: "error" },
  invalid: { text: "Check the email and role.", kind: "error" },
  failed: { text: "Something went wrong. Nothing was changed.", kind: "error" },
};

export default async function Members({ searchParams }: { searchParams: Promise<{ t?: string; ok?: string; e?: string }> }) {
  const sp = await searchParams;
  const { supabase, user } = await requireStaff();
  const { tenants, current } = await tenantsFor(supabase, sp.t);
  if (!current) return <p className="muted">No workspace access.</p>;

  const { data } = await supabase.rpc("tenant_members", { p_tenant: current.id });
  const members = (data ?? []) as Member[];
  const iAmOwner = members.some((m) => m.user_id === user.id && m.roles.includes("owner"));
  const note = notes[sp.ok ?? sp.e ?? ""];

  return (
    <>
      <h1>Members</h1>
      <TenantPicker tenants={tenants} current={current} path="/app/members" />
      {note && (
        <p className={note.kind} role="status">
          {note.text}
        </p>
      )}
      {!iAmOwner && <p className="muted">Only owners can see and manage everyone. You can see your own access.</p>}

      <table style={{ marginTop: 12 }}>
        <thead>
          <tr>
            <th>Email</th>
            <th>Roles</th>
            <th>Status</th>
            {iAmOwner && <th aria-label="Actions" />}
          </tr>
        </thead>
        <tbody>
          {members.map((m) => (
            <tr key={m.user_id}>
              <td>
                {m.email}
                {m.user_id === user.id && <span className="muted"> (you)</span>}
              </td>
              <td>
                {m.roles.map((r) => (
                  <span key={r} className="tag">
                    {r}
                  </span>
                ))}
              </td>
              <td>{m.status}</td>
              {iAmOwner && (
                <td>
                  {m.user_id !== user.id && (
                    <form action={setMemberStatus}>
                      <input type="hidden" name="tenant" value={current.id} />
                      <input type="hidden" name="user" value={m.user_id} />
                      <input type="hidden" name="status" value={m.status === "active" ? "revoked" : "active"} />
                      <button className={m.status === "active" ? "danger" : "secondary"} type="submit">
                        {m.status === "active" ? "Revoke" : "Restore"}
                      </button>
                    </form>
                  )}
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>

      {iAmOwner && (
        <>
          <h2>Add a member</h2>
          <form action={inviteMember} className="panel">
            <input type="hidden" name="tenant" value={current.id} />
            <div className="row">
              <div>
                <label htmlFor="email">Email</label>
                <input id="email" name="email" type="email" required />
              </div>
              <div>
                <label htmlFor="role">Role</label>
                <select id="role" name="role" defaultValue="analyst">
                  <option value="analyst">Analyst</option>
                  <option value="reviewer">Reviewer</option>
                  <option value="knowledge_steward">Knowledge steward</option>
                  <option value="scoped_admin">Scoped admin</option>
                  <option value="owner">Owner</option>
                </select>
              </div>
              <button type="submit">Add</button>
            </div>
            <p className="muted" style={{ fontSize: 13, marginBottom: 0 }}>
              The person needs an account first (Supabase → Authentication → Users → Add user). Public sign-up is off.
            </p>
          </form>
        </>
      )}
    </>
  );
}
