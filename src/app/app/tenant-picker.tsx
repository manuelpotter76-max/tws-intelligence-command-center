import type { Tenant } from "@/lib/auth";

/** Plain GET form: no client JavaScript needed. */
export function TenantPicker({ tenants, current, path }: { tenants: Tenant[]; current: Tenant; path: string }) {
  if (tenants.length < 2) return <p className="muted">Workspace: {current.name}</p>;
  return (
    <form action={path} className="row" style={{ maxWidth: 420 }}>
      <div>
        <label htmlFor="t">Workspace</label>
        <select id="t" name="t" defaultValue={current.id}>
          {tenants.map((t) => (
            <option key={t.id} value={t.id}>
              {t.name}
            </option>
          ))}
        </select>
      </div>
      <button className="secondary" type="submit">
        Switch
      </button>
    </form>
  );
}
