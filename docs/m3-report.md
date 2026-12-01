# M3 report: deterministic calculators and synthetic imports

Prepared 2026-12-01 by Claude (developer) for Manny Potter (project owner).
Scope, from the M0 handoff: "deterministic calculators with units/decimal/unknowns, synthetic imports and lineage; all golden/invalid fixtures pass, no live connector" (FR05, FR06, DATA01-02).
M3 authorized in chat 2026-12-01 11:02 ET. M4 has not started and needs separate authorization.

## Summary

Six calculators from the RC.10 library, plus the 7C funnel-cost calculator, run with exact arithmetic. Every published example reproduces to the cent. Synthetic data can be imported with all-or-nothing checks. Every calculation run is saved with its inputs, version and data lineage, and re-checked when viewed. The owner ran both flows on the live app: the batch was accepted with the test row excluded, and the funnel costs were correct and re-checked.

## What was built

| Item | What it is | Merged |
| --- | --- | --- |
| M3-1/2 | Exact-math core (BigInt rationals, documented rounding), typed tool results, calculators DT-003 (+ scenario grid), DT-016, DT-036, DT-072 (+ tested spend levels), DT-092, DT-100, 7C funnel costs; ADR-0004 | #17, 11:11 |
| M3-3/4 | Synthetic import (all-or-nothing, problem list, test events excluded), metric totals, calculation runs with lineage, Data and Calculators screens | #20, 11:24 |

Live: https://tws-intelligence-command-center.vercel.app/app/data and /app/calculators
Database migration 0900 applied to `qsrhjmutyhxjhejvcgqj` at about 11:31 ET. The first attempt timed out waiting for the owner's Supabase approval, and nothing was applied. The retry was approved.

## Evidence

**Tests: 191, all passing in CI** (80 unit, 111 database). M3 added 33 calculator tests and 10 import/run tests.

**Golden fixtures (from the RC.10 specs and the 7C contract), all reproduced exactly:**

| Source | Published example | Result |
| --- | --- | --- |
| DT-003 | R 8000, V 5200, B 1400, N 20, L 100, A 20000 | contribution 2800, break-even CAC 2800, target CAC 1400, actual CAC 1000, CPL 200, target CPL 280 |
| DT-016 | $497 audit, $60/h, $25 direct | 3h: 205 / 292 / 58.75%; 6h: 385 / 112 / 22.54%; 50% target: 248.50 cap, 3.725h; L03 770 and 1490 |
| DT-036 | 3997 revenue, 2000 cost, 10% discount | 3597.30 / 1597.30 / 25.02% more volume |
| DT-036 | 497 audit, D205, A50 | contribution 242, 50% floor 510; with 3% fee floor 542.56 (rounded up) |
| 7C | 497 less 180/25/50/14.91 | 227.09 |
| DT-072 | Research 067 spend levels | nets 0 / 15000 / 25000 / 30000 / 31000 / 29000 / 25000; best tested 20000; marginal CAC 500, extra net 5000; capacity 40 gives break-even |
| DT-092 | V 12000, m .35, b .20, C 300 | 1800 / 1500; ceilings 150 / 225 / 450 / 600 / 750; 20% buffer 1200 / 120 |
| DT-100 | R 150000, V 5000, rates .4 / .75 / .3, CPL 80, m .4, b .2 | 30 customers, 334 leads, 26720 media, 30000 ceiling, 3280 remaining; other costs 4000 give -720; capacity 25 blocks |
| 7C | media 50000 | CPL 100, CPA 333.33, CPS 2000 |

**Invalid and unavailable cases:**
- DATA01: zero denominators return "unavailable" with a reason, never 0.
- Missing required inputs, negative or fractional counts, rates outside 0 to 1, exponents, NaN and Infinity are all rejected, with no outputs.
- Nonpositive allowances are reported signed, with an advice block.
- A zero target gives zero requirements.
- A positive target with a zero conversion rate is blocked.

**DATA02 (import):**
- These all reject the whole batch, with every problem listed by row: wrong cohort, unknown metric, out-of-period or impossible date, invalid, negative or fractional value, duplicate event in the batch, event already imported in the workspace.
- Test events are excluded and counted.
- A batch of only test rows is rejected.

**Mutation checks** (break a rule on purpose, confirm a test fails):

| Broken rule | Result |
| --- | --- |
| Zero denominator returns 0 | Caught (2 tests) |
| Price floor rounds normally instead of up | Caught |
| Already-imported events allowed | Caught |
| Test events counted in totals | Caught |

**Live checks:**
- `anon` has no access to the new tables or functions.
- Staff read through RLS and can't write tables directly.
- All public tables keep RLS.
- 9 metric definitions are seeded.
- The owner's live run gave batch "Practice November" accepted (4 of 5 rows, 1 test row excluded, leads total 50). Funnel costs from that batch: CPL $100.00, CPA $333.33 (exact 1000/3), CPS $1,666.67 (exact 5000/3). CPV was unavailable. The run was re-checked, and its lineage was shown.

## Time

| | |
| --- | --- |
| M3 build | 2026-12-01, 11:02 to about 11:45 ET |
| Developer (Claude) active time | about 0.75 hours, from session and merge timestamps, not a time clock. The handoff estimated 16 to 24 engineering hours for a human developer. |
| Owner time | not tracked. Approvals, the Supabase approval prompt and the live trial |

## Cost

No new paid services. Running costs are unchanged: about $30 a month, or about $10 if Vercel Pro was already on the team.

## Open items and risks

| # | Item | Severity | Recommendation |
| --- | --- | --- | --- |
| 1 | "Management fee scenario" (7C list) not built: RC.10 has no formula or example for it | Low | Owner defines it, or drop it from the list |
| 2 | Calculator results show in alphabetical order with short labels (cpa, cpl...), and money has no thousands separator | Cosmetic | Order outputs by the spec and add plain labels and commas in a small UI pass |
| 3 | Reconciliation of a blocked duplicate is manual: the batch is refused and the person fixes the rows | Low | Fine for synthetic data. Revisit with real connectors |
| 4 | The "Re-checked" line proves a saved run reproduces from its saved inputs. Someone with direct API access could still save a fabricated run, but it would show "Warning: recomputing gives a different result." | Low | Acceptable for M3. If runs become client-facing, record runs from a server-only role |
| 5 | The CSV paste box handles simple rows only (no quoted commas). Fine for these columns | Low | Use a proper CSV parser if free-text columns are added |
| 6 | No independent reviewer. The owner approved merges as in M2. My question about continuing this arrangement for M3 wasn't answered explicitly | Process | Needed from M4 on, in my view (below) |
| 7 | Carried from M2: retrieval quality gate not run (no gold questions, D09) | Medium before M4 | Provide 50 to 100 labeled questions before M4 depends on search |
| 8 | Carried: Dependabot #1 and #2 open | Low | Merge them |

## Recommendation for M4

M3 meets its scope with test and live evidence. I recommend accepting it.

M4 is the first real product slice. It covers safe fetching of public websites, a background worker, the AI model connection, evidence and claims, the review report and the reviewer screens. It runs on a synthetic end-to-end W01 audit, with no sending or exporting. The handoff estimates 36 to 56 hours. It's the first milestone with AI calls and live internet access, so before authorizing it I'd want these decisions:

1. **AI provider and data handling (D04):** which model account, and confirmation that its data terms are acceptable.
2. **Spending caps (D08):** monthly and per-task limits for AI usage. The budget system from M1 enforces them.
3. **Gold questions (D09):** so search quality can be measured before the AI relies on it.
4. **An independent reviewer (D06):** M4 adds AI output and public web fetching, where a second set of eyes matters most. I recommend not extending the waiver.
5. **Worker hosting:** where the background worker runs. The handoff deferred this to M4.

## Owner sign-off

- [x] I reviewed this report and the evidence above.
- [x] M3 accepted as complete.
- [ ] M4 authorized (separately), with decisions 1 to 5 above: not yet. Owner answered 2026-12-01 11:47 ET: (3) gold questions, yes, Claude drafts a starter set for the owner to correct; (4) independent reviewer: Jayden Clifford Potter. (1) provider, (2) caps and (5) worker hosting were put back to Claude for recommendations.

Name / date: Manny Potter, accepted M3 in chat 2026-12-01 11:47 ET
