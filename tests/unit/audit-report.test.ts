import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildPreview } from "@/audit/preview";
import { isReportContent, reviseContent } from "@/audit/report";
import { SAMPLE_SITES } from "@/app/app/reviews/preview/samples";

// M4-7: staff corrections and the preview. No network, AI or database.

const base = () => buildPreview("plumbing-home", SAMPLE_SITES["plumbing-home"]!.html).content;

describe("preview", () => {
  it("uses the real checks: the deliberately broken claim is removed, scores are computed", () => {
    for (const key of Object.keys(SAMPLE_SITES)) {
      const { content } = buildPreview(key, SAMPLE_SITES[key]!.html);
      expect(isReportContent(content)).toBe(true);
      expect(content.draft!.findings.map((f) => f.id), key).toEqual(["F-01", "F-02"]);
      expect([...new Set(content.draft!.dropped.map((d) => d.item))], key).toEqual(["F-03"]);
      expect(content.draft!.opportunities.map((o) => o.dt010_score), key).toEqual([45, null]);
      expect(content.limitations[0]).toContain("PREVIEW");
      expect(content.model!.calls).toEqual([]);
    }
  });

  it("the preview's copies of the made-up sites match the test fixtures exactly", () => {
    for (const [key, s] of Object.entries(SAMPLE_SITES)) {
      expect(s.html).toBe(readFileSync(`tests/fixtures/sites/${key}.html`, "utf8"));
    }
  });
});

describe("staff corrections", () => {
  it("rewords a finding and records the correction", () => {
    const r = reviseContent(base(), [{ id: "F-01", claim: "The homepage shows one phone number, also as a tap-to-call link." }], "Tighter wording", 2);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.content.draft!.findings[0]!.claim).toBe("The homepage shows one phone number, also as a tap-to-call link.");
    expect(r.content.draft!.findings[0]!.evidence).toEqual(base().draft!.findings[0]!.evidence); // evidence untouched
    expect(r.content.corrections).toEqual([{ version: 2, note: "Tighter wording" }]);
  });

  it("removing a finding removes the next steps that depend on it", () => {
    const r = reviseContent(base(), [{ id: "F-01", remove: true }], "Not supported enough", 2);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.content.draft!.findings.map((f) => f.id)).toEqual(["F-02"]);
    expect(r.content.draft!.opportunities.map((o) => o.id)).toEqual(["O-02"]);
    expect(r.content.corrections![0]!.note).toContain("1 opportunity(s) removed");
  });

  it("staff wording follows the same rules as the AI", () => {
    const r = reviseContent(base(), [{ id: "F-01", claim: "The company is losing 30% of its leads." }], "Stronger claim", 2);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.problems.join(" ")).toMatch(/lost leads/);
    expect(r.problems.join(" ")).toMatch(/percentages/);
  });

  it("needs a reason, and only edits findings that exist", () => {
    expect(reviseContent(base(), [], "  ", 2)).toEqual({ ok: false, problems: ["Say what changed."] });
    const r = reviseContent(base(), [{ id: "F-09", claim: "Made up." }], "x", 2);
    expect(r.ok).toBe(false);
    const noDraft = { ...base(), draft: null };
    expect(reviseContent(noDraft, [], "x", 2)).toEqual({ ok: false, problems: ["This report has no AI draft to correct."] });
  });
});
