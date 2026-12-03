import { buildPreview } from "@/audit/preview";
import { requireStaff } from "@/lib/auth";
import { ReportView } from "../report-view";
import { SAMPLE_SITES } from "./samples";

export default async function Preview({ searchParams }: { searchParams: Promise<{ t?: string; site?: string }> }) {
  const sp = await searchParams;
  await requireStaff();
  const key = sp.site && SAMPLE_SITES[sp.site] ? sp.site : "plumbing-home";
  const { content, outcome } = buildPreview(key, SAMPLE_SITES[key]!.html);
  const back = sp.t ? `/app/reviews?t=${encodeURIComponent(sp.t)}` : "/app/reviews";

  return (
    <>
      <p>
        <a href={back}>&larr; All reviews</a>
      </p>
      <h1>Preview: how a review looks</h1>
      <div className="panel" role="note" style={{ margin: "12px 0" }}>
        <strong>Nothing here is real.</strong> The website is made up, the &quot;AI&quot; reply is pre-written, and nothing is saved or
        charged. The reading, evidence and checks are the same code real reviews use. Finding F-03 breaks the rules on purpose, so you can
        see the checks remove it.
      </div>
      <form className="row" style={{ maxWidth: 520 }}>
        {sp.t && <input type="hidden" name="t" value={sp.t} />}
        <div>
          <label htmlFor="site">Made-up website</label>
          <select id="site" name="site" defaultValue={key}>
            {Object.entries(SAMPLE_SITES).map(([k, s]) => (
              <option key={k} value={k}>
                {s.label}
              </option>
            ))}
          </select>
        </div>
        <button className="secondary" type="submit">
          Show
        </button>
      </form>
      <ReportView content={content} outcome={outcome} />
      <h2>Decision</h2>
      <p className="muted">
        On a real review, a reviewer who didn&apos;t start or edit it sees the decision form here: accept, accept as partial, ask for
        changes, or reject. The preview has no decision form because nothing is saved.
      </p>
    </>
  );
}
