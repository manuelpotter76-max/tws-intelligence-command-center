# TWS Intelligence Command Center

Internal, invite-only staff workspace for Tampa Website Services. First capability: evidence-backed public website growth reviews (W01 L01) with independent human review.

Requirements and methodology live in the private repo `tws-marketing-intelligence` (RC.10, commit `96a408a`, branch `technology/m0-preparation`).

## Hard boundary

This app shares nothing with TampaWebsiteServices.com: no code, database, credentials, APIs, CRM or DNS. `src/lib/env.ts` refuses to start if it sees a website resource or secret.

| Resource | This app |
| --- | --- |
| Vercel | project `tws-intelligence-command-center` in team TPG (owner-approved exception), own project budget, Vercel login on all deployments |
| Supabase | project `qsrhjmutyhxjhejvcgqj` in org "Manny Potter" (owner-approved exception) |
| Model, email, CRM | none in M1 |

## Develop

```sh
npm ci
cp .env.example .env.local
npm run dev
npm run check      # lint + typecheck + unit tests
npm run test:db    # database security tests (needs DATABASE_URL to a disposable Postgres)
```

## Milestones

Each milestone is approved separately. M1 = foundation and isolation (backlog B01 to B06). No AI calls, website fetching or knowledge import in M1.

## Docs

- `docs/runbook.md`: operating steps (backups, restores, access removal, rollbacks)
- `docs/isolation-inventory.md`: proof of separation from the website (DBSEC-01)
- `docs/adr/`: architecture decisions

## Backups

`.github/workflows/backup.yml` runs weekly. It backs up the database, then restores the backup into a throwaway database and verifies it (`scripts/backup/`). It needs the repository secret `SUPABASE_DB_URL`; setup is in the runbook.
