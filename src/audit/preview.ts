/**
 * M4-7 preview: a full report built from a made-up website with a pre-written
 * "AI" reply, using the real reader, evidence builder and claim checks. No
 * network, no AI, no database, no cost. One pre-written claim breaks the rules
 * on purpose, so reviewers can see what the checks remove.
 */
import { extractPage, EXTRACT_VERSION } from "./extract";
import type { FetchResult } from "./fetch";
import { FINDINGS_VERSION, validateDraft, type KnowledgeRef, type ModelOutput } from "./findings";
import { buildObservations, OBSERVE_VERSION, type ObservationSet } from "./observe";
import type { ReportContent } from "./report";

const METHODS: KnowledgeRef[] = [
  { entryId: "TWS-DT-074", status: "provisional_framework", excerpt: "Website conversion assessment" },
  { entryId: "TWS-DT-080", status: "provisional_framework", excerpt: "Lead response" },
  { entryId: "TWS-DT-010", status: "provisional_framework", excerpt: "Impact x feasibility x confidence" },
];

function idFor(obs: ObservationSet, key: string): string {
  return obs.observations.find((o) => o.key === key)?.id ?? "E-99";
}

function cannedReply(obs: ObservationSet): ModelOutput {
  const phone = obs.observations.find((o) => o.key === "phone_numbers");
  const conflicting = phone?.status === "conflicting";
  const findings: ModelOutput["findings"] = [
    {
      id: "F-01",
      claim: conflicting
        ? "The page shows more than one phone number for the business."
        : "The homepage shows a phone number, including as a tap-to-call link.",
      class: "observation",
      evidence: [idFor(obs, "phone_numbers")],
      confidence: "high",
      rationale: "Taken directly from the page source.",
      alternatives: conflicting ? ["One may be a call tracking number.", "They may belong to different offices."] : [],
      knowledge_refs: ["TWS-DT-074"],
    },
    {
      id: "F-02",
      claim: "How the site performs on phones is unknown from this review.",
      class: "unknown",
      evidence: [idFor(obs, "mobile_performance")],
      confidence: "high",
      rationale: "Speed and mobile usability are not measured at this level.",
      alternatives: [],
      knowledge_refs: [],
    },
    {
      id: "F-03",
      claim: "The business is losing leads because its website is slow.",
      class: "inference",
      evidence: [idFor(obs, "mobile_performance")],
      confidence: "medium",
      rationale: "Deliberately broken example: the checks should remove this claim.",
      alternatives: [],
      knowledge_refs: [],
    },
  ];
  return {
    findings,
    opportunities: [
      {
        id: "O-01",
        type: "contact_and_booking",
        findings: ["F-01"],
        action: conflicting ? "Ask the owner which phone number customers should use." : "Keep the tap-to-call link visible on every page.",
        customer_consequence_hypothesis: "Callers may reach the business more easily.",
        validation: "Compare call volume before and after for four weeks.",
        impact: 3,
        feasibility: 5,
        confidence: 3,
        rationale: "Small change, simple to check.",
      },
      {
        id: "O-02",
        type: "technical",
        findings: ["F-02"],
        action: "Run an approved mobile speed check before suggesting changes.",
        customer_consequence_hypothesis: "Unknown until measured.",
        validation: "A mobile lab test, recorded with its date.",
        impact: null,
        feasibility: 4,
        confidence: 2,
        rationale: "Impact can't be rated without a measurement.",
      },
    ],
    unknowns: ["Whether calls are answered during business hours is unknown."],
  };
}

export function buildPreview(siteKey: string, html: string): { content: ReportContent; outcome: "full" } {
  const url = `https://www.${siteKey}.example.com/`;
  const fetch: FetchResult = {
    outcome: "ok", requestedUrl: url, finalUrl: url, fetchedAt: "2026-12-01T00:00:00.000Z", hops: [], httpStatus: 200,
    contentType: "text/html", bytes: html.length, truncated: false, sha256: "0".repeat(64), body: html, reason: null,
  };
  const obs = buildObservations([{ fetch, facts: extractPage(html, url) }]);
  const draft = validateDraft(cannedReply(obs), obs, METHODS);
  return {
    outcome: "full",
    content: {
      mode: "L01",
      url,
      versions: { extract: EXTRACT_VERSION, observe: OBSERVE_VERSION, findings: FINDINGS_VERSION },
      pages: [{ url, final_url: url, outcome: "ok", reason: null, truncated: false }],
      coverage: obs.coverage,
      observations: obs.observations,
      draft,
      draft_status: "drafted",
      draft_note: null,
      model: { provider: "preview (pre-written reply, no AI)", calls: [] },
      limitations: ["PREVIEW with a made-up website and a pre-written AI reply. Nothing here is real or saved."],
    },
  };
}
