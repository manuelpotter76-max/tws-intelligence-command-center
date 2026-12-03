import { AREA_LABEL, OUTCOME_LABEL, STATUS_LABEL, type ReportContent } from "@/audit/report";
import type { Observation } from "@/audit/observe";

const TYPE_LABEL: Record<string, string> = {
  contact_and_booking: "Contact and booking",
  trust_and_proof: "Trust and proof",
  content_and_offer: "Content and offer",
  search_basics: "Search basics",
  tracking_setup: "Tracking setup",
  technical: "Technical",
};

// Everything from the reviewed website is shown as plain text. React escapes it;
// nothing from a page is ever rendered as HTML or followed as a link automatically.

function Evidence({ o }: { o: Observation }) {
  return (
    <tr>
      <td>
        <strong>{o.id}</strong>
        <div className="muted" style={{ fontSize: 12 }}>
          {AREA_LABEL[o.area] ?? o.area}
        </div>
      </td>
      <td>
        <span className="tag">{STATUS_LABEL[o.status]}</span>
        <div style={{ fontSize: 13, marginTop: 4 }}>{o.key.replace(/_/g, " ")}</div>
      </td>
      <td style={{ fontSize: 13 }}>
        {o.value ?? <span className="muted">No value</span>}
        {o.evidence.slice(0, 3).map((e, i) => (
          <div key={i} className="muted" style={{ fontSize: 12, marginTop: 4, wordBreak: "break-all" }}>
            {e.url}
            {e.excerpt && (
              <pre style={{ whiteSpace: "pre-wrap", margin: "4px 0 0", padding: 6, border: "1px solid var(--line)", borderRadius: 6 }}>
                {e.excerpt.slice(0, 240)}
              </pre>
            )}
          </div>
        ))}
        {o.evidence.length > 3 && <div className="muted" style={{ fontSize: 12 }}>and {o.evidence.length - 3} more source(s)</div>}
      </td>
      <td style={{ fontSize: 12 }} className="muted">
        {o.limitations.map((l, i) => (
          <div key={i}>{l}</div>
        ))}
      </td>
    </tr>
  );
}

export function ReportView({ content, outcome }: { content: ReportContent; outcome: string }) {
  const byId = new Map(content.observations.map((o) => [o.id, o]));
  const draft = content.draft;
  const cents = (content.model?.calls ?? []).reduce((s, c) => s + c.cents, 0);
  const limitations = [...content.coverage.limitations, ...content.limitations];

  return (
    <div className="stack">
      <div className="panel">
        <p style={{ margin: 0 }}>
          <strong>Website:</strong> <span style={{ wordBreak: "break-all" }}>{content.url}</span>
        </p>
        <p style={{ margin: "4px 0 0" }}>
          <strong>Result:</strong> {OUTCOME_LABEL[outcome] ?? outcome}
        </p>
        <p className="muted" style={{ margin: "4px 0 0", fontSize: 13 }}>
          Pages read: {content.coverage.pagesRead} of {content.coverage.pagesRequested}. AI cost: ${(cents / 100).toFixed(2)} (
          {content.model?.calls.length ?? 0} call{content.model?.calls.length === 1 ? "" : "s"}).
        </p>
      </div>

      {limitations.length > 0 && (
        <div className="panel">
          <h2 style={{ marginTop: 0 }}>Limits of this review</h2>
          <ul style={{ margin: 0 }}>
            {limitations.map((l, i) => (
              <li key={i}>{l}</li>
            ))}
          </ul>
        </div>
      )}

      {(content.answers ?? []).length > 0 && (
        <div className="panel">
          <h2 style={{ marginTop: 0 }}>Owner answers used in this version</h2>
          <p className="muted" style={{ fontSize: 13 }}>What the business owner said, entered by staff. Not verified.</p>
          <ul style={{ margin: 0 }}>
            {content.answers!.map((a) => (
              <li key={a.id}>
                <strong>{a.id}</strong> {a.question}
                <div>The owner says: {a.answer}</div>
              </li>
            ))}
          </ul>
        </div>
      )}

      <h2>Recommendations</h2>
      {!draft || draft.opportunities.length === 0 ? (
        <p className="muted">No recommendations passed the checks for this review.</p>
      ) : (
        <>
          <p className="muted" style={{ fontSize: 13 }}>
            Changes the business could make, highest priority first. Benefits are likely effects, not promises: nothing here measured leads or
            sales.
          </p>
          {[...draft.opportunities]
            .sort((a, b) => (b.dt010_score ?? -1) - (a.dt010_score ?? -1))
            .map((o) => (
              <div key={o.id} className="panel" style={{ marginBottom: 12 }}>
                <p style={{ margin: 0 }}>
                  <strong>{o.id}</strong> {o.type && <span className="tag">{TYPE_LABEL[o.type] ?? o.type}</span>}
                  <span className="tag">
                    {o.dt010_score === null ? "Priority: unscored" : `Priority ${o.dt010_score} (${o.impact} × ${o.feasibility} × ${o.confidence})`}
                  </span>
                </p>
                <p style={{ margin: "8px 0", fontSize: 16 }}>{o.action}</p>
                <p style={{ margin: "0 0 4px", fontSize: 13 }}>
                  <strong>May help with:</strong> {o.customer_consequence_hypothesis}
                </p>
                <p style={{ margin: "0 0 4px", fontSize: 13 }}>
                  <strong>How to check it worked:</strong> {o.validation}
                </p>
                <p className="muted" style={{ margin: 0, fontSize: 12 }}>
                  Based on {o.findings.join(", ")}
                  {o.rationale ? `. ${o.rationale}` : ""}
                </p>
              </div>
            ))}
        </>
      )}

      <h2>Findings</h2>
      {!draft ? (
        <p className="muted">No AI draft: {content.draft_note ?? content.draft_status}. The evidence below was still collected.</p>
      ) : draft.findings.length === 0 ? (
        <p className="muted">The AI draft has no findings that passed the checks.</p>
      ) : (
        draft.findings.map((f) => (
          <div key={f.id} className="panel" style={{ marginBottom: 12 }}>
            <p style={{ margin: 0 }}>
              <strong>{f.id}</strong> <span className="tag">{f.class}</span> <span className="tag">confidence: {f.confidence}</span>
            </p>
            <p style={{ margin: "8px 0", fontSize: 16 }}>{f.claim}</p>
            {f.rationale && <p className="muted" style={{ margin: "0 0 8px", fontSize: 13 }}>Why: {f.rationale}</p>}
            {f.alternatives.length > 0 && (
              <p style={{ margin: "0 0 8px", fontSize: 13 }}>
                <strong>Other explanations:</strong> {f.alternatives.join(" / ")}
              </p>
            )}
            {f.knowledge_refs.length > 0 && (
              <p className="muted" style={{ margin: "0 0 8px", fontSize: 13 }}>
                Method references (not proof about this business): {f.knowledge_refs.join(", ")}
              </p>
            )}
            <table aria-label={`Evidence for ${f.id}`}>
              <thead>
                <tr>
                  <th>Evidence</th>
                  <th>Status</th>
                  <th>What was seen, and where</th>
                  <th>Limits</th>
                </tr>
              </thead>
              <tbody>
                {f.evidence.map((id) => {
                  const ans = (content.answers ?? []).find((a) => a.id === id);
                  if (ans) {
                    return (
                      <tr key={id}>
                        <td>
                          <strong>{id}</strong>
                          <div className="muted" style={{ fontSize: 12 }}>Owner answer</div>
                        </td>
                        <td>
                          <span className="tag">The owner says</span>
                        </td>
                        <td style={{ fontSize: 13 }}>{ans.answer}</td>
                        <td className="muted" style={{ fontSize: 12 }}>
                          Not verified. Asked: {ans.question}
                        </td>
                      </tr>
                    );
                  }
                  const o = byId.get(id);
                  return o ? (
                    <Evidence key={id} o={o} />
                  ) : (
                    <tr key={id}>
                      <td colSpan={4} className="error">
                        {id} is missing from this report.
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ))
      )}

      {draft && draft.unknowns.length > 0 && (
        <>
          <h2>Questions for the business</h2>
          <ul>
            {draft.unknowns.map((u, i) => (
              <li key={i}>{u}</li>
            ))}
          </ul>
        </>
      )}

      {draft && draft.dropped.length > 0 && (
        <>
          <h2>Removed by the automatic checks</h2>
          <p className="muted" style={{ fontSize: 13 }}>The AI wrote these, but they broke a rule, so they are not part of the findings.</p>
          <ul>
            {draft.dropped.map((d, i) => (
              <li key={i}>
                <strong>{d.item}:</strong> {d.problem}
              </li>
            ))}
          </ul>
        </>
      )}

      {(content.corrections ?? []).length > 0 && (
        <>
          <h2>Corrections</h2>
          <ul>
            {content.corrections!.map((c) => (
              <li key={c.version}>
                Version {c.version}: {c.note}
              </li>
            ))}
          </ul>
        </>
      )}

      <h2>Pages checked</h2>
      <table>
        <thead>
          <tr>
            <th>Page</th>
            <th>Result</th>
          </tr>
        </thead>
        <tbody>
          {content.pages.map((p, i) => (
            <tr key={i}>
              <td style={{ wordBreak: "break-all" }}>
                {p.url}
                {p.final_url && p.final_url !== p.url && <div className="muted" style={{ fontSize: 12 }}>ended at {p.final_url}</div>}
              </td>
              <td>
                <span className="tag">{p.outcome === "ok" ? (p.truncated ? "read in part" : "read") : p.outcome.replace(/_/g, " ")}</span>
                {p.reason && <div className="muted" style={{ fontSize: 12 }}>{p.reason}</div>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      <details>
        <summary style={{ cursor: "pointer", marginTop: 16 }}>All evidence ({content.observations.length} records)</summary>
        <table style={{ marginTop: 8 }}>
          <thead>
            <tr>
              <th>Evidence</th>
              <th>Status</th>
              <th>What was seen, and where</th>
              <th>Limits</th>
            </tr>
          </thead>
          <tbody>
            {content.observations.map((o) => (
              <Evidence key={o.id} o={o} />
            ))}
          </tbody>
        </table>
      </details>
    </div>
  );
}
