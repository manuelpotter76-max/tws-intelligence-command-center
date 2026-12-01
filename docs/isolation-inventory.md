# Isolation inventory (DBSEC-01)

Purpose: show, resource by resource, that the Command Center shares nothing with TampaWebsiteServices.com that could let one break or read the other.

Checked: 2026-12-01, by Claude, using the Supabase and Vercel management APIs and the repository contents. Re-check before M2 starts and whenever a resource is added.

## Side by side

| Resource | TampaWebsiteServices.com | Command Center | Shared? |
| --- | --- | --- | --- |
| Code repository | `tampa-website-services` | `manuelpotter76-max/tws-intelligence-command-center` (private) | No. No shared code, packages or submodules. |
| Vercel project | `tampa-website-services` (`prj_OShn0pVZ77g6oou3q6LGkXQfXQJY`) | `tws-intelligence-command-center` (`prj_QJtrGLPXoHhrMOlBCG7RfIrkPAtz`) | No. Same team (TPG), by owner-approved exception. |
| Vercel environment variables | Website's own | `APP_ENV`, `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY` only | No. None reference a website resource (verified 2026-12-01). |
| Domain | tampawebsiteservices.com | `tws-intelligence-command-center.vercel.app` only, behind Vercel login | No custom domain, no DNS changes. |
| Supabase project | `upiviyzekrvwkwsdrunj` | `qsrhjmutyhxjhejvcgqj` | No. Same org ("Manny Potter", Pro plan), by owner-approved exception. |
| Database, auth users, storage | Website's project | Command Center project | No. Separate Postgres instance and separate user list. |
| Service-role / admin keys | Website's | Not stored in the app at all | No. The app refuses to start if `SUPABASE_SERVICE_ROLE_KEY` is present. |
| Email (Resend), CRM (Zoho), Zoom, PageSpeed, Anthropic | Used by the website | Not used in M1 | No. The app refuses to start if any of those keys is present. |
| Website Growth Auditor | Website feature | Not called | No. |
| Backups | Supabase's own | Weekly GitHub Action into this repo's private artifacts | No. The backup script refuses the website's database. |

## Shared on purpose (owner-approved exceptions)

These are billing and account containers, not data paths.

1. **Vercel team TPG.** Both projects bill to the same team. Mitigations: this project has its own spend budget, Vercel login on every deployment, and no shared environment variables.
2. **Supabase org "Manny Potter".** Both projects sit under one org and one spend cap. One project can't read the other's data. The risk is billing: a runaway in either project counts against the same cap.

Revisit both before M5 (production), per ADR-0001.

## Automated guards (tested)

| Guard | Where | Test |
| --- | --- | --- |
| App refuses website resource IDs in any env value | `src/lib/env.ts` | `tests/unit/env.test.ts` |
| App refuses website secret names | `src/lib/env.ts` | `tests/unit/env.test.ts` |
| No shipped file names a website resource except the guards | repo scan | `tests/unit/isolation.test.ts` |
| Migration runner refuses the website database before connecting | `scripts/migrate.mjs` | `tests/unit/isolation.test.ts` |
| Backup refuses the website database, and any project other than `qsrhjmutyhxjhejvcgqj` | `scripts/backup/dump.sh` | `tests/unit/isolation.test.ts` |
| Restore drill refuses any Supabase target | `scripts/backup/restore-drill.sh` | `tests/unit/isolation.test.ts` |
| Secret scanning on every push | `.github/workflows/ci.yml` (gitleaks) | CI |

## What was not touched

During M1, nothing was created, changed or read in the website's repository, Vercel project, Supabase project, credentials, APIs, Website Growth Auditor, or CRM integrations. The only interaction was listing project names and IDs, so they could go into this table.
