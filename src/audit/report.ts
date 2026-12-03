/**
 * M4-7: the saved report's shape, plain labels for the screens, and staff
 * corrections. A correction may reword or remove findings; reworded text must
 * still pass the same L01 rules the AI is held to, and evidence links cannot
 * be added or changed by hand.
 */
import { forbidden, type Finding, type Opportunity, type ValidatedDraft } from "./findings";
import type { Coverage, Observation, Status } from "./observe";

export interface ReportContent {
  mode: "L01";
  url: string;
  versions?: Record<string, string>;
  pages: { url: string; final_url: string | null; outcome: string; reason: string | null; truncated: boolean }[];
  coverage: Coverage;
  observations: Observation[];
  draft: ValidatedDraft | null;
  draft_status: string;
  draft_note: string | null;
  model?: { provider: string; calls: { inputTokens: number; outputTokens: number; cents: number }[] };
  limitations: string[];
  corrections?: { version: number; note: string }[];
  /** L02: owner answers this version used (ADR-0006). */
  answers?: { id: string; question: string; answer: string }[];
  based_on_version?: number;
}

export const STATUS_LABEL: Record<Status, string> = {
  observed: "Observed",
  not_detected_in_sample: "Not found on the pages checked",
  not_measured: "Not measured",
  unavailable: "Unknown (could not be checked)",
  conflicting: "Conflicting",
};

export const TASK_LABEL: Record<string, string> = {
  queued: "Waiting to start",
  running: "Running",
  review: "Waiting for review",
  completed: "Accepted",
  canceled: "Canceled",
  failed: "Failed or rejected",
  blocked: "Stopped",
};

export const OUTCOME_LABEL: Record<string, string> = {
  full: "Full: every page was read and the AI draft passed its checks",
  partial: "Partial: some pages or the AI draft are missing",
  blocked: "Blocked: no page could be read",
};

export const DECISION_LABEL: Record<string, string> = {
  accept: "Accepted",
  accept_partial: "Accepted as partial",
  reject: "Rejected",
  request_revision: "Changes requested",
};

export const AREA_LABEL: Record<string, string> = {
  A01: "Business identity",
  A02: "Technical basics",
  A03: "Search basics",
  A04: "Offer and services",
  A05: "Content",
  A06: "Ways to get in touch",
  A07: "Trust and proof",
  A08: "Measurement",
  A09: "Other",
};

export function isReportContent(v: unknown): v is ReportContent {
  const o = v as Partial<ReportContent> | null;
  return !!o && o.mode === "L01" && Array.isArray(o.observations) && Array.isArray(o.pages) && Array.isArray(o.limitations);
}

export interface FindingEdit {
  id: string;
  claim?: string;
  remove?: boolean;
}

/** Apply staff corrections. Returns the new content or the problems that block it. */
export function reviseContent(
  content: ReportContent,
  edits: FindingEdit[],
  note: string,
  nextVersion: number,
): { ok: true; content: ReportContent } | { ok: false; problems: string[] } {
  const problems: string[] = [];
  if (!note.trim()) problems.push("Say what changed.");
  if (!content.draft) problems.push("This report has no AI draft to correct.");
  if (problems.length) return { ok: false, problems };
  const draft = content.draft!;
  const known = new Set(draft.findings.map((f) => f.id));
  const byId = new Map(edits.map((e) => [e.id, e]));
  for (const e of edits) if (!known.has(e.id)) problems.push(`${e.id} is not a finding in this report.`);

  const findings: Finding[] = [];
  for (const f of draft.findings) {
    const e = byId.get(f.id);
    if (e?.remove) continue;
    const claim = e?.claim?.trim() ?? f.claim;
    if (claim.length < 5 || claim.length > 400) problems.push(`${f.id}: a claim must be 5 to 400 characters.`);
    for (const why of forbidden(claim)) problems.push(`${f.id}: ${why}.`);
    findings.push({ ...f, claim });
  }
  const kept = new Set(findings.map((f) => f.id));
  const opportunities: Opportunity[] = draft.opportunities.filter((o) => o.findings.every((id) => kept.has(id)));
  if (problems.length) return { ok: false, problems };

  const removedOpps = draft.opportunities.length - opportunities.length;
  return {
    ok: true,
    content: {
      ...content,
      draft: { ...draft, findings, opportunities },
      corrections: [
        ...(content.corrections ?? []),
        { version: nextVersion, note: note.trim().slice(0, 1000) + (removedOpps ? ` (${removedOpps} opportunity(s) removed with their findings)` : "") },
      ],
    },
  };
}
