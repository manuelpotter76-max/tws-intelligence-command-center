/**
 * L02 step 1 (ADR-0006): update a review's recommendations with the owner's
 * answers. Uses the stored evidence only; the website is not read again.
 * Nothing is saved unless the AI draft comes back usable: a failed update
 * leaves the review exactly as it was.
 */
import { draftFindings, FINDINGS_VERSION } from "../audit/findings";
import { isReportContent } from "../audit/report";
import { OBSERVE_VERSION } from "../audit/observe";
import { WorkerStop, type Claim, type RunResult, type WorkerDeps } from "./audit";

const ANSWERS_NOTE = "This version uses answers from the business owner, entered by staff. They are the owner's statements, not verified facts.";

export async function runFollowup(claim: Claim, deps: WorkerDeps): Promise<RunResult> {
  const { db } = deps;
  try {
    const input = await db.followupInput(claim);
    if (!input) return { status: "stopped", why: "revoked" };
    if (!isReportContent(input.content)) {
      await db.complete(claim, "failed", "the stored report could not be read");
      return { status: "failed", reason: "the stored report could not be read" };
    }
    if (input.answers.length === 0) {
      await db.complete(claim, "failed", "no answers to use");
      return { status: "failed", reason: "no answers to use" };
    }
    const base = input.content;
    const observations = { version: OBSERVE_VERSION as typeof OBSERVE_VERSION, observations: base.observations, coverage: base.coverage };

    const m = await db.methods(claim);
    const remaining = await db.recordUsage(claim, 0, "remaining before model call");
    if (remaining < 0) return { status: "stopped", why: "budget" };
    let spent = 0;
    const charged = { refused: false };
    const draft = await draftFindings({
      observations,
      knowledge: m.refs,
      answers: input.answers,
      provider: deps.provider,
      remainingCents: remaining,
      signal: deps.signal,
      charge: async (cents, note) => {
        spent += cents;
        charged.refused = (await db.recordUsage(claim, cents, note)) < 0;
        return !charged.refused;
      },
    });
    if (charged.refused) return { status: "stopped", why: "budget" };
    if (draft.outcome !== "drafted") {
      const reason = `the AI update did not work: ${draft.reason ?? draft.outcome}`.slice(0, 280);
      await db.complete(claim, "failed", reason);
      return { status: "failed", reason };
    }

    const content = {
      ...base,
      versions: { ...(base.versions ?? {}), findings: FINDINGS_VERSION },
      draft: draft.draft,
      draft_status: draft.outcome,
      draft_note: null,
      model: { provider: deps.provider.name, calls: draft.calls },
      answers: input.answers,
      based_on_version: input.baseVersion,
      corrections: base.corrections,
      limitations: [ANSWERS_NOTE, ...base.limitations.filter((l) => l !== ANSWERS_NOTE)],
    };
    if (!(await db.saveFollowup(claim, input.baseOutcome, content, m.snapshotId))) return { status: "stopped", why: "revoked" };
    await db.complete(claim, "completed");
    return { status: "review", outcome: input.baseOutcome, pages: base.pages.length, cents: spent, draft: draft.outcome };
  } catch (e) {
    if (e instanceof WorkerStop) {
      if (e.why === "canceled") await db.complete(claim, "canceled").catch(() => undefined);
      return { status: "stopped", why: e.why };
    }
    const reason = e instanceof Error ? e.message.slice(0, 200) : "unexpected error";
    await db.complete(claim, "failed", reason).catch(() => undefined);
    return { status: "failed", reason };
  }
}
