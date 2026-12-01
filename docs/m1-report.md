# M1 report: foundation and isolation

Prepared 2026-12-01 by Claude (developer) for Manny Potter (project owner).
Scope: backlog B01 to B06 only. M2 has not started and needs separate authorization.

## Summary

All six M1 backlog items are built, tested, merged to `main` and live on staging. CI is green on every merge. The live database has the same migrations as the tested code, and the first real backup has been restored and verified.

Known gaps and risks are listed below. None of them block review. Four should be closed before or at the start of M2.

## What was built

| Item | What it is | Merged |
| --- | --- | --- |
| B01 | Private repo, CI (lint, types, tests, build, dependency audit, secret scan), config guard that refuses website resources and secrets | 5ec9811 |
| B04 | Workspaces, members, roles, prospects, audit log; row-level security on every table; append-only audit log | 9d6d984, c2c299a |
| B03 | Invite-only email sign-in, required authenticator (MFA), Overview / Members / Activity screens; owner and admin powers need MFA, enforced in the database | 139ce3c |
| B05 | Task queue: duplicate-safe requests, monthly and per-task budget caps, worker leases, cancel, append-only spend ledger | 849c33e |
| B02/B06 | Isolation inventory, weekly backup with automatic restore test, runbook, one index fix | 9fa07b2 |

Live: https://tws-intelligence-command-center.vercel.app (Vercel login + invite + MFA).
Database: Supabase project `qsrhjmutyhxjhejvcgqj`, migrations 0100 to 0500 applied.

## Evidence

**Automated tests: 89, all passing**
- 16 unit tests: config guard, plus repo scan and refusal tests proving nothing points at the website.
- 73 database security tests, run as the real `anon` and `authenticated` roles: cross-workspace isolation, role checks, MFA gating, revocation, audit immutability, budget caps under 10 concurrent requests, stale-worker fencing, cancel, overspend, ledger immutability.

**Mutation checks** (break a rule on purpose and confirm a test fails):

| Broken rule | Result |
| --- | --- |
| Prospects readable by anyone signed in | 7 tests failed |
| Members can grant themselves roles | 1 failed |
| Revoked members keep access | 3 failed |
| Budget row not locked (race) | 1 failed |
| Stale worker can still write | 1 failed |
| Backup file corrupted | Restore drill rejected it |
| Backup with RLS missing on one table | Restore drill rejected it |

Every rule was restored afterward, and all tests passed again.

**CI on `main`:** green for every merge (B04, B04 follow-up, B03, B05, B02/B06).

**Live checks**
- Supabase security advisor after each migration: no errors. The six "signed-in users can run this function" warnings are intended. Each of those functions checks role and MFA itself, and tests prove it.
- The performance advisor's missing-index finding is fixed. The "unused index" notices are expected on an empty database.
- Grants checked on the live database: `anon` has no access, staff can only read and use the approved functions, and only the worker role can claim tasks.
- Owner sign-in worked end to end: last sign-in 2026-12-01 13:35 UTC with a verified authenticator.

**Backup and restore:** the first real run on 2026-12-01 (GitHub Actions run 46663453968) passed. The backup restored into a fresh database with matching row counts, all tables still had RLS, all 15 policies, the 3 worker functions and both append-only triggers.

**Isolation:** see `docs/isolation-inventory.md`. Checked against Supabase and Vercel on 2026-12-01. No website repo, project, database, key or integration was created, changed or read beyond listing names and IDs.

## Time

| | |
| --- | --- |
| Build sessions | 2026-11-30 about 20:30 to 23:25 ET, and 2026-12-01 08:35 to 09:20 ET |
| Developer (Claude) active time | about 3.5 hours, taken from session and commit timestamps, not a time clock |
| Owner time | not tracked. Mostly account setup (GitHub, Vercel Git link, Supabase user, backup secret), billing checks and approvals |

## Cost

Assumed M1 budget: $100.

| Service | What | Amount | Source |
| --- | --- | --- | --- |
| Vercel | Pro plan, team TPG | $20 / month | Owner-reported. Confirm it was new for this project and not already on the team. |
| Vercel | Usage above plan, whole team, Nov 28 to Dec 1 | under $0.01 | Vercel billing API |
| Supabase | Micro compute for this project | $0.01344 / hour, about $9.81 / month | Supabase dashboard |
| Supabase | This billing cycle (537 hours to cycle end) | $7.22 projected | Supabase upcoming invoice |
| GitHub | Private repo, Actions minutes | $0 | Free tier |
| **Total** | | **about $27.22 for the first cycle, about $30 / month ongoing** | |

The Vercel $20 is team-wide. If TPG was already on Pro before M1, then M1's real added cost is about $7.22 this cycle and $9.81 a month after that.

## Open items and risks

| # | Item | Severity | Recommendation |
| --- | --- | --- | --- |
| 1 | No independent reviewer for M1. The owner signed off under the M1-only exception. | Process | Name an independent reviewer before M2 work is merged. Required from M2 under the assignment. |
| 2 | Backup files aren't encrypted. They hold staff emails and synthetic data only; GitHub artifacts are private to the repo. | Medium once real data arrives | Add encryption with a separate passphrase secret before any real prospect data is stored (M2). |
| 3 | Vercel and Supabase billing are shared with the website (approved exceptions, ADR-0001). | Low now | Revisit a dedicated team and org before M5 (production). |
| 4 | Dependabot PRs open: #1 and #2 (GitHub Actions v4 to v7) passed CI. #3 (ESLint 10) and #4 (TypeScript 7) are major upgrades. | Low | Merge #1 and #2. Hold #3 and #4 until a planned upgrade with tests. GitHub has also flagged Node 20 actions as deprecated, which #1 and #2 fix. |
| 5 | The background worker isn't built yet. Only the database side of the queue exists. | Expected | Built when real task types arrive (M2 or later, per the assignment). |
| 6 | The real workspace has no budget set yet, so starting a task is refused. | Expected, safe default | The owner sets it via `set_budget` when the first real task type ships. |
| 7 | Supabase's "leaked password protection" warning | N/A | The app uses email links, not passwords. |

## Recommendation for M2

M1 meets its scope with test evidence. I recommend authorizing M2 on four conditions:

1. An independent reviewer is named.
2. Backup encryption (item 2) is the first M2 change, before any real prospect data.
3. Dependabot #1 and #2 are merged.
4. The M2 scope is confirmed in writing from the assignment's M2 backlog, so it doesn't creep.

M2 doesn't start until you approve it.

## Owner sign-off

- [x] I reviewed this report and the evidence above.
- [x] M1 accepted as complete.
- [ ] M2 authorized (separately), with conditions: not yet

Name / date: Manny Potter, accepted in chat 2026-12-01 09:21 ET
