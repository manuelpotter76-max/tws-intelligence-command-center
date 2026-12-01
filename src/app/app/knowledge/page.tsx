import { requireStaff, tenantsFor } from "@/lib/auth";
import { TenantPicker } from "../tenant-picker";
import { activateSnapshot, grantKnowledge, revokeGrant, revokeSnapshot } from "./actions";

type Counts = { doctrine?: number; experiment?: number; research?: number; tool?: number; chunks?: number; documents?: number };
type Snapshot = {
  id: string;
  commit_sha: string;
  parser_version: string;
  state: string;
  counts: Counts | null;
  expected_counts: Counts;
  failure: string | null;
  staged_at: string | null;
  activated_at: string | null;
  is_active: boolean;
};
type Grant = { id: string; tenant_id: string; role: string; purpose: string; namespaces: string[]; expires_at: string | null; revoked_at: string | null };
type Item = {
  id?: string;
  chunk_id?: string;
  kind?: string;
  evidence: string;
  path: string;
  commit: string;
  lines: [number, number];
  heading_path: string[];
  text: string;
  limitations: string[];
  also_in?: { path: string; lines: [number, number] }[];
};
type Result = {
  status: "success" | "partial" | "unavailable" | "unauthorized" | "blocked";
  snapshot: { id: string; commit: string; pointer_version: number } | null;
  entries: Item[];
  chunks: Item[];
  missing_ids: string[];
  gap: boolean;
  tokens_used: number;
  notes: string[];
};

const NAMESPACES: [string, string][] = [
  ["provisional_doctrine", "Doctrine (provisional)"],
  ["proposed_experiment", "Experiments (proposed)"],
  ["provisional_research", "Research (provisional)"],
  ["provisional_framework", "Tools and frameworks (provisional)"],
  ["reference", "Reference and administrative"],
];
const LABEL = Object.fromEntries(NAMESPACES);

const notes: Record<string, { text: string; kind: "notice" | "error" }> = {
  activated: { text: "Done. That version is now the live library.", kind: "notice" },
  revoked: { text: "Version withdrawn. If it was live, search is unavailable until you activate another.", kind: "notice" },
  granted: { text: "Access granted.", kind: "notice" },
  grantrevoked: { text: "Access removed. It takes effect on the next search.", kind: "notice" },
  denied: { text: "Only an owner of an internal workspace, signed in with MFA, can do that.", kind: "error" },
  badstate: { text: "That version can't be activated in its current state.", kind: "error" },
  reason: { text: "Give a short reason (at least 3 characters).", kind: "error" },
  notfound: { text: "Not found, or already done.", kind: "error" },
  invalid: { text: "Check the form and try again.", kind: "error" },
  failed: { text: "Something went wrong. Nothing was changed.", kind: "error" },
};

const fmt = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short", timeZone: "America/New_York" });
const when = (s: string | null) => (s ? fmt.format(new Date(s)) : "");
const STATUS_TEXT: Record<Result["status"], string> = {
  success: "Results",
  partial: "Partial results",
  unavailable: "No library version is live yet.",
  unauthorized: "You don't have access to the library for this purpose in this workspace.",
  blocked: "Blocked.",
};

export default async function Knowledge({
  searchParams,
}: {
  searchParams: Promise<{ t?: string; ok?: string; e?: string; q?: string; ids?: string; purpose?: string }>;
}) {
  const sp = await searchParams;
  const { supabase } = await requireStaff();
  const { tenants, current } = await tenantsFor(supabase, sp.t);
  if (!current) return <p className="muted">No workspace access.</p>;

  const snaps = await supabase.rpc("knowledge_snapshots", { p_tenant: current.id });
  const canView = !snaps.error;
  const snapshots = (snaps.data ?? []) as Snapshot[];
  const { data: grantRows } = await supabase
    .from("knowledge_grants")
    .select("id, tenant_id, role, purpose, namespaces, expires_at, revoked_at")
    .order("created_at", { ascending: false });
  const grants = (grantRows ?? []) as Grant[];
  const tenantName = new Map(tenants.map((t) => [t.id, t.name]));
  const isInternal = current.kind === "internal";

  const purpose = (sp.purpose ?? "internal_research").trim();
  const ids = (sp.ids ?? "")
    .split(/[\s,]+/)
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean)
    .slice(0, 20);
  let result: Result | null = null;
  let searchError = "";
  if (sp.q || ids.length) {
    const { data, error } = await supabase.rpc("knowledge_search", {
      p_tenant: current.id,
      p_purpose: purpose,
      p_query: sp.q ?? null,
      p_ids: ids,
    });
    if (error) searchError = error.code === "22023" ? "Check the purpose and IDs (for example TWS-DT-074, EXP-001, RES-022)." : "Search failed.";
    else result = data as Result;
  }
  const note = notes[sp.ok ?? sp.e ?? ""];

  return (
    <>
      <h1>Knowledge library</h1>
      <TenantPicker tenants={tenants} current={current} path="/app/knowledge" />
      {note && (
        <p className={note.kind} role="status">
          {note.text}
        </p>
      )}

      <h2>Search</h2>
      <form action="/app/knowledge" className="panel">
        <input type="hidden" name="t" value={current.id} />
        <div className="row">
          <div style={{ flex: 2 }}>
            <label htmlFor="q">Words</label>
            <input id="q" name="q" defaultValue={sp.q ?? ""} placeholder="click-to-call mobile" maxLength={500} />
          </div>
          <div>
            <label htmlFor="ids">Exact IDs</label>
            <input id="ids" name="ids" defaultValue={sp.ids ?? ""} placeholder="TWS-DT-074, EXP-001" />
          </div>
          <div>
            <label htmlFor="purpose">Purpose</label>
            <input id="purpose" name="purpose" defaultValue={purpose} pattern="[a-z0-9_]{3,40}" />
          </div>
          <button type="submit">Search</button>
        </div>
      </form>
      {searchError && <p className="error">{searchError}</p>}
      {result && <Results result={result} />}

      {canView && (
        <>
          <h2>Library versions</h2>
          <p className="muted">
            New versions arrive from the &quot;Stage knowledge snapshot&quot; job. Check the counts against the expected numbers before
            activating. Activating, rolling back and withdrawing need an owner signed in with MFA.
          </p>
          {snapshots.length === 0 ? (
            <p className="muted">No versions staged yet.</p>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>Version</th>
                  <th>State</th>
                  <th>Counts (found / expected)</th>
                  <th>Dates (ET)</th>
                  <th aria-label="Actions" />
                </tr>
              </thead>
              <tbody>
                {snapshots.map((s) => (
                  <tr key={s.id}>
                    <td>
                      <code>{s.commit_sha.slice(0, 7)}</code>
                      <div className="muted" style={{ fontSize: 12 }}>
                        {s.parser_version}
                      </div>
                    </td>
                    <td>
                      <span className="tag">{s.is_active ? "live" : s.state}</span>
                      {s.failure && <div className="error">{s.failure}</div>}
                    </td>
                    <td style={{ fontSize: 13 }}>
                      {(["doctrine", "experiment", "research", "tool"] as const).map((k) => (
                        <div key={k}>
                          {k}: {s.counts?.[k] ?? "?"} / {s.expected_counts[k]}
                        </div>
                      ))}
                      <div className="muted">
                        {s.counts?.documents ?? "?"} documents, {s.counts?.chunks ?? "?"} passages
                      </div>
                    </td>
                    <td style={{ fontSize: 13 }}>
                      {s.staged_at && <div>Staged {when(s.staged_at)}</div>}
                      {s.activated_at && <div>Activated {when(s.activated_at)}</div>}
                    </td>
                    <td>
                      {(s.state === "staged" || s.state === "superseded") && (
                        <form action={activateSnapshot}>
                          <input type="hidden" name="tenant" value={current.id} />
                          <input type="hidden" name="snapshot" value={s.id} />
                          <button type="submit">{s.state === "superseded" ? "Roll back to this" : "Activate"}</button>
                        </form>
                      )}
                      {s.state !== "revoked" && s.state !== "failed" && (
                        <form action={revokeSnapshot} style={{ marginTop: 8 }}>
                          <input type="hidden" name="tenant" value={current.id} />
                          <input type="hidden" name="snapshot" value={s.id} />
                          <input name="reason" placeholder="Reason to withdraw" minLength={3} maxLength={300} required />
                          <button className="danger" type="submit" style={{ marginTop: 4 }}>
                            Withdraw
                          </button>
                        </form>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}

      <h2>Who can search</h2>
      {grants.length === 0 ? (
        <p className="muted">No access granted yet, or none you can see. Nobody can search until an owner grants access.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Workspace</th>
              <th>Role</th>
              <th>Purpose</th>
              <th>Can see</th>
              <th>Status</th>
              {isInternal && <th aria-label="Actions" />}
            </tr>
          </thead>
          <tbody>
            {grants.map((g) => (
              <tr key={g.id}>
                <td>{tenantName.get(g.tenant_id) ?? "Other workspace"}</td>
                <td>{g.role}</td>
                <td>
                  <code>{g.purpose}</code>
                </td>
                <td>
                  {g.namespaces.map((n) => (
                    <span key={n} className="tag">
                      {LABEL[n] ?? n}
                    </span>
                  ))}
                </td>
                <td>{g.revoked_at ? "removed" : g.expires_at ? `until ${when(g.expires_at)}` : "active"}</td>
                {isInternal && (
                  <td>
                    {!g.revoked_at && (
                      <form action={revokeGrant}>
                        <input type="hidden" name="tenant" value={current.id} />
                        <input type="hidden" name="grant" value={g.id} />
                        <button className="danger" type="submit">
                          Remove
                        </button>
                      </form>
                    )}
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {isInternal && canView && (
        <form action={grantKnowledge} className="panel" style={{ marginTop: 12 }}>
          <input type="hidden" name="tenant" value={current.id} />
          <div className="row">
            <div>
              <label htmlFor="target">Workspace</label>
              <select id="target" name="target" defaultValue={current.id}>
                {tenants.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="role">Role</label>
              <select id="role" name="role" defaultValue="owner">
                <option value="owner">Owner</option>
                <option value="analyst">Analyst</option>
                <option value="reviewer">Reviewer</option>
                <option value="knowledge_steward">Knowledge steward</option>
                <option value="scoped_admin">Scoped admin</option>
              </select>
            </div>
            <div>
              <label htmlFor="gpurpose">Purpose</label>
              <input id="gpurpose" name="purpose" defaultValue="internal_research" pattern="[a-z0-9_]{3,40}" required />
            </div>
            <div>
              <label htmlFor="expires">Expires (optional)</label>
              <input id="expires" name="expires" type="date" />
            </div>
          </div>
          <fieldset style={{ border: 0, padding: 0, margin: "12px 0 0" }}>
            <legend className="muted" style={{ fontSize: 13 }}>
              Can see
            </legend>
            {NAMESPACES.map(([value, label]) => (
              <label key={value} style={{ display: "inline-flex", gap: 6, marginRight: 16, color: "var(--text)" }}>
                <input type="checkbox" name="namespaces" value={value} style={{ width: "auto" }} defaultChecked /> {label}
              </label>
            ))}
          </fieldset>
          <button type="submit" style={{ marginTop: 12 }}>
            Grant access
          </button>
        </form>
      )}
    </>
  );
}

function Results({ result }: { result: Result }) {
  if (result.status === "unavailable" || result.status === "unauthorized" || result.status === "blocked") {
    return <p className="muted">{STATUS_TEXT[result.status]}</p>;
  }
  const items = [...result.entries, ...result.chunks];
  return (
    <section aria-live="polite" style={{ marginTop: 12 }}>
      <p className="muted" style={{ fontSize: 13 }}>
        {STATUS_TEXT[result.status]} from library version <code>{result.snapshot?.commit.slice(0, 7)}</code>.{" "}
        {result.notes.join(" ")}
      </p>
      {result.missing_ids.length > 0 && <p className="error">Not found (or not available to you): {result.missing_ids.join(", ")}</p>}
      {result.gap && <p className="muted">No passages matched those words. Try different words or an exact ID.</p>}
      {items.map((it) => (
        <article key={it.chunk_id ?? `${it.id}-${it.path}-${it.lines[0]}`} className="panel" style={{ marginTop: 12 }}>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            {it.id && <strong>{it.id}</strong>}
            <span className="tag">{LABEL[it.evidence] ?? it.evidence}</span>
            <span className="muted" style={{ fontSize: 13 }}>
              {it.path} lines {it.lines[0]}–{it.lines[1]} @ {it.commit.slice(0, 7)}
            </span>
          </div>
          {it.heading_path.length > 0 && (
            <div className="muted" style={{ fontSize: 12 }}>
              {it.heading_path.join(" › ")}
            </div>
          )}
          {it.limitations.length > 0 && <p className="error" style={{ margin: "6px 0" }}>Caution: {it.limitations.join("; ")}</p>}
          <pre style={{ whiteSpace: "pre-wrap", fontSize: 13, margin: "8px 0 0" }}>{it.text}</pre>
          {it.also_in && it.also_in.length > 0 && (
            <p className="muted" style={{ fontSize: 12 }}>
              Same passage also in: {it.also_in.map((a) => `${a.path} (${a.lines[0]}–${a.lines[1]})`).join(", ")}
            </p>
          )}
        </article>
      ))}
    </section>
  );
}
