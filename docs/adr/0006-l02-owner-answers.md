# ADR-0006: L02 step 1, owner answers and updated recommendations

Status: accepted by the project owner on 2026-12-02 ("yes, build for L02"); implementation reviewed per PR.

## Context

M0-04 defines L01 as a public-page review and L02 as "later scoped" work that adds evidence the public pages cannot show: objectives, economics, capacity, real customer objections. M0-04 also says L02 scope must be confirmed before implementation.

After the first real L01 reviews, the owner asked to answer the review's "Questions for the business" and have the recommendations updated with those answers. This ADR records the scope of that first L02 step.

## Decision

1. **Where answers come from.** Staff (owner or analyst) type what the business owner told them, under each question on the review page. The app never contacts the business. Nothing is sent or exported.
2. **What answers are.** Each answer is stored permanently with who entered it and when, tied to the report version whose questions it answers. Answers are **the owner's statements, not verified facts**. In reports they are labeled "the owner says" and get IDs A-01, A-02, and so on.
3. **Updating recommendations.** "Update recommendations with answers" starts a background task (kind `w01_followup`) with its own budget reservation. The worker reruns the AI on the stored evidence plus the answers. It does **not** read the website again.
4. **The result** is the next report version, drafted by the worker, linked to the follow-up task and to the version it was based on. If anyone changed the report in the meantime, the update is refused rather than overwriting.
5. **Checks.** All L01 claim checks still apply. In addition:
   - A finding that rests on an answer cannot be class "observation". It must be "reported", or a clearly labeled inference or hypothesis.
   - Answers cannot unlock L01's banned statements. If the owner gives a lead count, the AI still can't state rates or lost revenue, because nothing was measured by us. Verified figures belong to later L02 steps with authorized data.
6. **Review.** The new version needs an independent decision like any other. Anyone who entered answers for an audit cannot review it, in addition to the existing rules for whoever started or edited it.
7. **Cost.** Each update is one AI call (plus at most one retry), with the same pre-call budget check and the per-task cap.

## Not in this step

- Sending questions to the business, or any client-facing output.
- Connecting analytics, CRM, call tracking or Search Console (later L02 steps, each needing its own approval).
- Treating owner answers as verified.

## Consequences

- New table `audit_answers` (append-only).
- New task kind `w01_followup`.
- Report versions drafted by the worker may now be versions after 1, but only when linked to a follow-up task.
- The review exclusion grows to include answer authors.
