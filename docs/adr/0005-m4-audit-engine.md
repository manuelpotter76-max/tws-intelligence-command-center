# ADR-0005: M4 decisions (AI provider, spending caps, worker, review)

Status: accepted for M4, 2026-12-01 (owner authorized M4 in chat, 11:51 ET)

Requirements: W01 L01 slice, AUD-M04-01 to 18, W01-01 to 10, SEC03-05, AI01-03, QA01, DBSEC-06 to 16, D04, D06, D08, D09.

## Decisions

**AI provider (D04).** Anthropic Claude API, model Claude Sonnet 5.5, called over HTTPS without an SDK.
- A new API key in a dedicated Anthropic workspace for the Command Center. Never the website's key.
- The web app never holds the key. Only the worker does.
- Per Anthropic's published policy, API inputs and outputs aren't used for training by default, and standard retention is 30 days. To be re-checked when the account is opened.
- Recommended by Claude, which is made by Anthropic. The owner was told this before deciding.

**Spending caps (D08).**
- In the app, during M4 testing: $1.00 per task and $25.00 per month, enforced by the M1 budget functions before any model call.
- At the provider: a $50 monthly spend limit on the Command Center workspace, as a backstop.
- The pilot cap (M6) will be revisited. The handoff proposes $200 per month.

**Worker hosting.**
- A separate Vercel project in team TPG, running a scheduled function every minute.
- Each run claims tasks through the M1 lease and fencing functions.
- The worker has its own database login, limited to `app_worker`, and its own environment variables.
- Public fetching goes only through the safe fetcher (`src/audit/fetch.ts`).

**Independent review (D06).**
- Reviewer: Jayden Clifford Potter.
- Process chosen by the owner: Claude sends each pull request summary to the owner, the owner shows Jayden, and the owner relays the decision.
- A change merges only after the owner writes that Jayden approves that specific change. "Merge it" alone isn't enough.
- Each approval is recorded in the merge commit.
- Limitation: approvals are relayed, not signed by the reviewer on GitHub. Recorded as an accepted process risk. Adding Jayden to GitHub later would remove it.

**Gold questions (D09).** The owner agreed that Claude drafts a starter set of questions with expected IDs, for the owner to correct before retrieval is measured.

## Scope guardrails (from M0-04)
- L01 public review only. No private analytics, no revenue or lost-lead estimates, no scores without evidence.
- No form submission, no automated calls, no authenticated routes, no cookies, no credentials.
- Never fetch any TampaWebsiteServices.com resource, including as a test fixture.
- Tests use synthetic fixture sites only.
- Accepted reports are internal artifacts. Nothing is sent, exported or published in M4.
